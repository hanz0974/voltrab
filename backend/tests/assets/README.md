# File uji deteksi multi-model

File di folder ini tidak disimpan di repo karena besar. Untuk menjalankan `tests/test_multimodel.py`:

- `r1.jpg`, `r2.jpg`: gambar denah dari 2 laporan koreksi (detection_feedback_reports).
- `bus.jpg`, `zidane.jpg`: gambar contoh bawaan Ultralytics (`ultralytics/assets`).
- `uji4_640.onnx`, `uji4_1024.onnx`: model uji 4 kelas (YOLOv8n, dilatih 1 gambar), export opset 12.
- `coco_n_640.onnx`: `YOLO('yolov8n.pt').export(format='onnx', imgsz=640, opset=12)`.
- `coco_s_1024.onnx`: `YOLO('yolov8s.pt').export(format='onnx', imgsz=1024, opset=12)`.
- `rusak_bukan_onnx.onnx`, `tanpa_metadata.onnx`, `output_salah.onnx`: file rusak untuk uji validasi.

Tanpa file ini, tes otomatis dilewati.
