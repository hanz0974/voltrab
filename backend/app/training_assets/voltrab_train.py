#!/usr/bin/env python3
"""
VoltRAB - training model pribadi di Google Colab.

Dipanggil dari sel Colab yang disalin dari menu Dataset:
    python voltrab_train.py --api https://<server> --token <kode-akses> --name "Nama model"

Langkah:
1. Ambil daftar gambar + label YOLO dari server memakai kode akses sekali pakai.
2. Susun dataset YOLO (train/val/test) dan unduh bobot model bawaan (.pt).
3. Latih lanjut model bawaan, evaluasi pada data validasi dan uji.
4. Pastikan model tidak "kosong" (benar-benar mendeteksi objek), lalu ekspor ke ONNX.
5. Unggah ONNX ke penyimpanan dan daftarkan sebagai model milik user.
"""
import argparse
import json
import os
import shutil
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import requests

TIMEOUT = 120


def log(message: str) -> None:
    print(f"[VoltRAB] {message}", flush=True)


def fail(message: str) -> None:
    print(f"\n[VoltRAB] GAGAL: {message}", flush=True)
    sys.exit(1)


class Api:
    def __init__(self, base: str, token: str):
        self.base = base.rstrip("/")
        self.headers = {"X-Training-Token": token.strip()}

    def call(self, method: str, path: str, **kwargs):
        try:
            res = requests.request(method, f"{self.base}{path}", headers=self.headers, timeout=TIMEOUT, **kwargs)
        except requests.RequestException as exc:
            fail(f"Server tidak bisa dihubungi ({exc}).")
        if res.status_code >= 400:
            try:
                detail = res.json().get("detail")
            except ValueError:
                detail = res.text[:300]
            fail(f"{detail} (HTTP {res.status_code})")
        return res.json()


def download(url: str, dest: Path, attempts: int = 4) -> None:
    for attempt in range(1, attempts + 1):
        try:
            with requests.get(url, stream=True, timeout=TIMEOUT) as res:
                res.raise_for_status()
                tmp = dest.with_suffix(dest.suffix + ".part")
                with open(tmp, "wb") as handle:
                    for chunk in res.iter_content(1024 * 1024):
                        handle.write(chunk)
                tmp.replace(dest)
                return
        except requests.RequestException as exc:
            if attempt == attempts:
                raise RuntimeError(f"Gagal mengunduh {dest.name}: {exc}") from exc
            time.sleep(2 * attempt)


def build_dataset(job: dict, root: Path) -> Path:
    from PIL import Image

    if root.exists():
        shutil.rmtree(root)
    for part in ("train", "val", "test"):
        (root / part / "images").mkdir(parents=True)
        (root / part / "labels").mkdir(parents=True)

    def fetch(item: dict):
        stem = item["id"]
        image_path = root / item["split"] / "images" / f"{stem}{item['ext']}"
        download(item["url"], image_path)
        try:
            with Image.open(image_path) as img:
                img.verify()
        except Exception:
            image_path.unlink(missing_ok=True)
            return None
        label_path = root / item["split"] / "labels" / f"{stem}.txt"
        label_path.write_text("\n".join(item["labels"]) + ("\n" if item["labels"] else ""), encoding="utf-8")
        return item["split"], len(item["labels"])

    log(f"Mengunduh {len(job['items'])} gambar dataset...")
    with ThreadPoolExecutor(max_workers=16) as pool:
        results = list(pool.map(fetch, job["items"]))
    broken = sum(1 for result in results if result is None)
    if broken:
        log(f"Peringatan: {broken} gambar rusak dilewati.")

    counts = {part: sum(1 for r in results if r and r[0] == part) for part in ("train", "val", "test")}
    boxes = sum(r[1] for r in results if r)
    log(f"Dataset siap: latih {counts['train']}, validasi {counts['val']}, uji {counts['test']} gambar, {boxes} kotak.")
    if counts["train"] == 0 or counts["val"] == 0:
        fail("Data latih atau validasi kosong.")

    names = {index: name for index, name in enumerate(job["class_names"])}
    lines = [f"path: {root}", "train: train/images", "val: val/images"]
    if counts["test"]:
        lines.append("test: test/images")
    lines.append(f"nc: {len(names)}")
    lines.append("names:")
    lines.extend(f"  {index}: {json.dumps(name)}" for index, name in names.items())
    data_yaml = root / "data.yaml"
    data_yaml.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return data_yaml


# Augmentasi offline ala Roboflow (dipakai saat melatih model bawaan v5_c): setiap gambar latih
# mendapat salinan acak berupa flip horizontal/vertikal, rotasi 90 derajat, grayscale 15%,
# kecerahan +-15%, blur <= 1 px, dan noise <= 0,97% piksel. Kotak label ikut ditransformasi.
# Hanya data latih; data validasi dan uji tetap asli agar evaluasi jujur.
def _transform_box(cx: float, cy: float, w: float, h: float, hflip: bool, vflip: bool, rotation: int):
    if hflip:
        cx = 1 - cx
    if vflip:
        cy = 1 - cy
    if rotation == 90:  # searah jarum jam
        cx, cy, w, h = 1 - cy, cx, h, w
    elif rotation == 180:
        cx, cy = 1 - cx, 1 - cy
    elif rotation == 270:  # berlawanan jarum jam
        cx, cy, w, h = cy, 1 - cx, h, w
    return cx, cy, w, h


def augment_train_split(root: Path, copies: int, seed: int = 0) -> int:
    """Tambahkan `copies` salinan teraugmentasi untuk setiap gambar latih. Mengembalikan jumlah salinan."""
    import random

    import numpy as np
    from PIL import Image, ImageEnhance, ImageFilter, ImageOps

    if copies <= 0:
        return 0
    rng = random.Random(seed)
    image_dir, label_dir = root / "train" / "images", root / "train" / "labels"
    originals = sorted(p for p in image_dir.iterdir() if p.is_file())
    made = 0
    for image_path in originals:
        label_path = label_dir / f"{image_path.stem}.txt"
        lines = [line.split() for line in label_path.read_text(encoding="utf-8").splitlines() if line.strip()] if label_path.exists() else []
        with Image.open(image_path) as source:
            base = source.convert("RGB")
        for index in range(1, copies + 1):
            hflip, vflip = rng.random() < 0.5, rng.random() < 0.5
            rotation = rng.choice([0, 90, 180, 270])
            img = base
            if hflip:
                img = ImageOps.mirror(img)
            if vflip:
                img = ImageOps.flip(img)
            if rotation == 90:
                img = img.transpose(Image.Transpose.ROTATE_270)
            elif rotation == 180:
                img = img.transpose(Image.Transpose.ROTATE_180)
            elif rotation == 270:
                img = img.transpose(Image.Transpose.ROTATE_90)
            if rng.random() < 0.15:
                img = ImageOps.grayscale(img).convert("RGB")
            img = ImageEnhance.Brightness(img).enhance(1 + rng.uniform(-0.15, 0.15))
            blur = rng.uniform(0, 1.0)
            if blur > 0.05:
                img = img.filter(ImageFilter.GaussianBlur(blur))
            noise_fraction = rng.uniform(0, 0.0097)
            if noise_fraction > 0:
                pixels = np.array(img)
                height, width = pixels.shape[:2]
                count = int(height * width * noise_fraction)
                if count:
                    ys = np.array([rng.randrange(height) for _ in range(count)])
                    xs = np.array([rng.randrange(width) for _ in range(count)])
                    pixels[ys, xs] = np.array([255 if rng.random() < 0.5 else 0 for _ in range(count)], dtype=np.uint8)[:, None]
                    img = Image.fromarray(pixels)

            out_stem = f"{image_path.stem}_aug{index}"
            img.save(image_dir / f"{out_stem}.jpg", quality=95)
            new_lines = []
            for parts in lines:
                cls, values = parts[0], [float(v) for v in parts[1:5]]
                cx, cy, w, h = _transform_box(*values, hflip, vflip, rotation)
                new_lines.append(f"{cls} {cx:.6f} {cy:.6f} {w:.6f} {h:.6f}")
            (label_dir / f"{out_stem}.txt").write_text("\n".join(new_lines) + ("\n" if new_lines else ""), encoding="utf-8")
            made += 1
    return made


def box_metrics(result, prefix: str = "") -> dict:
    box = result.box
    return {
        f"{prefix}precision": float(box.mp),
        f"{prefix}recall": float(box.mr),
        f"{prefix}map50": float(box.map50),
        f"{prefix}map50_95": float(box.map),
    }


def check_onnx(path: Path, imgsz: int, class_names: list) -> None:
    """Pemeriksaan yang sama dengan server: bentuk input/output, metadata kelas, percobaan deteksi."""
    import ast

    import numpy as np
    import onnxruntime as ort

    session = ort.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    inputs = session.get_inputs()
    shape = list(inputs[0].shape)
    if shape != [1, 3, imgsz, imgsz]:
        fail(f"Bentuk input ONNX {shape}, seharusnya [1, 3, {imgsz}, {imgsz}].")
    out = session.run(None, {inputs[0].name: np.zeros((1, 3, imgsz, imgsz), dtype=np.float32)})[0]
    if out.ndim != 3 or out.shape[1] != 4 + len(class_names):
        fail(f"Bentuk output ONNX {list(out.shape)} tidak sesuai {len(class_names)} kelas.")
    raw = session.get_modelmeta().custom_metadata_map.get("names", "{}")
    names = ast.literal_eval(raw)
    names = [names[key] for key in sorted(names)] if isinstance(names, dict) else list(names)
    if names != list(class_names):
        fail(f"Nama kelas di ONNX {names} tidak sama dengan dataset {class_names}.")


def main() -> None:
    parser = argparse.ArgumentParser(description="Training model VoltRAB di Google Colab")
    parser.add_argument("--api", required=True, help="Alamat API VoltRAB")
    parser.add_argument("--token", required=True, help="Kode akses dari menu Dataset")
    parser.add_argument("--name", default="", help="Nama model hasil training")
    parser.add_argument("--epochs", type=int, default=100)
    parser.add_argument("--patience", type=int, default=20)
    parser.add_argument("--batch", type=int, default=8)
    parser.add_argument("--workdir", default="/content/voltrab_training")
    parser.add_argument("--allow-cpu", action="store_true", help="Izinkan training tanpa GPU (sangat lambat)")
    parser.add_argument("--aug-copies", type=int, default=2,
                        help="Salinan augmentasi offline per gambar latih (2 = total 3x seperti Roboflow; 0 = mati)")
    args = parser.parse_args()

    import torch
    from ultralytics import YOLO

    if not torch.cuda.is_available() and not args.allow_cpu:
        fail("GPU tidak aktif. Di Colab pilih Runtime > Change runtime type > T4 GPU, lalu jalankan ulang sel.")
    log(f"GPU: {torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'tidak ada (CPU)'}")

    api = Api(args.api, args.token)
    log("Mengambil data training dari server...")
    job = api.call("GET", "/training/job")
    class_names = job["class_names"]
    imgsz = int(job["imgsz"])
    log(f"Versi dataset: {job['version']['name']} | kelas: {', '.join(class_names)} | ukuran input {imgsz}")

    workdir = Path(args.workdir)
    workdir.mkdir(parents=True, exist_ok=True)
    data_yaml = build_dataset(job, workdir / "dataset")
    if args.aug_copies > 0:
        log(f"Augmentasi offline: {args.aug_copies} salinan per gambar latih (flip, rotasi 90, grayscale, kecerahan, blur, noise)...")
        made = augment_train_split(workdir / "dataset", args.aug_copies)
        log(f"Data latih menjadi {job['counts']['train'] + made} gambar (asli {job['counts']['train']} + augmentasi {made}).")

    base_pt = workdir / "base.pt"
    log(f"Mengunduh bobot model dasar {job['base_model']['name']}...")
    download(job["base_model"]["weights_url"], base_pt)
    base_model = YOLO(str(base_pt))
    base_names = [base_model.names[key] for key in sorted(base_model.names)]
    if base_names != class_names:
        fail(f"Kelas model dasar {base_names} tidak sama dengan dataset {class_names}.")

    log("Mengukur model dasar pada data validasi (sebagai pembanding)...")
    base_val = box_metrics(base_model.val(data=str(data_yaml), split="val", imgsz=imgsz, batch=args.batch, plots=False, verbose=False), "base_")

    log(f"Mulai training: maks. {args.epochs} epoch, berhenti bila {args.patience} epoch tidak membaik...")
    model = YOLO(str(base_pt))
    model.train(
        data=str(data_yaml),
        epochs=args.epochs,
        patience=args.patience,
        imgsz=imgsz,
        batch=args.batch,
        seed=0,
        deterministic=True,
        project=str(workdir / "runs"),
        name="train",
        exist_ok=True,
        workers=2,
    )
    best_pt = Path(model.trainer.best)
    if not best_pt.exists():
        fail("File best.pt tidak ditemukan setelah training.")
    epochs_run = None
    results_csv = best_pt.parent.parent / "results.csv"
    if results_csv.exists():
        import csv

        with open(results_csv, newline="", encoding="utf-8") as handle:
            rows = list(csv.DictReader(handle))
        epochs_run = len(rows)

    best = YOLO(str(best_pt))
    metrics = box_metrics(best.val(data=str(data_yaml), split="val", imgsz=imgsz, batch=args.batch, plots=False, verbose=False))
    if job["counts"].get("test"):
        metrics.update(box_metrics(best.val(data=str(data_yaml), split="test", imgsz=imgsz, batch=args.batch, plots=False, verbose=False), "test_"))
    metrics.update(base_val)
    metrics.update({
        "epochs": float(epochs_run or 0),
        "train_images": float(job["counts"]["train"]),
        "val_images": float(job["counts"]["val"]),
        "test_images": float(job["counts"].get("test", 0)),
    })

    log("Hasil pada data validasi:")
    log(f"  model dasar : mAP50 {metrics['base_map50']:.3f} | mAP50-95 {metrics['base_map50_95']:.3f}")
    log(f"  model baru  : mAP50 {metrics['map50']:.3f} | mAP50-95 {metrics['map50_95']:.3f} | precision {metrics['precision']:.3f} | recall {metrics['recall']:.3f}")
    if "test_map50" in metrics:
        log(f"  data uji    : mAP50 {metrics['test_map50']:.3f} | mAP50-95 {metrics['test_map50_95']:.3f}")

    # Penjaga: model yang tidak mendeteksi apa pun tidak boleh diunggah
    detected = 0
    for result in best.predict(source=str(workdir / "dataset" / "val" / "images"), imgsz=imgsz, conf=0.25, verbose=False, stream=True):
        detected += len(result.boxes)
    log(f"Pemeriksaan deteksi pada data validasi: {detected} objek terdeteksi (conf 0,25).")
    if detected == 0 or metrics["map50"] < 0.05:
        fail("Model hasil training tidak mendeteksi objek. Periksa kelengkapan kotak di dataset lalu coba lagi.")
    if metrics["map50_95"] < metrics["base_map50_95"]:
        log("Catatan: mAP50-95 model baru lebih rendah dari model dasar pada data validasi. Model tetap diunggah dalam keadaan nonaktif; bandingkan dulu sebelum mengaktifkan.")

    log("Ekspor ke ONNX...")
    onnx_path = Path(best.export(format="onnx", imgsz=imgsz, opset=12, simplify=True, dynamic=False))
    check_onnx(onnx_path, imgsz, class_names)
    log(f"ONNX valid: {onnx_path.name} ({onnx_path.stat().st_size / 1e6:.1f} MB)")

    upload = api.call("POST", "/training/upload-url")
    log("Mengunggah model ke VoltRAB...")
    with open(onnx_path, "rb") as handle:
        res = requests.put(upload["upload_url"], data=handle, headers={"Content-Type": "application/octet-stream", "x-upsert": "false"}, timeout=600)
    if res.status_code >= 400:
        fail(f"Unggah model gagal (HTTP {res.status_code}): {res.text[:300]}")

    name = args.name.strip() or f"{job['version']['name']} - training {time.strftime('%d-%m-%Y %H:%M')}"
    done = api.call("POST", "/training/complete", json={"name": name[:80], "metrics": metrics})
    shutil.copy(best_pt, workdir / "best.pt")
    log("SELESAI.")
    log(f"Model \"{done['name']}\" sudah masuk ke tab Model Deteksi (nonaktif). Aktifkan bila hasilnya sudah sesuai.")
    log(f"Salinan best.pt dan ONNX ada di {workdir} bila ingin diunduh.")


if __name__ == "__main__":
    main()
