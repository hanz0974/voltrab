"""
Router model milik user: validasi file ONNX sebelum model boleh dipakai deteksi.
Upload file dan pembuatan baris yolo_models dilakukan frontend (Supabase, dibatasi RLS);
backend hanya memeriksa file lalu mengisi status, nama kelas, dan ukuran input.
"""
import json
import os
import time
import tempfile
import uuid
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout

import numpy as np
import onnxruntime as ort
from fastapi import APIRouter, Depends, HTTPException, status

from app.core.database import execute_query
from app.core.security import verify_supabase_access_token
from app.models.schemas import ModelValidationResponse
from app.routers.detection import (
    _get_system_row,
    load_into_memory,
    MAX_MODEL_BYTES,
    ModelDownloadError,
    _download_model_from_storage,
    _ort_session,
    _parse_class_names,
    _user_inference_lock,
    auto_standard_label,
    release_memory,
)

router = APIRouter(prefix="/models", tags=["models"])

VALIDATION_TIMEOUT_SECONDS = 20
MIN_INPUT, MAX_INPUT = 320, 1280
MAX_CLASSES = 100
_validation_pool = ThreadPoolExecutor(max_workers=2)


class ModelValidationError(ValueError):
    """Alasan file model ditolak, ditampilkan apa adanya ke user."""


def _int_dims(shape) -> list[int] | None:
    try:
        return [int(d) for d in shape]
    except (TypeError, ValueError):
        return None


def validate_onnx_file(path: str, max_bytes: int = MAX_MODEL_BYTES) -> dict:
    """Periksa file ONNX YOLOv8 hasil export Ultralytics. Mengembalikan nama kelas dan ukuran input,
    atau melempar ModelValidationError dengan alasan yang bisa dibaca user."""
    size = os.path.getsize(path)
    if size > max_bytes:
        raise ModelValidationError(f"Ukuran file melebihi {max_bytes // (1024 * 1024)} MB.")

    try:
        session = _ort_session(path)
    except Exception:
        raise ModelValidationError("File bukan model ONNX yang valid.") from None
    try:
        return _check_session(session, size)
    finally:
        del session
        release_memory()


def _check_session(session: ort.InferenceSession, size: int) -> dict:
    """Pemeriksaan bentuk input/output, metadata kelas, dan percobaan deteksi."""
    inputs = session.get_inputs()
    if len(inputs) != 1:
        raise ModelValidationError("Model harus punya tepat 1 input gambar.")
    in_shape = _int_dims(inputs[0].shape)
    if not in_shape or len(in_shape) != 4 or in_shape[0] != 1 or in_shape[1] != 3:
        raise ModelValidationError(f"Bentuk input harus 1x3xHxW dengan ukuran tetap, ditemukan {inputs[0].shape}.")
    height, width = in_shape[2], in_shape[3]
    if height != width or not (MIN_INPUT <= height <= MAX_INPUT) or height % 32 != 0:
        raise ModelValidationError(
            f"Ukuran input harus persegi, kelipatan 32, antara {MIN_INPUT} dan {MAX_INPUT}; ditemukan {height}x{width}."
        )

    outputs = session.get_outputs()
    out_shape = _int_dims(outputs[0].shape) if outputs else None
    if not out_shape or len(out_shape) != 3 or out_shape[0] != 1 or out_shape[1] < 5:
        raise ModelValidationError(
            f"Bentuk output harus 1x(4 + jumlah kelas)xN seperti YOLOv8 deteksi, ditemukan {outputs[0].shape if outputs else 'tidak ada'}."
        )
    num_classes = out_shape[1] - 4

    names = _parse_class_names(session.get_modelmeta().custom_metadata_map.get("names"))
    if not names:
        raise ModelValidationError("Metadata nama kelas tidak ditemukan. Export model dengan Ultralytics (format=onnx).")
    if len(names) != num_classes:
        raise ModelValidationError(
            f"Jumlah nama kelas di metadata ({len(names)}) tidak sama dengan output model ({num_classes})."
        )
    if num_classes > MAX_CLASSES:
        raise ModelValidationError(f"Jumlah kelas maksimal {MAX_CLASSES}, ditemukan {num_classes}.")

    # Percobaan deteksi pada gambar kosong, memakai antrean yang sama dengan deteksi model user
    def _dummy_run():
        with _user_inference_lock:
            return session.run(None, {inputs[0].name: np.zeros((1, 3, height, width), dtype=np.float32)})[0]

    future = _validation_pool.submit(_dummy_run)
    try:
        result = future.result(timeout=VALIDATION_TIMEOUT_SECONDS)
    except FutureTimeout:
        raise ModelValidationError(f"Percobaan deteksi lebih dari {VALIDATION_TIMEOUT_SECONDS} detik.") from None
    except Exception:
        raise ModelValidationError("Percobaan deteksi pada model ini gagal.") from None
    if list(np.shape(result)) != out_shape:
        raise ModelValidationError(f"Output percobaan {list(np.shape(result))} berbeda dari bentuk ONNX {out_shape}.")

    return {"class_names": names, "input_size": height, "file_size": size}


def insert_auto_class_map(model_id: str, class_names: list[str]) -> None:
    """Kelas yang namanya sama dengan 4 kelas standar langsung dipetakan; sisanya diatur user."""
    for class_name in class_names:
        standard = auto_standard_label(class_name)
        if standard:
            execute_query(
                """INSERT INTO model_class_map (model_id, class_name, standard_label)
                   VALUES (%s, %s, %s) ON CONFLICT (model_id, class_name) DO NOTHING""",
                (model_id, class_name, standard),
                fetch="none",
            )


@router.post("/{model_id}/validate", response_model=ModelValidationResponse)
def validate_model(model_id: str, payload: dict = Depends(verify_supabase_access_token)):
    """Validasi model milik user yang login. Model gagal validasi otomatis dinonaktifkan."""
    user_id = str(payload.get("sub") or "")
    try:
        uuid.UUID(model_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Model tidak ditemukan")

    row = execute_query(
        """SELECT id, name, file_path, uploaded_by FROM yolo_models
            WHERE id = %s AND owner_id = %s AND NOT is_system""",
        (model_id, user_id),
        fetch="one",
    )
    if not row:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Model tidak ditemukan")

    tmp_path = os.path.join(tempfile.gettempdir(), f"validasi-{uuid.uuid4()}.onnx")
    try:
        file_path = row.get("file_path") or ""
        # Model lama yang tersimpan di folder models/ tetap boleh divalidasi bila diunggah pemiliknya sendiri
        legacy_own_file = file_path.startswith("models/") and str(row.get("uploaded_by") or "") == user_id
        if not (file_path.startswith(f"users/{user_id}/") or legacy_own_file):
            raise ModelValidationError("File model tidak berada di folder milik akun ini.")
        try:
            _download_model_from_storage(file_path, tmp_path, MAX_MODEL_BYTES)
        except ModelDownloadError as exc:
            raise ModelValidationError(str(exc)) from None
        info = validate_onnx_file(tmp_path)
    except ModelValidationError as exc:
        execute_query(
            """UPDATE yolo_models
                  SET status = 'failed', status_message = %s, is_enabled = false
                WHERE id = %s""",
            (str(exc), model_id),
            fetch="none",
        )
        return ModelValidationResponse(id=model_id, status="failed", status_message=str(exc))
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)

    execute_query(
        """UPDATE yolo_models
              SET status = 'ready', status_message = NULL, class_names = %s::jsonb,
                  input_size = %s, file_size = %s
            WHERE id = %s""",
        (json.dumps(info["class_names"]), info["input_size"], info["file_size"], model_id),
        fetch="none",
    )
    insert_auto_class_map(model_id, info["class_names"])
    return ModelValidationResponse(
        id=model_id,
        status="ready",
        class_names=info["class_names"],
        input_size=info["input_size"],
    )


@router.post("/use-default")
def use_default_model(payload: dict = Depends(verify_supabase_access_token)):
    """Kembali memakai model bawaan: semua model milik user dinonaktifkan."""
    user_id = str(payload.get("sub") or "")
    execute_query(
        "UPDATE yolo_models SET is_enabled = false WHERE owner_id = %s AND NOT is_system AND is_enabled",
        (user_id,),
        fetch="none",
    )
    row = _get_system_row()
    if not row:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="Model bawaan belum tersedia.")
    started = time.perf_counter()
    try:
        model = load_into_memory(row)
    except Exception as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=f"Model bawaan gagal dimuat: {exc}")
    return {"id": model.id, "name": model.name, "is_system": True, "load_seconds": round(time.perf_counter() - started, 2)}


@router.post("/{model_id}/activate")
def activate_model(model_id: str, payload: dict = Depends(verify_supabase_access_token)):
    """Aktifkan satu model milik user (model lain milik user dinonaktifkan; model bawaan tidak dipakai
    untuk user ini) lalu langsung muat model tersebut ke memori server."""
    user_id = str(payload.get("sub") or "")
    try:
        uuid.UUID(model_id)
    except ValueError:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Model tidak ditemukan")
    row = execute_query(
        """SELECT id, name, file_path, updated_at, is_system, status FROM yolo_models
            WHERE id = %s AND owner_id = %s AND NOT is_system""",
        (model_id, user_id),
        fetch="one",
    )
    if not row:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Model tidak ditemukan")
    if row.get("status") != "ready" or not row.get("file_path"):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Model ini belum lolos validasi, jadi belum bisa diaktifkan.")

    started = time.perf_counter()
    try:
        model = load_into_memory(row)
    except Exception as exc:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=f"Model gagal dimuat ke server: {exc}")
    load_seconds = round(time.perf_counter() - started, 2)

    # Baru diaktifkan setelah berhasil dimuat, supaya deteksi tidak memakai model yang rusak
    execute_query(
        "UPDATE yolo_models SET is_enabled = (id = %s) WHERE owner_id = %s AND NOT is_system AND (is_enabled OR id = %s)",
        (model_id, user_id, model_id),
        fetch="none",
    )
    return {"id": model.id, "name": model.name, "is_system": False, "load_seconds": load_seconds}
