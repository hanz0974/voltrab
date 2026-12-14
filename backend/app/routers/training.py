"""
Router training model lewat Google Colab.

Alur:
1. User (login) membuat kode akses sekali pakai untuk satu versi dataset miliknya.
2. Skrip Colab memakai kode itu untuk mengambil daftar gambar + label YOLO (URL bertanda tangan)
   dan bobot model bawaan untuk dilatih lanjut.
3. Setelah training, skrip meminta URL unggah, mengunggah ONNX langsung ke Supabase Storage,
   lalu memanggil /training/complete. Backend memvalidasi ONNX dan mendaftarkannya sebagai
   model milik user (nonaktif, siap diaktifkan dari tab Model Deteksi).
Kode akses tidak pernah disimpan apa adanya; database hanya menyimpan hash SHA-256.
"""
import hashlib
import json
import math
import os
import secrets
import tempfile
import time
import uuid

import requests
from fastapi import APIRouter, Depends, Header, HTTPException, status
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

from app.core.config import SUPABASE_SERVICE_ROLE_KEY, SUPABASE_URL
from app.core.database import execute_query
from app.core.security import verify_supabase_access_token
from app.routers.detection import MAX_MODEL_BYTES, MODEL_BUCKET, ModelDownloadError, _download_model_from_storage
from app.routers.models import ModelValidationError, insert_auto_class_map, validate_onnx_file

router = APIRouter(prefix="/training", tags=["training"])

TRAINING_BUCKET = "training-images"
TOKEN_TTL_HOURS = 24
MAX_ACTIVE_TOKENS = 5
SIGNED_URL_SECONDS = 6 * 60 * 60
SCRIPT_PATH = os.path.join(os.path.dirname(os.path.dirname(__file__)), "training_assets", "voltrab_train.py")


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _storage_headers() -> dict:
    if not SUPABASE_URL or not SUPABASE_SERVICE_ROLE_KEY:
        raise HTTPException(status_code=500, detail="Penyimpanan belum dikonfigurasi di server.")
    return {
        "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
        "apikey": SUPABASE_SERVICE_ROLE_KEY,
        "Content-Type": "application/json",
    }


def _storage_url(path: str) -> str:
    return f"{SUPABASE_URL.rstrip('/')}/storage/v1{path}"


def _sign_one(bucket: str, path: str, seconds: int = SIGNED_URL_SECONDS) -> str:
    res = requests.post(
        _storage_url(f"/object/sign/{bucket}/{path.lstrip('/')}"),
        headers=_storage_headers(),
        json={"expiresIn": seconds},
        timeout=30,
    )
    if res.status_code != 200 or not res.json().get("signedURL"):
        raise HTTPException(status_code=502, detail=f"Gagal membuat tautan unduhan ({res.status_code}).")
    return _storage_url(res.json()["signedURL"])


def _sign_many(bucket: str, paths: list[str], seconds: int = SIGNED_URL_SECONDS) -> dict[str, str]:
    signed: dict[str, str] = {}
    for start in range(0, len(paths), 100):
        chunk = paths[start:start + 100]
        res = requests.post(
            _storage_url(f"/object/sign/{bucket}"),
            headers=_storage_headers(),
            json={"expiresIn": seconds, "paths": chunk},
            timeout=60,
        )
        if res.status_code != 200:
            raise HTTPException(status_code=502, detail=f"Gagal membuat tautan gambar ({res.status_code}).")
        for entry in res.json():
            if entry.get("signedURL") and not entry.get("error"):
                signed[entry["path"]] = _storage_url(entry["signedURL"])
    return signed


def _signed_upload_url(bucket: str, path: str) -> str:
    res = requests.post(
        _storage_url(f"/object/upload/sign/{bucket}/{path.lstrip('/')}"),
        headers=_storage_headers(),
        json={},
        timeout=30,
    )
    if res.status_code != 200 or not res.json().get("url"):
        raise HTTPException(status_code=502, detail=f"Gagal membuat tautan unggah ({res.status_code}).")
    return _storage_url(res.json()["url"])


def _delete_object(bucket: str, path: str) -> None:
    try:
        requests.delete(_storage_url(f"/object/{bucket}"), headers=_storage_headers(), json={"prefixes": [path]}, timeout=30)
    except requests.RequestException:
        pass


def _token_row(token: str | None) -> dict:
    """Kode akses yang masih berlaku beserta versi datasetnya; selain itu 401."""
    if not token or len(token) < 20:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Kode akses training tidak ada.")
    row = execute_query(
        """SELECT t.id AS token_id, t.user_id, t.version_id, t.expires_at, t.upload_path,
                  v.name AS version_name, v.target, v.item_ids::text[] AS item_ids, v.split, v.class_names, v.base_model_id
             FROM training_tokens t
             JOIN dataset_versions v ON v.id = t.version_id
            WHERE t.token_hash = %s AND t.used_at IS NULL AND t.expires_at > now()""",
        (_hash_token(token.strip()),),
        fetch="one",
    )
    if not row:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Kode akses tidak valid, sudah dipakai, atau sudah kedaluwarsa. Buat kode baru dari menu Dataset.",
        )
    return row


def _as_list(value) -> list:
    if isinstance(value, str):
        value = json.loads(value)
    return list(value or [])


def _as_dict(value) -> dict:
    if isinstance(value, str):
        value = json.loads(value)
    return dict(value or {})


@router.post("/versions/{version_id}/token")
def create_training_token(version_id: str, payload: dict = Depends(verify_supabase_access_token)):
    """Buat kode akses Colab (berlaku 24 jam, sekali pakai) untuk versi dataset milik user."""
    user_id = str(payload.get("sub") or "")
    try:
        uuid.UUID(version_id)
    except ValueError:
        raise HTTPException(status_code=404, detail="Versi dataset tidak ditemukan")
    version = execute_query(
        "SELECT id, name FROM dataset_versions WHERE id = %s AND user_id = %s",
        (version_id, user_id),
        fetch="one",
    )
    if not version:
        raise HTTPException(status_code=404, detail="Versi dataset tidak ditemukan")
    active = execute_query(
        "SELECT count(*) AS n FROM training_tokens WHERE user_id = %s AND used_at IS NULL AND expires_at > now()",
        (user_id,),
        fetch="one",
    )
    if active and active["n"] >= MAX_ACTIVE_TOKENS:
        raise HTTPException(status_code=429, detail=f"Maksimal {MAX_ACTIVE_TOKENS} kode akses aktif. Tunggu kode lama kedaluwarsa (24 jam).")

    token = secrets.token_urlsafe(32)
    row = execute_query(
        """INSERT INTO training_tokens (user_id, version_id, token_hash, expires_at)
           VALUES (%s, %s, %s, now() + make_interval(hours => %s))
           RETURNING expires_at""",
        (user_id, version_id, _hash_token(token), TOKEN_TTL_HOURS),
        fetch="one",
    )
    return {"token": token, "expires_at": row["expires_at"].isoformat(), "version_name": version["name"]}


@router.get("/script")
def training_script():
    """Skrip training yang dijalankan di Google Colab."""
    if not os.path.exists(SCRIPT_PATH):
        raise HTTPException(status_code=404, detail="Skrip training tidak ditemukan di server.")
    return FileResponse(SCRIPT_PATH, media_type="text/x-python", filename="voltrab_train.py")


@router.get("/job")
def training_job(x_training_token: str | None = Header(default=None)):
    """Data training untuk Colab: kelas, bobot dasar, dan setiap gambar beserta label YOLO-nya."""
    row = _token_row(x_training_token)
    class_names = [str(name) for name in _as_list(row["class_names"])]
    base = execute_query(
        "SELECT name, input_size, training_weights_path FROM yolo_models WHERE id = %s",
        (row["base_model_id"],),
        fetch="one",
    )
    if not base or not base.get("training_weights_path"):
        raise HTTPException(status_code=409, detail="Bobot model dasar (.pt) belum tersedia di server. Hubungi pengelola sistem.")

    split_of: dict[str, str] = {}
    for part, ids in _as_dict(row["split"]).items():
        for item_id in ids:
            split_of[str(item_id)] = part

    item_ids = [str(item_id) for item_id in (row["item_ids"] or [])]
    items = execute_query(
        "SELECT id, image_path, width, height, boxes FROM dataset_items WHERE id = ANY(%s::uuid[])",
        (item_ids,),
    ) if item_ids else []
    urls = _sign_many(TRAINING_BUCKET, [item["image_path"] for item in items])

    payload_items = []
    skipped = 0
    for item in items:
        url = urls.get(item["image_path"])
        part = split_of.get(str(item["id"]))
        if not url or part not in ("train", "val", "test"):
            skipped += 1
            continue
        labels = []
        for box in _as_list(item["boxes"]):
            if box.get("label") not in class_names:
                continue
            values = [float(box["cx"]), float(box["cy"]), float(box["w"]), float(box["h"])]
            if not all(math.isfinite(v) and 0 <= v <= 1 for v in values):
                continue
            labels.append(f"{class_names.index(box['label'])} " + " ".join(f"{v:.6f}" for v in values))
        ext = os.path.splitext(item["image_path"])[1].lower() or ".jpg"
        payload_items.append({"id": str(item["id"]), "split": part, "url": url, "ext": ext, "labels": labels})

    counts = {part: sum(1 for item in payload_items if item["split"] == part) for part in ("train", "val", "test")}
    if counts["train"] == 0 or counts["val"] == 0:
        raise HTTPException(status_code=409, detail="Versi dataset ini tidak punya data latih atau validasi yang masih tersedia.")

    return {
        "version": {"id": str(row["version_id"]), "name": row["version_name"], "target": row["target"]},
        "class_names": class_names,
        "imgsz": int(base.get("input_size") or 1024),
        "base_model": {"name": base["name"], "weights_url": _sign_one(MODEL_BUCKET, base["training_weights_path"])},
        "counts": counts,
        "skipped": skipped,
        "items": payload_items,
    }


@router.post("/upload-url")
def training_upload_url(x_training_token: str | None = Header(default=None)):
    """URL unggah ONNX langsung ke Storage (tidak lewat server, jadi tidak terbatas ukuran request)."""
    row = _token_row(x_training_token)
    path = f"users/{row['user_id']}/trained-{str(row['version_id'])[:8]}-{int(time.time())}.onnx"
    url = _signed_upload_url(MODEL_BUCKET, path)
    execute_query("UPDATE training_tokens SET upload_path = %s WHERE id = %s", (path, row["token_id"]), fetch="none")
    return {"upload_url": url, "path": path}


class TrainingCompleteBody(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    metrics: dict = Field(default_factory=dict)


ALLOWED_METRICS = (
    "precision", "recall", "map50", "map50_95",
    "test_precision", "test_recall", "test_map50", "test_map50_95",
    "base_precision", "base_recall", "base_map50", "base_map50_95",
    "epochs", "train_images", "val_images", "test_images",
)


@router.post("/complete")
def training_complete(body: TrainingCompleteBody, x_training_token: str | None = Header(default=None)):
    """Validasi ONNX hasil training lalu daftarkan sebagai model milik user (nonaktif)."""
    row = _token_row(x_training_token)
    path = row.get("upload_path")
    if not path:
        raise HTTPException(status_code=409, detail="Model belum diunggah. Minta URL unggah dulu.")
    # Klaim kode akses agar permintaan ganda tidak mendaftarkan model dua kali
    claimed = execute_query(
        "UPDATE training_tokens SET used_at = now() WHERE id = %s AND used_at IS NULL RETURNING id",
        (row["token_id"],),
        fetch="one",
    )
    if not claimed:
        raise HTTPException(status_code=409, detail="Kode akses ini sedang atau sudah dipakai.")
    try:
        return _register_trained_model(row, path, body)
    except Exception:
        # Gagal: kode akses dibuka lagi supaya bisa dicoba ulang
        execute_query("UPDATE training_tokens SET used_at = NULL WHERE id = %s", (row["token_id"],), fetch="none")
        raise


def _register_trained_model(row: dict, path: str, body: TrainingCompleteBody) -> dict:
    metrics = {}
    for key in ALLOWED_METRICS:
        value = body.metrics.get(key)
        if isinstance(value, (int, float)) and math.isfinite(value):
            metrics[key] = round(float(value), 4)

    tmp_path = os.path.join(tempfile.gettempdir(), f"training-{uuid.uuid4()}.onnx")
    try:
        try:
            _download_model_from_storage(path, tmp_path, MAX_MODEL_BYTES)
        except ModelDownloadError as exc:
            raise HTTPException(status_code=409, detail=f"File model belum ada di penyimpanan: {exc}")
        try:
            info = validate_onnx_file(tmp_path)
        except ModelValidationError as exc:
            _delete_object(MODEL_BUCKET, path)
            raise HTTPException(status_code=422, detail=f"Model hasil training ditolak: {exc}")
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)

    expected = [str(name) for name in _as_list(row["class_names"])]
    if info["class_names"] != expected:
        _delete_object(MODEL_BUCKET, path)
        raise HTTPException(status_code=422, detail=f"Nama kelas model {info['class_names']} tidak sama dengan dataset {expected}.")

    model = execute_query(
        """INSERT INTO yolo_models
             (name, description, file_path, file_size, is_active, uploaded_by, owner_id, is_system, is_enabled,
              status, class_names, input_size, source, trained_from, metrics)
           VALUES (%s, %s, %s, %s, false, %s, %s, false, false, 'ready', %s::jsonb, %s, 'training', %s, %s::jsonb)
           RETURNING id""",
        (
            body.name.strip(),
            f"Hasil training dari versi dataset \"{row['version_name']}\"",
            path,
            info["file_size"],
            row["user_id"],
            row["user_id"],
            json.dumps(info["class_names"]),
            info["input_size"],
            row["base_model_id"],
            json.dumps(metrics),
        ),
        fetch="one",
    )
    insert_auto_class_map(str(model["id"]), info["class_names"])
    execute_query(
        "UPDATE training_tokens SET model_id = %s WHERE id = %s",
        (model["id"], row["token_id"]),
        fetch="none",
    )
    return {"model_id": str(model["id"]), "name": body.name.strip(), "status": "ready", "metrics": metrics}
