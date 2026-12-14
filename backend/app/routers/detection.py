"""
Router deteksi simbol pada gambar denah menggunakan model ONNX (OpenCV).
Menerima upload gambar, menjalankan inferensi dengan model bawaan + model aktif milik user,
menggabungkan hasilnya, lalu mengembalikan hasil deteksi.
"""
import ctypes
import gc
import os
import re
import uuid
import base64
import ast
import threading
import tempfile
from collections import OrderedDict
from dataclasses import dataclass, field
import cv2
import numpy as np
from PIL import Image as _PILImage
import onnxruntime as ort
import requests
from fastapi import APIRouter, UploadFile, File, HTTPException, Depends, status
from app.core.security import verify_supabase_access_token
from app.core.config import UPLOAD_DIR
from app.core.database import execute_query
from app.models.schemas import DetectionResponse, DetectionResultItem

router = APIRouter(prefix="/detect", tags=["detection"])

# --- DAFTAR KELAS ---
# Nama kelas utama dibaca dari metadata ONNX (_read_onnx_class_names).
# Daftar ini hanya cadangan bila metadata tidak tersedia, dengan urutan sesuai model 4 kelas penelitian.
# Daftar ini juga menjadi 4 kelas standar tujuan pemetaan kelas model milik user.
CLASSES = ['saklar ganda', 'saklar tunggal', 'stop kontak', 'titik lampu']
STANDARD_LABELS = CLASSES

# Pemasangan objek dengan komponen katalog dilakukan pengguna pada tahap koreksi di frontend,
# karena id katalog berbeda pada setiap pengguna. Karena itu tidak ada pemetaan id baku per kelas.
LABEL_TO_COMPONENT: dict[str, str] = {}

from app.core.config import SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY

MODEL_BUCKET = "yolo-models"
MODEL_CACHE_DIR = os.path.join(tempfile.gettempdir(), "voltrab_models")
os.makedirs(MODEL_CACHE_DIR, exist_ok=True)

CONF_THRESHOLD = 0.50
IOU_THRESHOLD = 0.40
DEFAULT_INPUT_SIZE = (640, 640)  # (tinggi, lebar) bila ukuran input tidak terbaca dari ONNX

USER_MODEL_DISK_CACHE = 20     # file model user yang disimpan di disk agar tidak diunduh ulang
USER_SESSION_LIMIT = 3         # sesi onnxruntime model user yang disimpan di memori (+-70-120 MB per sesi saat diam)
MAX_MODEL_BYTES = 150 * 1024 * 1024

# Memori: YOLOv8s 1024 di OpenCV memakai +-390 MB selama hidup, sedangkan container dibatasi 1 GB.
# Model bawaan disimpan di memori (OpenCV, sama seperti sebelumnya). Model user disimpan di memori sebagai
# sesi onnxruntime tanpa memory arena (+-70-120 MB saat diam, diukur pada YOLOv8s 1024), maksimal
# USER_SESSION_LIMIT sesi (LRU). Inferensi model user tetap dijalankan satu per satu.
_user_inference_lock = threading.Semaphore(1)


class ModelDownloadError(RuntimeError):
    pass


@dataclass
class LoadedModel:
    """Satu model ONNX beserta informasinya. Model bawaan punya `net` OpenCV yang disimpan di memori;
    model user `net`-nya kosong dan dimuat onnxruntime hanya saat dipakai."""
    id: str
    name: str
    is_system: bool
    updated_at_key: str | None
    net: object | None
    classes: list[str]
    input_size: tuple[int, int]
    path: str
    session: object | None = None
    lock: threading.Lock = field(default_factory=threading.Lock)


# Cache: model bawaan (OpenCV) selalu di memori; model user hanya info + file di disk (LRU)
_cache_lock = threading.Lock()
_system_model: LoadedModel | None = None
_user_models: "OrderedDict[str, LoadedModel]" = OrderedDict()
_load_locks: dict[str, threading.Lock] = {}


def _read_onnx_input_size(model_path: str) -> tuple[int, int]:
    """Baca ukuran input (tinggi, lebar) model dari ONNX, mis. [1, 3, 640, 640] atau [1, 3, 1024, 1024]."""
    try:
        shape = ort.InferenceSession(model_path, providers=["CPUExecutionProvider"]).get_inputs()[0].shape
        h, w = int(shape[2]), int(shape[3])
        if h > 0 and w > 0:
            return h, w
    except (ValueError, TypeError, IndexError, RuntimeError):
        pass
    return DEFAULT_INPUT_SIZE


def _letterbox(frame: np.ndarray, size: tuple[int, int]) -> tuple[np.ndarray, float, int, int]:
    """Perkecil gambar dengan menjaga perbandingan sisi lalu isi sisa kanvas dengan abu-abu 114,
    sama seperti LetterBox Ultralytics saat pelatihan dan pengujian model.
    Mengembalikan kanvas, skala, dan geser kiri/atas untuk memetakan kotak kembali ke gambar asli."""
    in_h, in_w = size
    h_img, w_img = frame.shape[:2]
    scale = min(in_w / w_img, in_h / h_img)
    new_w, new_h = int(round(w_img * scale)), int(round(h_img * scale))
    pad_w, pad_h = (in_w - new_w) / 2, (in_h - new_h) / 2
    left, top = int(round(pad_w - 0.1)), int(round(pad_h - 0.1))
    resized = cv2.resize(frame, (new_w, new_h), interpolation=cv2.INTER_LINEAR) if (new_w, new_h) != (w_img, h_img) else frame
    canvas = np.full((in_h, in_w, 3), 114, dtype=np.uint8)
    canvas[top:top + new_h, left:left + new_w] = resized
    return canvas, scale, left, top


def _read_onnx_class_names(model_path: str) -> list[str] | None:
    """Baca urutan class yang ditanam Ultralytics pada metadata ONNX."""
    try:
        metadata = ort.InferenceSession(
            model_path,
            providers=["CPUExecutionProvider"],
        ).get_modelmeta().custom_metadata_map
        raw_names = metadata.get("names")
        if not raw_names:
            return None
        parsed = ast.literal_eval(raw_names)
        if isinstance(parsed, dict):
            ordered = [str(parsed[key]) for key in sorted(parsed, key=lambda value: int(value))]
            return ordered or None
        if isinstance(parsed, list):
            return [str(value) for value in parsed] or None
    except (ValueError, SyntaxError, TypeError, RuntimeError):
        return None
    return None


def normalize_label(value: str) -> str:
    """Samakan penulisan nama kelas: huruf kecil, spasi/garis bawah/strip jadi satu spasi."""
    return re.sub(r"[\s_\-]+", " ", str(value)).strip().lower()


def auto_standard_label(class_name: str) -> str | None:
    """Kelas yang namanya sama dengan salah satu dari 4 kelas standar dipetakan otomatis."""
    normalized = normalize_label(class_name)
    return normalized if normalized in STANDARD_LABELS else None


def _updated_at_key(row: dict) -> str | None:
    """Penanda versi berkas model di cache. Model user memakai path berkasnya (setiap unggahan punya path baru),
    sehingga mengaktifkan/menonaktifkan model (yang mengubah updated_at) tidak memicu unduh ulang."""
    if not row.get("is_system") and row.get("file_path"):
        return f"file:{row['file_path']}"
    updated_at = row.get("updated_at")
    return updated_at.isoformat() if updated_at else None


def _get_active_model_row() -> dict | None:
    """Cadangan lama: model dengan is_active, dipakai bila belum ada model bawaan (is_system)."""
    try:
        return execute_query(
            """SELECT id, name, file_path, updated_at, is_active
               FROM yolo_models
               ORDER BY is_active DESC, updated_at DESC NULLS LAST, created_at DESC
               LIMIT 1""",
            fetch="one",
        )
    except Exception as e:
        print(f"[MODEL ERROR] Gagal query model aktif: {e}")
        return None


def _get_system_row() -> dict | None:
    row = execute_query(
        """SELECT id, name, file_path, updated_at, is_system
             FROM yolo_models
            WHERE is_system AND status = 'ready' AND file_path IS NOT NULL
            LIMIT 1""",
        fetch="one",
    )
    if row:
        return row
    fallback = _get_active_model_row()
    if fallback and fallback.get("file_path"):
        return {**fallback, "is_system": True}
    return None


def _get_user_active_row(user_id: str | None) -> dict | None:
    """Model milik user yang sedang aktif (hanya satu); None bila user memakai model bawaan."""
    if not user_id:
        return None
    return execute_query(
        """SELECT id, name, file_path, updated_at, is_system
             FROM yolo_models
            WHERE owner_id = %s AND is_enabled AND NOT is_system
              AND status = 'ready' AND file_path IS NOT NULL
            ORDER BY updated_at DESC NULLS LAST, created_at DESC
            LIMIT 1""",
        (user_id,),
        fetch="one",
    )


def _get_model_rows(user_id: str | None) -> list[dict]:
    """Model yang dipakai deteksi: satu model saja. Model milik user yang aktif menggantikan model bawaan;
    bila user tidak mengaktifkan model apa pun, model bawaan yang dipakai."""
    user_row = _get_user_active_row(user_id)
    if user_row:
        return [user_row]
    system_row = _get_system_row()
    return [system_row] if system_row else []


def _get_class_maps(model_ids: list[str]) -> dict[str, dict[str, str | None]]:
    """Pemetaan kelas yang diatur user: {model_id: {nama_kelas: kelas_standar atau None (abaikan)}}."""
    if not model_ids:
        return {}
    rows = execute_query(
        "SELECT model_id, class_name, standard_label FROM model_class_map WHERE model_id = ANY(%s::uuid[])",
        (model_ids,),
        fetch="all",
    ) or []
    maps: dict[str, dict[str, str | None]] = {}
    for row in rows:
        maps.setdefault(str(row["model_id"]), {})[row["class_name"]] = row.get("standard_label")
    return maps


def _download_model_from_storage(file_path: str, dest_path: str, max_bytes: int | None = None) -> str:
    """Unduh file ONNX private dari Supabase Storage menggunakan service role key."""
    if not SUPABASE_URL or not SUPABASE_SERVICE_ROLE_KEY:
        raise ModelDownloadError("SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY belum dikonfigurasi")

    object_path = file_path.lstrip("/")
    download_url = f"{SUPABASE_URL}/storage/v1/object/{MODEL_BUCKET}/{object_path}"
    headers = {
        "Authorization": f"Bearer {SUPABASE_SERVICE_ROLE_KEY}",
        "apikey": SUPABASE_SERVICE_ROLE_KEY,
    }

    with requests.get(download_url, headers=headers, timeout=60, stream=True) as res:
        if res.status_code != 200:
            raise ModelDownloadError(f"Gagal download model dari storage ({res.status_code})")
        total = 0
        tmp_path = f"{dest_path}.part"
        try:
            with open(tmp_path, "wb") as f:
                for chunk in res.iter_content(chunk_size=1024 * 1024):
                    total += len(chunk)
                    if max_bytes is not None and total > max_bytes:
                        raise ModelDownloadError(f"Ukuran file melebihi {max_bytes // (1024 * 1024)} MB")
                    f.write(chunk)
            os.replace(tmp_path, dest_path)
        finally:
            if os.path.exists(tmp_path):
                os.remove(tmp_path)
    return dest_path


def _ort_session(path: str) -> ort.InferenceSession:
    """Sesi onnxruntime hemat memori: tanpa memory arena, agar memori kembali setelah sesi dilepas."""
    options = ort.SessionOptions()
    options.enable_cpu_mem_arena = False
    options.enable_mem_pattern = False
    return ort.InferenceSession(path, options, providers=["CPUExecutionProvider"])


def release_memory() -> None:
    """Kembalikan memori yang sudah dilepas Python/onnxruntime ke sistem operasi."""
    gc.collect()
    try:
        ctypes.CDLL("libc.so.6").malloc_trim(0)
    except (OSError, AttributeError):
        pass


def _parse_class_names(raw_names: str | None) -> list[str] | None:
    if not raw_names:
        return None
    try:
        parsed = ast.literal_eval(raw_names)
    except (ValueError, SyntaxError):
        return None
    if isinstance(parsed, dict):
        try:
            return [str(parsed[key]) for key in sorted(parsed, key=lambda value: int(value))] or None
        except (TypeError, ValueError):
            return None
    if isinstance(parsed, list):
        return [str(value) for value in parsed] or None
    return None


def read_onnx_info(path: str) -> tuple[list[str] | None, tuple[int, int]]:
    """Nama kelas dan ukuran input dari satu sesi onnxruntime (untuk model user)."""
    session = _ort_session(path)
    try:
        names = _parse_class_names(session.get_modelmeta().custom_metadata_map.get("names"))
        try:
            shape = session.get_inputs()[0].shape
            size = (int(shape[2]), int(shape[3]))
        except (TypeError, ValueError, IndexError):
            size = DEFAULT_INPUT_SIZE
        return names, size
    finally:
        del session
        release_memory()


def _remove_file(path: str | None) -> None:
    if path and os.path.exists(path):
        try:
            os.remove(path)
        except OSError:
            pass


def load_model_file(path: str, row: dict) -> LoadedModel:
    """Model bawaan: muat dengan OpenCV, sama seperti backend sebelumnya.
    Model user: hanya baca info (kelas, ukuran input); modelnya dimuat saat deteksi."""
    if not row.get("is_system"):
        names, size = read_onnx_info(path)
        return LoadedModel(
            id=str(row["id"]),
            name=str(row.get("name") or "Model"),
            is_system=False,
            updated_at_key=_updated_at_key(row),
            net=None,
            classes=names or CLASSES,
            input_size=size,
            path=path,
            session=_ort_session(path),
        )
    net = cv2.dnn.readNetFromONNX(path)
    return LoadedModel(
        id=str(row["id"]),
        name=str(row.get("name") or "Model"),
        is_system=bool(row.get("is_system")),
        updated_at_key=_updated_at_key(row),
        net=net,
        classes=_read_onnx_class_names(path) or CLASSES,
        input_size=_read_onnx_input_size(path),
        path=path,
    )


def _cached(row: dict) -> LoadedModel | None:
    key = str(row["id"])
    if row.get("is_system"):
        model = _system_model if _system_model and _system_model.id == key else None
    else:
        model = _user_models.get(key)
    if model and model.updated_at_key == _updated_at_key(row) and os.path.exists(model.path):
        if not row.get("is_system"):
            _user_models.move_to_end(key)
        return model
    return None


def get_model(row: dict) -> LoadedModel:
    """Ambil model dari cache, atau unduh dan muat bila belum ada / sudah berubah."""
    global _system_model
    key = str(row["id"])
    with _cache_lock:
        model = _cached(row)
        if model:
            return model
        load_lock = _load_locks.setdefault(key, threading.Lock())

    with load_lock:
        with _cache_lock:
            model = _cached(row)
            if model:
                return model
        path = os.path.join(MODEL_CACHE_DIR, f"{key}.onnx")
        _download_model_from_storage(row["file_path"], path, MAX_MODEL_BYTES)
        print(f"[INFO] Memuat model ONNX dari Supabase: {row['file_path']}")
        model = load_model_file(path, row)
        print(f"[INFO] Ukuran input model {model.name}: {model.input_size[1]}x{model.input_size[0]}")
        with _cache_lock:
            if model.is_system:
                old = _system_model
                _system_model = model
                if old and old.path != model.path:
                    _remove_file(old.path)
            else:
                _user_models[key] = model
                _user_models.move_to_end(key)
                while len(_user_models) > USER_MODEL_DISK_CACHE:
                    _, evicted = _user_models.popitem(last=False)
                    _remove_file(evicted.path)
                _trim_user_sessions()
        return model


def _trim_user_sessions() -> None:
    """Simpan paling banyak USER_SESSION_LIMIT sesi model user di memori (yang terakhir dipakai).
    Dipanggil dengan _cache_lock terkunci."""
    with_session = [m for m in _user_models.values() if m.session is not None]
    excess = len(with_session) - USER_SESSION_LIMIT
    if excess > 0:
        for model in with_session[:excess]:
            model.session = None
        release_memory()


def load_into_memory(row: dict) -> LoadedModel:
    """Pastikan model (bawaan atau milik user) sudah ada di memori server, siap dipakai deteksi."""
    model = get_model(row)
    if not model.is_system and model.session is None:
        with _user_inference_lock:
            if model.session is None:
                model.session = _ort_session(model.path)
        with _cache_lock:
            if str(row["id"]) in _user_models:
                _user_models.move_to_end(str(row["id"]))
            _trim_user_sessions()
    return model


def preload_active_model():
    """Dipanggil saat startup: muat model bawaan dan model user yang sedang aktif ke memori,
    agar request pertama tidak memuat model dari nol."""
    try:
        row = _get_system_row()
        if row:
            get_model(row)
        else:
            print("[MODEL WARNING] Preload model dilewati: belum ada model bawaan.")
    except Exception as exc:
        print(f"[MODEL WARNING] Preload model dilewati: {exc}")
    try:
        user_rows = execute_query(
            """SELECT id, name, file_path, updated_at, is_system
                 FROM yolo_models
                WHERE is_enabled AND NOT is_system AND status = 'ready' AND file_path IS NOT NULL
                ORDER BY updated_at DESC NULLS LAST
                LIMIT %s""",
            (USER_SESSION_LIMIT,),
            fetch="all",
        ) or []
        for user_row in reversed(user_rows):
            load_into_memory(user_row)
    except Exception as exc:
        print(f"[MODEL WARNING] Preload model user dilewati: {exc}")


def run_model(model: LoadedModel, frame: np.ndarray) -> list[dict]:
    """Jalankan satu model YOLOv8 (OpenCV DNN atau ONNX Runtime) pada gambar:
    letterbox, confidence 0,50, NMS per kelas IoU 0,40. Kotak dalam piksel gambar asli."""
    h_img, w_img = frame.shape[:2]
    in_h, in_w = model.input_size

    # Pre-processing: letterbox seperti saat pelatihan, bukan menarik gambar menjadi persegi
    canvas, scale, pad_left, pad_top = _letterbox(frame, (in_h, in_w))
    blob = cv2.dnn.blobFromImage(canvas, 1/255.0, (in_w, in_h), swapRB=True, crop=False)
    if model.net is not None:
        with model.lock:  # net OpenCV tidak aman dipakai dua request bersamaan
            model.net.setInput(blob)
            outputs = model.net.forward()
    else:
        # Model user: sesi onnxruntime disimpan di memori; inferensi satu per satu,
        # memori kerja inferensi dikembalikan ke sistem setelah selesai
        with _user_inference_lock:
            session = model.session
            if session is None:
                session = _ort_session(model.path)
                model.session = session
            try:
                outputs = session.run(None, {session.get_inputs()[0].name: blob})[0]
            finally:
                del session
                release_memory()

    # Post-processing
    predictions = np.squeeze(outputs).T
    class_ids, confidences, boxes = [], [], []

    for row in predictions:
        scores = row[4:]
        class_id = np.argmax(scores)
        confidence = scores[class_id]

        if confidence >= CONF_THRESHOLD:
            cx, cy, w, h = row[0], row[1], row[2], row[3]

            # Koordinat kanvas letterbox dikembalikan ke piksel gambar asli
            left = int((cx - w / 2.0 - pad_left) / scale)
            top = int((cy - h / 2.0 - pad_top) / scale)
            width = int(w / scale)
            height = int(h / scale)

            left = max(0, left)
            top = max(0, top)
            width = max(0, min(w_img - left, width))
            height = max(0, min(h_img - top, height))

            boxes.append([left, top, width, height])
            confidences.append(float(confidence))
            class_ids.append(class_id)

    # NMS per kelas (bukan agnostik kelas) dengan ambang IoU 0,40
    keep_indices: list[int] = []
    if boxes:
        for cls in set(class_ids):
            cls_idx = [i for i, c in enumerate(class_ids) if c == cls]
            cls_boxes = [boxes[i] for i in cls_idx]
            cls_confs = [confidences[i] for i in cls_idx]
            nms = cv2.dnn.NMSBoxes(cls_boxes, cls_confs, CONF_THRESHOLD, IOU_THRESHOLD)
            if len(nms) > 0:
                for k in nms.flatten():
                    keep_indices.append(cls_idx[int(k)])
        keep_indices.sort(key=lambda i: confidences[i], reverse=True)

    results = []
    for index in keep_indices:
        c_id = class_ids[index]
        label = model.classes[c_id] if c_id < len(model.classes) else f"Unknown-{c_id}"
        results.append({"label": label, "confidence": confidences[index], "box": boxes[index]})
    return results


def map_label(model: LoadedModel, raw_label: str, class_map: dict[str, str | None]) -> str | None:
    """Ubah label model ke kelas standar. None = kelas diabaikan user.
    Model bawaan tidak diubah agar hasilnya sama persis dengan sebelumnya."""
    if model.is_system:
        return raw_label
    if raw_label in class_map:
        return class_map[raw_label]
    return auto_standard_label(raw_label) or raw_label


def merge_across_models(items: list[dict]) -> list[dict]:
    """Gabungkan hasil beberapa model: NMS per kelas (nama dinormalkan) dengan IoU 0,40,
    sehingga objek yang ditemukan beberapa model hanya muncul sekali (confidence tertinggi)."""
    groups: dict[str, list[int]] = {}
    for i, item in enumerate(items):
        groups.setdefault(normalize_label(item["label"]), []).append(i)
    keep: list[int] = []
    for idx in groups.values():
        nms = cv2.dnn.NMSBoxes([items[i]["box"] for i in idx], [items[i]["confidence"] for i in idx], CONF_THRESHOLD, IOU_THRESHOLD)
        if len(nms) > 0:
            keep.extend(idx[int(k)] for k in np.array(nms).flatten())
    keep.sort(key=lambda i: items[i]["confidence"], reverse=True)
    return [items[i] for i in keep]


def run_detection(image_path: str, user_id: str | None) -> tuple[list[dict], list[dict], list[str]]:
    """Jalankan model aktif pengguna (atau model bawaan), lalu format bbox ke persentase (0-100).
    Mengembalikan (deteksi, model yang dipakai, peringatan)."""
    rows = _get_model_rows(user_id)
    if not rows:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Belum ada model di Supabase. Silakan upload model ONNX terlebih dahulu.",
        )

    frame = cv2.imread(image_path)
    if frame is None:
        return [], [], []
    h_img, w_img = frame.shape[:2]

    class_maps = _get_class_maps([str(row["id"]) for row in rows if not row.get("is_system")])
    items: list[dict] = []
    models_used: list[dict] = []
    warnings: list[str] = []

    for row in rows:
        try:
            model = get_model(row)
            raw_items = run_model(model, frame)
        except Exception as exc:
            if row.get("is_system"):
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail=f"Gagal memuat model aktif dari Supabase: {exc}",
                )
            # Model milik user gagal: pakai model bawaan agar deteksi tetap berjalan
            print(f"[MODEL WARNING] Model {row.get('name')} gagal, beralih ke model bawaan: {exc}")
            warnings.append(f"Model \"{row.get('name')}\" gagal dijalankan; deteksi memakai model bawaan.")
            system_row = _get_system_row()
            if not system_row:
                raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="Model bawaan belum tersedia.")
            try:
                model = get_model(system_row)
                raw_items = run_model(model, frame)
            except Exception as system_exc:
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail=f"Gagal memuat model aktif dari Supabase: {system_exc}",
                )
        class_map = class_maps.get(model.id, {})
        for item in raw_items:
            label = map_label(model, item["label"], class_map)
            if label is None:
                continue
            items.append({**item, "label": label, "model_id": model.id, "model_name": model.name})
        models_used.append({"id": model.id, "name": model.name, "is_system": model.is_system})

    if len(models_used) > 1:
        items = merge_across_models(items)

    detections = []
    for item in items:
        left, top, width, height = item["box"]

        # --- KONVERSI PIXEL KE PERSENTASE (0 - 100%) ---
        # Dibutuhkan agar Frontend React bisa membaca kordinat dengan benar
        percent_x = max(0, (left / w_img) * 100)
        percent_y = max(0, (top / h_img) * 100)
        percent_w = min(100 - percent_x, (width / w_img) * 100)
        percent_h = min(100 - percent_y, (height / h_img) * 100)

        detections.append({
            "label": item["label"],
            "confidence": round(item["confidence"], 3),
            "bbox": {
                "x": percent_x,
                "y": percent_y,
                "width": percent_w,
                "height": percent_h
            },
            "model_id": item["model_id"],
            "model_name": item["model_name"],
        })

    return detections, models_used, warnings


@router.post("", response_model=DetectionResponse)
async def detect_components(
    file: UploadFile = File(...),
    payload: dict = Depends(verify_supabase_access_token),
):
    """
    Unggah gambar denah lalu jalankan deteksi YOLOv8 dengan model aktif pengguna atau model bawaan.
    """
    if not payload:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Token tidak valid")

    if not file.content_type or not file.content_type.startswith("image/"):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="File harus berupa gambar")

    file_ext = os.path.splitext(file.filename or "upload.jpg")[1] or ".jpg"
    file_name = f"{uuid.uuid4()}{file_ext}"
    file_path = os.path.join(UPLOAD_DIR, file_name)

    content = await file.read()
    # M6: validasi isi file benar-benar gambar (bukan sekadar content_type dari client).
    # Tolak SVG (bisa sisipkan script) dan format berbahaya lain.
    try:
        import io as _io
        _img = _PILImage.open(_io.BytesIO(content))
        _img.verify()  # pastikan file gambar valid
        _img = _PILImage.open(_io.BytesIO(content))  # buka ulang setelah verify
        if _img.format not in ("JPEG", "PNG", "WEBP", "BMP"):
            raise ValueError(f"format {_img.format} tidak diizinkan")
        # Re-encode ke format aman (buang metadata/script tersembunyi)
        _buf = _io.BytesIO()
        _save_fmt = "PNG" if _img.format == "PNG" else "JPEG"
        if _save_fmt == "JPEG" and _img.mode in ("RGBA", "LA", "PA"):
            _img = _img.convert("RGB")
        _img.save(_buf, format=_save_fmt)
        content = _buf.getvalue()
        _safe_mime = "image/png" if _save_fmt == "PNG" else "image/jpeg"
    except Exception as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="File bukan gambar yang valid",
        )
    with open(file_path, "wb") as f:
        f.write(content)

    try:
        # 1. Jalankan deteksi dengan satu model (model aktif pengguna atau model bawaan)
        onnx_results, models_used, warnings = run_detection(file_path, str(payload.get("sub")))

        # 2. Iterasi Hasil Deteksi untuk Pencocokan ID Komponen
        for det in onnx_results:
            det["matched_component_id"] = LABEL_TO_COMPONENT.get(det["label"])

        # 3. Konversi Gambar Asli ke Base64 (Untuk Response)
        image_b64 = None
        try:
            with open(file_path, "rb") as f:
                image_b64 = f"data:{_safe_mime};base64,{base64.b64encode(f.read()).decode()}"
        except Exception:
            pass
    finally:
        # 4. Hapus File Sementara
        try:
            os.remove(file_path)
        except OSError:
            pass

    return DetectionResponse(
        detections=[DetectionResultItem(**d) for d in onnx_results],
        image_url=image_b64,
        models_used=models_used,
        warnings=warnings,
    )
