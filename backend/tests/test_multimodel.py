"""Uji deteksi multi-model dan validasi model (tanpa database/Supabase: semua dipalsukan).

File model uji (tests/assets/*.onnx) tidak disimpan di repo karena besar. Jika folder assets
tidak lengkap, seluruh tes di file ini dilewati. Lihat tests/assets/README.md.
"""
import os
import shutil
import sys
from datetime import datetime, timezone

import cv2
import pytest
from fastapi import HTTPException

ASSETS = os.path.join(os.path.dirname(__file__), "assets")
_NEEDED = ["uji4_640.onnx", "uji4_1024.onnx", "coco_n_640.onnx", "coco_s_1024.onnx", "r1.jpg"]
if not all(os.path.exists(os.path.join(ASSETS, f)) for f in _NEEDED):
    pytest.skip("File model uji belum ada di tests/assets", allow_module_level=True)

sys.path.insert(0, os.path.dirname(__file__))
from app.routers import detection  # noqa: E402
from app.routers import models as models_router  # noqa: E402
import reference_detection_v1 as original  # noqa: E402
IMAGES = ["r1.jpg", "r2.jpg", "bus.jpg", "zidane.jpg"]
MODELS = ["uji4_640.onnx", "uji4_1024.onnx", "coco_n_640.onnx", "coco_s_1024.onnx"]
UPDATED = datetime(2026, 10, 19, 17, 56, 49, tzinfo=timezone.utc)
USER = "22222222-2222-4222-8222-222222222222"


def asset(name):
    return os.path.join(ASSETS, name)


def row(model_id, name, is_system, path):
    return {"id": model_id, "name": name, "is_system": is_system, "file_path": path, "updated_at": UPDATED}


def run_original(model_file, image_file):
    """Jalankan kode deteksi LAMA apa adanya dengan satu model."""
    net = cv2.dnn.readNetFromONNX(asset(model_file))
    original._yolo_net = net
    original._cached_model_classes = original._read_onnx_class_names(asset(model_file))
    original._cached_input_size = original._read_onnx_input_size(asset(model_file))
    original.get_onnx_model = lambda force_reload=False: net
    return original.run_onnx_detection(asset(image_file))


@pytest.fixture
def setup_models(monkeypatch):
    """Pasang daftar model palsu: rows = [(id, nama, bawaan?, file, ...)], maps = pemetaan kelas."""
    def _setup(specs, maps=None, broken=()):
        loaded = {}
        rows = []
        for model_id, name, is_system, file_name in specs:
            r = row(model_id, name, is_system, file_name)
            rows.append(r)
            if model_id not in broken:
                loaded[model_id] = detection.load_model_file(asset(file_name), r)

        def fake_get_model(r):
            if r["id"] in broken:
                raise RuntimeError("file rusak")
            return loaded[r["id"]]

        monkeypatch.setattr(detection, "_get_model_rows", lambda user_id: rows)
        monkeypatch.setattr(detection, "_get_class_maps", lambda ids: maps or {})
        monkeypatch.setattr(detection, "get_model", fake_get_model)
    return _setup


def strip_model(dets):
    return [{k: v for k, v in d.items() if k not in ("model_id", "model_name")} for d in dets]


@pytest.mark.parametrize("model_file", MODELS)
@pytest.mark.parametrize("image_file", IMAGES)
def test_regresi_model_bawaan_sama_persis_dengan_kode_lama(setup_models, model_file, image_file):
    setup_models([("sys", "bawaan", True, model_file)])
    lama = run_original(model_file, image_file)
    baru, used, warnings = detection.run_detection(asset(image_file), USER)
    assert strip_model(baru) == lama
    assert [m["id"] for m in used] == ["sys"] and warnings == []


def test_ada_objek_terdeteksi_di_data_uji(setup_models):
    setup_models([("sys", "bawaan", True, "uji4_640.onnx")])
    baru, _, _ = detection.run_detection(asset("r1.jpg"), USER)
    assert len(baru) >= 10  # sanity: uji regresi tidak lolos hanya karena sama-sama kosong


@pytest.mark.parametrize("image_file", IMAGES)
def test_model_sama_dipasang_dua_kali_tidak_dobel(setup_models, image_file):
    """Model user berjalan di onnxruntime, model bawaan di OpenCV: angkanya bisa beda sangat tipis,
    tapi objek yang sama tidak boleh muncul dua kali."""
    setup_models([("sys", "bawaan", True, "uji4_640.onnx"), ("u1", "salinan", False, "uji4_640.onnx")])
    gabung, used, _ = detection.run_detection(asset(image_file), USER)
    tunggal = run_original("uji4_640.onnx", image_file)
    assert len(gabung) == len(tunggal)
    for label in {d["label"] for d in tunggal}:
        a = sorted((d["bbox"]["x"], d["bbox"]["y"]) for d in gabung if d["label"] == label)
        b = sorted((d["bbox"]["x"], d["bbox"]["y"]) for d in tunggal if d["label"] == label)
        assert len(a) == len(b)
        assert all(abs(p[0] - q[0]) < 0.5 and abs(p[1] - q[1]) < 0.5 for p, q in zip(a, b))
    assert len(used) == 2


def test_model_user_onnxruntime_setara_opencv(setup_models):
    """Model user (onnxruntime) memberi hasil setara model yang sama di OpenCV."""
    setup_models([("sys", "kosong", True, "coco_n_640.onnx"), ("u1", "uji", False, "uji4_640.onnx")])
    hasil, _, _ = detection.run_detection(asset("r1.jpg"), USER)
    dari_user = [d for d in hasil if d["model_id"] == "u1"]
    pembanding = run_original("uji4_640.onnx", "r1.jpg")
    assert len(dari_user) == len(pembanding)
    for a, b in zip(sorted(dari_user, key=lambda d: (d["bbox"]["x"], d["bbox"]["y"])),
                    sorted(pembanding, key=lambda d: (d["bbox"]["x"], d["bbox"]["y"]))):
        assert a["label"] == b["label"] and abs(a["confidence"] - b["confidence"]) <= 0.002
        assert abs(a["bbox"]["x"] - b["bbox"]["x"]) < 0.5 and abs(a["bbox"]["width"] - b["bbox"]["width"]) < 0.5


def test_model_berbeda_hasilnya_digabung(setup_models):
    setup_models([("sys", "bawaan", True, "uji4_640.onnx"), ("u1", "coco", False, "coco_n_640.onnx")])
    gabung, used, _ = detection.run_detection(asset("zidane.jpg"), USER)
    labels = {d["label"] for d in gabung}
    assert "person" in labels  # kelas baru dari model user tetap muncul (belum dipetakan)
    assert {d["model_name"] for d in gabung if d["label"] == "person"} == {"coco"}
    confs = [d["confidence"] for d in gabung]
    assert confs == sorted(confs, reverse=True)


def test_kelas_yang_diabaikan_dibuang(setup_models):
    setup_models(
        [("sys", "bawaan", True, "uji4_640.onnx"), ("u1", "coco", False, "coco_n_640.onnx")],
        maps={"u1": {"person": None}},
    )
    gabung, _, _ = detection.run_detection(asset("zidane.jpg"), USER)
    assert "person" not in {d["label"] for d in gabung}


def test_kelas_dipetakan_ke_kelas_standar(setup_models):
    setup_models(
        [("sys", "bawaan", True, "uji4_640.onnx"), ("u1", "coco", False, "coco_n_640.onnx")],
        maps={"u1": {"person": "titik lampu"}},
    )
    gabung, _, _ = detection.run_detection(asset("zidane.jpg"), USER)
    assert "person" not in {d["label"] for d in gabung}
    assert any(d["label"] == "titik lampu" and d["model_name"] == "coco" for d in gabung)


def test_pemetaan_otomatis_nama_mirip():
    model = detection.LoadedModel("u", "u", False, None, None, [], (640, 640), "")
    assert detection.map_label(model, "Saklar_Ganda", {}) == "saklar ganda"
    assert detection.map_label(model, "STOP-KONTAK", {}) == "stop kontak"
    assert detection.map_label(model, "MCB", {}) == "MCB"
    system = detection.LoadedModel("s", "s", True, None, None, [], (640, 640), "")
    assert detection.map_label(system, "Saklar Ganda", {}) == "Saklar Ganda"  # model bawaan tidak diubah


def test_model_user_rusak_dilewati_dengan_peringatan(setup_models):
    setup_models([("sys", "bawaan", True, "uji4_640.onnx"), ("u1", "rusak", False, "uji4_640.onnx")], broken={"u1"})
    hasil, used, warnings = detection.run_detection(asset("r1.jpg"), USER)
    assert strip_model(hasil) == run_original("uji4_640.onnx", "r1.jpg")
    assert [m["id"] for m in used] == ["sys"]
    assert warnings and "rusak" in warnings[0]


def test_model_bawaan_rusak_menghentikan_deteksi(setup_models):
    setup_models([("sys", "bawaan", True, "uji4_640.onnx")], broken={"sys"})
    with pytest.raises(HTTPException) as exc:
        detection.run_detection(asset("r1.jpg"), USER)
    assert exc.value.status_code == 503


def test_tanpa_model_bawaan_ditolak(monkeypatch):
    monkeypatch.setattr(detection, "_get_model_rows", lambda user_id: [])
    with pytest.raises(HTTPException) as exc:
        detection.run_detection(asset("r1.jpg"), USER)
    assert exc.value.status_code == 503


def test_maksimal_tiga_model_user(monkeypatch):
    rows = [row("s", "s", True, "a")] + [row(f"u{i}", f"u{i}", False, "a") for i in range(5)]
    monkeypatch.setattr(detection, "execute_query", lambda *a, **k: rows)
    hasil = detection._get_model_rows(USER)
    assert [r["id"] for r in hasil] == ["s", "u0", "u1", "u2"]


def test_cache_model_user_hanya_di_disk(monkeypatch, tmp_path):
    """Model bawaan disimpan di memori (OpenCV); model user hanya info + file di disk, dibatasi LRU."""
    def fake_download(file_path, dest, max_bytes=None):
        shutil.copy(asset("uji4_640.onnx"), dest)
        return dest
    monkeypatch.setattr(detection, "_download_model_from_storage", fake_download)
    monkeypatch.setattr(detection, "MODEL_CACHE_DIR", str(tmp_path))
    monkeypatch.setattr(detection, "USER_MODEL_DISK_CACHE", 3)
    monkeypatch.setattr(detection, "_system_model", None)
    monkeypatch.setattr(detection, "_user_models", detection.OrderedDict())
    sys_row = row("sys", "bawaan", True, "x")
    first = detection.get_model(sys_row)
    assert first.net is not None
    for i in range(5):
        m = detection.get_model(row(f"u{i}", f"u{i}", False, "x"))
        assert m.net is None and m.input_size == (640, 640) and len(m.classes) == 4
    assert list(detection._user_models) == ["u2", "u3", "u4"]
    assert detection.get_model(sys_row) is first  # tidak dimuat ulang
    assert not os.path.exists(os.path.join(tmp_path, "u0.onnx"))
    changed = dict(sys_row, updated_at=datetime(2026, 11, 21, tzinfo=timezone.utc))
    assert detection.get_model(changed) is not first  # dimuat ulang bila updated_at berubah


# ---------------- Validasi model ----------------

def test_validasi_model_benar():
    info = models_router.validate_onnx_file(asset("uji4_640.onnx"))
    assert info["class_names"] == ["saklar ganda", "saklar tunggal", "stop kontak", "titik lampu"]
    assert info["input_size"] == 640
    info = models_router.validate_onnx_file(asset("coco_s_1024.onnx"))
    assert len(info["class_names"]) == 80 and info["input_size"] == 1024


@pytest.mark.parametrize("file_name,pesan", [
    ("rusak_bukan_onnx.onnx", "bukan model ONNX"),
    ("tanpa_metadata.onnx", "Metadata nama kelas"),
    ("output_salah.onnx", "Bentuk output"),
])
def test_validasi_menolak_file_salah(file_name, pesan):
    with pytest.raises(models_router.ModelValidationError) as exc:
        models_router.validate_onnx_file(asset(file_name))
    assert pesan in str(exc.value)


def test_validasi_menolak_file_terlalu_besar():
    with pytest.raises(models_router.ModelValidationError) as exc:
        models_router.validate_onnx_file(asset("uji4_640.onnx"), max_bytes=1024)
    assert "melebihi" in str(exc.value)


class FakeDB:
    def __init__(self, model_row):
        self.model_row = model_row
        self.calls = []

    def __call__(self, query, params=(), fetch="all"):
        self.calls.append((" ".join(query.split()), params))
        if query.strip().startswith("SELECT"):
            return self.model_row
        return None


def _patch_endpoint(monkeypatch, db, file_name):
    def fake_download(file_path, dest, max_bytes=None):
        shutil.copy(asset(file_name), dest)
        return dest
    monkeypatch.setattr(models_router, "execute_query", db)
    monkeypatch.setattr(models_router, "_download_model_from_storage", fake_download)


def test_endpoint_validasi_sukses_mengisi_status_dan_pemetaan(monkeypatch):
    model_id = "33333333-3333-4333-8333-333333333333"
    db = FakeDB({"id": model_id, "name": "m", "file_path": f"users/{USER}/m.onnx"})
    _patch_endpoint(monkeypatch, db, "uji4_640.onnx")
    res = models_router.validate_model(model_id, payload={"sub": USER})
    assert res.status == "ready" and res.input_size == 640
    assert db.calls[0][1] == (model_id, USER)  # hanya model milik user yang login
    updates = [c for c in db.calls if c[0].startswith("UPDATE")]
    assert "status = 'ready'" in updates[0][0]
    inserts = [c for c in db.calls if c[0].startswith("INSERT INTO model_class_map")]
    assert len(inserts) == 4


def test_endpoint_validasi_gagal_menonaktifkan_model(monkeypatch):
    model_id = "33333333-3333-4333-8333-333333333333"
    db = FakeDB({"id": model_id, "name": "m", "file_path": f"users/{USER}/m.onnx"})
    _patch_endpoint(monkeypatch, db, "tanpa_metadata.onnx")
    res = models_router.validate_model(model_id, payload={"sub": USER})
    assert res.status == "failed" and "Metadata" in res.status_message
    assert any("is_enabled = false" in c[0] for c in db.calls)


def test_endpoint_validasi_folder_orang_lain_ditolak(monkeypatch):
    model_id = "33333333-3333-4333-8333-333333333333"
    db = FakeDB({"id": model_id, "name": "m", "file_path": "users/orang-lain/m.onnx"})
    _patch_endpoint(monkeypatch, db, "uji4_640.onnx")
    res = models_router.validate_model(model_id, payload={"sub": USER})
    assert res.status == "failed"


def test_endpoint_validasi_model_orang_lain_404(monkeypatch):
    db = FakeDB(None)
    _patch_endpoint(monkeypatch, db, "uji4_640.onnx")
    with pytest.raises(HTTPException) as exc:
        models_router.validate_model("33333333-3333-4333-8333-333333333333", payload={"sub": USER})
    assert exc.value.status_code == 404


def test_endpoint_validasi_model_lama_milik_sendiri_boleh(monkeypatch):
    model_id = "33333333-3333-4333-8333-333333333333"
    db = FakeDB({"id": model_id, "name": "lama", "file_path": "models/123-abc.onnx", "uploaded_by": USER})
    _patch_endpoint(monkeypatch, db, "uji4_640.onnx")
    assert models_router.validate_model(model_id, payload={"sub": USER}).status == "ready"


def test_endpoint_validasi_model_lama_diunggah_orang_lain_ditolak(monkeypatch):
    model_id = "33333333-3333-4333-8333-333333333333"
    db = FakeDB({"id": model_id, "name": "lama", "file_path": "models/123-abc.onnx", "uploaded_by": "orang-lain"})
    _patch_endpoint(monkeypatch, db, "uji4_640.onnx")
    assert models_router.validate_model(model_id, payload={"sub": USER}).status == "failed"
