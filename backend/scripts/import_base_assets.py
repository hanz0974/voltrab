#!/usr/bin/env python3
"""
Impor data dasar training VoltRAB ke Supabase (dijalankan SEKALI oleh pengembang saat menyiapkan server).

- Bobot model bawaan (.pt) -> bucket yolo-models/system/, lalu dicatat di yolo_models.training_weights_path
- Dataset dasar (format YOLOv8 hasil export Roboflow) -> bucket training-images/base/<nama>/
  dan tabel dataset_items (scope 'base') dengan pembagian train/valid/test bawaan dataset.

Hanya memakai pustaka standar Python. Kunci service role dibaca dari backend/.env
(SUPABASE_URL dan SUPABASE_SERVICE_ROLE_KEY) dan tidak pernah dicetak.

Contoh (dari folder backend):
    python3 scripts/import_base_assets.py \
        --dataset "/mnt/c/Users/farha/OneDrive/Documents/Administrasi Skripsi/Dataset_VoltRAB_v19_SaklarTambahan_yolov8" \
        --weights "/mnt/c/Users/farha/Downloads/voltrab_4kelas_v5_c.pt" \
        --name v19
Tambahkan --dry-run untuk memeriksa tanpa mengunggah apa pun.
"""
import argparse
import json
import os
import struct
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

CLASS_NAMES = ["saklar ganda", "saklar tunggal", "stop kontak", "titik lampu"]
SPLITS = {"train": "train", "valid": "valid", "test": "test"}
IMAGE_TYPES = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp"}


def load_env(path: Path) -> list[str]:
    """Muat variabel dari file .env (tanpa menimpa yang sudah ada). Mengembalikan nama variabelnya saja."""
    if not path.exists():
        return []
    names = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line.startswith("export "):
            line = line[len("export "):].strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        names.append(key)
        os.environ.setdefault(key, value.strip().strip('"').strip("'"))
    return names


def image_size(path: Path) -> tuple[int, int]:
    """Lebar dan tinggi JPEG/PNG/WebP tanpa pustaka tambahan."""
    data = path.read_bytes()
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return struct.unpack(">II", data[16:24])
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        chunk = data[12:16]
        if chunk == b"VP8X":
            return 1 + int.from_bytes(data[24:27], "little"), 1 + int.from_bytes(data[27:30], "little")
        if chunk == b"VP8 ":
            w, h = struct.unpack("<HH", data[26:30])
            return w & 0x3FFF, h & 0x3FFF
        if chunk == b"VP8L":
            bits = int.from_bytes(data[21:25], "little")
            return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
    if data[:2] == b"\xff\xd8":
        i = 2
        while i < len(data):
            if data[i] != 0xFF:
                i += 1
                continue
            marker = data[i + 1]
            if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                i += 2
                continue
            length = struct.unpack(">H", data[i + 2:i + 4])[0]
            if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                h, w = struct.unpack(">HH", data[i + 5:i + 9])
                return w, h
            i += 2 + length
    raise ValueError(f"Ukuran gambar tidak terbaca: {path.name}")


def to_box(line: str) -> dict | None:
    """Satu baris label YOLO (kotak atau poligon) menjadi kotak ternormalisasi yang aman."""
    parts = line.split()
    if len(parts) < 5:
        return None
    cls = int(float(parts[0]))
    if not 0 <= cls < len(CLASS_NAMES):
        raise ValueError(f"Kelas {cls} di luar 4 kelas")
    values = [float(v) for v in parts[1:]]
    if len(values) == 4:
        cx, cy, w, h = values
        x1, y1, x2, y2 = cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2
    else:
        xs, ys = values[0::2], values[1::2]
        x1, x2, y1, y2 = min(xs), max(xs), min(ys), max(ys)
    x1, y1 = max(0.0, x1), max(0.0, y1)
    x2, y2 = min(1.0, x2), min(1.0, y2)
    if x2 - x1 <= 0 or y2 - y1 <= 0:
        return None
    r = lambda v: round(v, 6)
    return {"label": CLASS_NAMES[cls], "cx": r((x1 + x2) / 2), "cy": r((y1 + y2) / 2), "w": r(x2 - x1), "h": r(y2 - y1)}


class Supabase:
    def __init__(self, url: str, key: str):
        self.url = url.rstrip("/")
        self.key = key

    def request(self, method: str, path: str, body: bytes | None = None, headers: dict | None = None):
        req = urllib.request.Request(f"{self.url}{path}", data=body, method=method)
        req.add_header("Authorization", f"Bearer {self.key}")
        req.add_header("apikey", self.key)
        for name, value in (headers or {}).items():
            req.add_header(name, value)
        try:
            with urllib.request.urlopen(req, timeout=300) as res:
                raw = res.read()
                return json.loads(raw) if raw else None
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:300]
            raise RuntimeError(f"{method} {path.split('?')[0]} gagal (HTTP {exc.code}): {detail}") from None

    def upload(self, bucket: str, path: str, file: Path, content_type: str) -> None:
        quoted = urllib.parse.quote(path)
        self.request("POST", f"/storage/v1/object/{bucket}/{quoted}", file.read_bytes(), {"Content-Type": content_type, "x-upsert": "true"})

    def rest(self, method: str, table_query: str, payload=None, prefer: str = "return=minimal"):
        body = json.dumps(payload).encode("utf-8") if payload is not None else None
        return self.request(method, f"/rest/v1/{table_query}", body, {"Content-Type": "application/json", "Prefer": prefer})


def collect(dataset: Path, name: str) -> list[dict]:
    items = []
    for folder, split in SPLITS.items():
        image_dir = dataset / folder / "images"
        label_dir = dataset / folder / "labels"
        if not image_dir.is_dir():
            continue
        for image in sorted(image_dir.iterdir()):
            content_type = IMAGE_TYPES.get(image.suffix.lower())
            if not content_type:
                continue
            label_file = label_dir / f"{image.stem}.txt"
            lines = label_file.read_text(encoding="utf-8").splitlines() if label_file.exists() else []
            boxes = [box for box in (to_box(line) for line in lines if line.strip()) if box]
            width, height = image_size(image)
            items.append({
                "file": image,
                "content_type": content_type,
                "row": {
                    "scope": "base",
                    "user_id": None,
                    "base_split": split,
                    "image_path": f"base/{name}/{split}/{image.name}",
                    "width": width,
                    "height": height,
                    "boxes": boxes,
                    "share_for_base": False,
                    "project_name": f"Dataset dasar {name}",
                },
            })
    return items


def main() -> None:
    parser = argparse.ArgumentParser(description="Impor data dasar training VoltRAB ke Supabase")
    parser.add_argument("--dataset", required=True, help="Folder dataset YOLOv8 (berisi train/valid/test)")
    parser.add_argument("--weights", required=True, help="File .pt model bawaan")
    parser.add_argument("--name", default="v19", help="Nama dataset dasar (dipakai di path storage)")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    # .env backend dulu, lalu .env di root project (lokasi .env di laptop pengembang)
    backend_dir = Path(__file__).resolve().parent.parent
    env_names = []
    for env_file in (backend_dir / ".env", backend_dir.parent / ".env"):
        env_names += load_env(env_file)
    url = os.environ.get("SUPABASE_URL") or os.environ.get("VITE_SUPABASE_URL", "")
    key = (os.environ.get("SUPABASE_SERVICE_ROLE_KEY") or os.environ.get("SUPABASE_SECRET_KEY")
           or os.environ.get("SERVICE_ROLE_KEY", ""))
    dataset, weights = Path(args.dataset), Path(args.weights)
    if not dataset.is_dir():
        sys.exit(f"Folder dataset tidak ada: {dataset}")
    if not weights.is_file():
        sys.exit(f"File bobot tidak ada: {weights}")

    items = collect(dataset, args.name)
    counts = {split: sum(1 for i in items if i["row"]["base_split"] == split) for split in SPLITS.values()}
    per_class = {name: 0 for name in CLASS_NAMES}
    for item in items:
        for box in item["row"]["boxes"]:
            per_class[box["label"]] += 1
    print(f"Dataset {args.name}: {len(items)} gambar {counts}, kotak per kelas {per_class}")
    print(f"Bobot: {weights.name} ({weights.stat().st_size / 1e6:.1f} MB)")
    if args.dry_run:
        print("Dry run: tidak ada yang diunggah.")
        return
    if not url or not key:
        # Hanya nama variabel yang ditampilkan, nilainya tidak pernah dicetak
        found = sorted({name for name in env_names if "SUPABASE" in name or "SERVICE" in name})
        sys.exit(
            "Alamat atau kunci service role Supabase tidak ditemukan.\n"
            f"  alamat: {'ada' if url else 'TIDAK ADA'} | kunci service role: {'ada' if key else 'TIDAK ADA'}\n"
            f"  nama variabel Supabase di .env: {', '.join(found) or '(tidak ada)'}\n"
            "  Kunci yang dicari: SUPABASE_SERVICE_ROLE_KEY, SUPABASE_SECRET_KEY, atau SERVICE_ROLE_KEY."
        )

    sb = Supabase(url, key)
    weights_path = f"system/{weights.name}"
    print("Mengunggah bobot model bawaan...")
    sb.upload("yolo-models", weights_path, weights, "application/octet-stream")

    print(f"Mengunggah {len(items)} gambar...")
    for index, item in enumerate(items, 1):
        sb.upload("training-images", item["row"]["image_path"], item["file"], item["content_type"])
        if index % 20 == 0 or index == len(items):
            print(f"  {index}/{len(items)}")

    print("Menyimpan data dataset dasar...")
    prefix = urllib.parse.quote(f"base/{args.name}/*")
    sb.rest("DELETE", f"dataset_items?scope=eq.base&image_path=like.{prefix}")
    rows = [item["row"] for item in items]
    for start in range(0, len(rows), 100):
        sb.rest("POST", "dataset_items", rows[start:start + 100])

    sb.rest("PATCH", "yolo_models?is_system=eq.true", {"training_weights_path": weights_path})
    print("SELESAI: data dasar dan bobot model bawaan siap dipakai training.")


if __name__ == "__main__":
    main()
