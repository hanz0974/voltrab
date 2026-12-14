import { useState, useRef, useEffect } from "react";
import {
  Upload,
  ScanLine,
  CheckCircle2,
  X,
  RefreshCw,
  AlertCircle,
  PencilIcon,
  ChevronDown,
  Search,
  Database,
  Undo2,
} from "lucide-react";
import type { DetectionResult, PartItem, ComponentSpec, PartCategory } from "../types";
import { formatRupiah, uid } from "../data";
import { apiDetectImage } from "../lib/api";
import { Modal } from "./Modal";
import { ZoomPanView, type ZoomPanHandle } from "./ZoomPanView";
import { DatasetAnnotator } from "./DatasetAnnotator";
import { createDatasetItem, detectionsToBoxes, type DatasetBox } from "../lib/dataset";
import { dataUrlToBlob } from "../lib/projectImages";
import { supabase } from "../lib/supabase"; // SESUAIKAN PATH INI

interface DetectionModalProps {
  open: boolean;
  onClose: () => void;
  onConfirm: (parts: PartItem[]) => void;
  onComplete: (image: string, detections: DetectionResult[]) => void;
  projectName: string;
  floorName: string;
  roomName: string;
  catalogComponents: ComponentSpec[];
  catalogLoading: boolean;
}

const MODEL_CLASS_TO_CATEGORY: Record<string, PartCategory> = {
  "titik lampu": "Penerangan",
  "saklar tunggal": "Saklar & Stop Kontak",
  "saklar ganda": "Saklar & Stop Kontak",
  "stop kontak": "Saklar & Stop Kontak",
};

const inferDetectedCategory = (label: string): PartCategory => {
  const normalized = label.trim().toLowerCase();
  const exactCategory = MODEL_CLASS_TO_CATEGORY[normalized];
  if (exactCategory) return exactCategory;
  if (/mcb|mccb|rccb|breaker|pengaman/.test(normalized)) return "Pengaman";
  if (/lamp|light|reflector|louvre|fitting/.test(normalized)) return "Penerangan";
  if (/switch|saklar|stop kontak|socket/.test(normalized)) return "Saklar & Stop Kontak";
  if (/cable|kabel|wire/.test(normalized)) return "Kabel";
  if (/panel|mdp|sdp/.test(normalized)) return "Panel & MDP";
  return "Lainnya";
};

// Kata kunci untuk memilih komponen katalog bawaan berdasarkan kelas model.
// `required`: semua kata harus ada pada nama komponen; `prefer`: menambah skor;
// `avoid`: mengurangi skor (varian khusus yang jarang dipakai sebagai pilihan umum).
const DEFAULT_COMPONENT_RULES: Record<string, { required: string[]; prefer: string[]; avoid: string[] }> = {
  "saklar tunggal": { required: ["saklar", "tunggal"], prefer: ["pemasang", "unit"], avoid: [] },
  "saklar ganda": { required: ["saklar", "ganda"], prefer: ["pemasang", "unit"], avoid: [] },
  "stop kontak": {
    required: ["stop kontak"],
    prefer: ["titik", "instalasi", "pemasang"],
    avoid: ["lsoh", "ac", "dryer", "("],
  },
  "titik lampu": {
    required: ["lampu"],
    prefer: ["titik", "instalasi", "pemasang"],
    avoid: ["lsoh", "sorot", "taman", "kawasan", "pju", "eksit", "high bay", "indicator", "battery"],
  },
};

const LAST_COMPONENT_STORAGE_PREFIX = "voltrab:komponen-terakhir:";

const readLastComponentId = (label: string): string | null => {
  try {
    return window.localStorage.getItem(LAST_COMPONENT_STORAGE_PREFIX + label.trim().toLowerCase());
  } catch {
    return null;
  }
};

const rememberLastComponentId = (label: string, componentId: string) => {
  try {
    window.localStorage.setItem(LAST_COMPONENT_STORAGE_PREFIX + label.trim().toLowerCase(), componentId);
  } catch {
    // Penyimpanan peramban tidak tersedia; pilihan bawaan tetap memakai aturan kata kunci.
  }
};

// Komponen bawaan untuk satu hasil deteksi: pilihan terakhir pengguna untuk kelas yang sama
// (bila masih ada di katalog), atau komponen katalog yang paling cocok dengan nama kelas.
const pickDefaultComponent = (
  label: string,
  category: PartCategory,
  catalog: ComponentSpec[],
): ComponentSpec | undefined => {
  const normalizedLabel = label.trim().toLowerCase();
  const lastId = readLastComponentId(normalizedLabel);
  if (lastId) {
    const remembered = catalog.find((component) => component.id === lastId);
    if (remembered) return remembered;
  }

  const rule = DEFAULT_COMPONENT_RULES[normalizedLabel];
  if (!rule) return undefined;

  const scored = catalog
    .filter((component) => component.category === category)
    .map((component) => ({ component, name: component.name.toLowerCase() }))
    .filter(({ name }) => rule.required.every((word) => name.includes(word)))
    .map(({ component, name }) => ({
      component,
      score:
        rule.prefer.filter((word) => name.includes(word)).length * 2 -
        rule.avoid.filter((word) => name.includes(word)).length * 3,
      length: name.length,
    }))
    .sort((a, b) => b.score - a.score || a.length - b.length);

  return scored[0]?.component;
};

export function DetectionModal({
  open,
  onClose,
  onConfirm,
  onComplete,
  projectName,
  floorName,
  roomName,
  catalogComponents,
  catalogLoading,
}: DetectionModalProps) {
  const [stage, setStage] = useState<
    "upload" | "processing" | "done" | "error" | "manual"
  >("upload");
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [detections, setDetections] = useState<DetectionResult[]>([]);
  // Model yang dipakai pada deteksi terakhir (model aktif milik user, atau model bawaan)
  const [modelsUsed, setModelsUsed] = useState<string[]>([]);
  const [modelWarnings, setModelWarnings] = useState<string[]>([]);
  const [detectionSearches, setDetectionSearches] = useState<Record<string, string>>({});
  // Hasil deteksi yang komponennya sudah diubah atau dikosongkan pengguna tidak diisi otomatis lagi.
  const userEditedDetectionIds = useRef<Set<string>>(new Set());
  const [activeDetectionSearchId, setActiveDetectionSearchId] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [processingStep, setProcessingStep] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [manualSearch, setManualSearch] = useState("");
  const [manualSelected, setManualSelected] = useState<string[]>([]);
  const [manualQuantities, setManualQuantities] = useState<Record<string, number>>({});
  // Simpan gambar yang sedang dideteksi ke dataset training (juga bila tidak ada yang terdeteksi)
  const [datasetDraft, setDatasetDraft] = useState<{ boxes: DatasetBox[]; skipped: number } | null>(null);
  const [datasetNotice, setDatasetNotice] = useState<string | null>(null);
  // Sorotan hasil deteksi: kartu di daftar <-> kotak di gambar
  const [focusedDetectionId, setFocusedDetectionId] = useState<string | null>(null);
  const detectionBoxRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const zoomRef = useRef<ZoomPanHandle>(null);
  // Riwayat komponen hasil deteksi yang dihapus, untuk dibatalkan dengan Ctrl+Z
  const [removedDetections, setRemovedDetections] = useState<
    { detection: DetectionResult; index: number; search?: string }[]
  >([]);
  const detectionCardRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const fileRef = useRef<HTMLInputElement>(null);
  const dragRef = useRef<HTMLDivElement>(null);

  const manualResults = catalogComponents.filter((component) =>
    component.name.toLowerCase().includes(manualSearch.toLowerCase()) ||
    component.category.toLowerCase().includes(manualSearch.toLowerCase()),
  );

  const selectedDetectionCount = detections.filter((detection) => detection.matchedComponentId).length;
  const allDetectionsSelected = detections.length > 0 && selectedDetectionCount === detections.length;

  const toggleManualSelected = (id: string) => {
    setManualSelected((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const updateManualQuantity = (id: string, qty: number) => {
    setManualQuantities((prev) => ({
      ...prev,
      [id]: Math.max(1, qty),
    }));
  };

  useEffect(() => {
    if (!open) {
      setStage("upload");
      setImagePreview(null);
      setDetections([]);
      setDetectionSearches({});
      setActiveDetectionSearchId(null);
      setProgress(0);
      setErrorMsg("");
      setManualSearch("");
      setManualSelected([]);
      setManualQuantities({});
      setDatasetDraft(null);
      setDatasetNotice(null);
    }
  }, [open]);

  const canSaveToDataset = Boolean(imagePreview && imagePreview !== "sample");

  const imageToBlob = async (src: string): Promise<Blob | null> => {
    if (src.startsWith("data:")) return dataUrlToBlob(src);
    try {
      const res = await fetch(src);
      return res.ok ? await res.blob() : null;
    } catch {
      return null;
    }
  };

  const runDetection = async (file: File, previewImage?: string) => {
    setStage("processing");
    setProgress(0);
    setProcessingStep("Mengunggah gambar ke server...");

    // Simulate progress steps while waiting for API
    const steps = [
      "Mengunggah gambar ke server...",
      "Menjalankan inferensi YOLOv8...",
      "Mendeteksi bounding box simbol...",
      "Mencocokkan dengan katalog komponen...",
    ];
    let stepIdx = 0;
    const progressInterval = setInterval(() => {
      stepIdx = Math.min(stepIdx + 1, steps.length - 1);
      setProcessingStep(steps[stepIdx]);
      setProgress(Math.round((stepIdx / steps.length) * 80));
    }, 800);

    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const token = session?.access_token;

      // 2. CEK APAKAH USER SUDAH LOGIN
      if (!token) {
        clearInterval(progressInterval);
        setStage("error");
        const message = "Sesi login tidak ditemukan. Silakan login ulang.";
        setErrorMsg(message);
        return;
      }
      const result = await apiDetectImage(file, token);
      clearInterval(progressInterval);
      setModelsUsed((result.models_used ?? []).map((model) => model.name));
      setModelWarnings(result.warnings ?? []);
      setProgress(100);
      setProcessingStep("Finalisasi hasil deteksi...");

      const results: DetectionResult[] = result.detections.map((d) => {
        const detectedCategory = inferDetectedCategory(d.label);
        const defaultComponent = pickDefaultComponent(d.label, detectedCategory, catalogComponents);
        return {
          id: uid(),
          label: d.label,
          detectedCategory,
          confidence: d.confidence,
          bbox: d.bbox,
          matchedComponentId: defaultComponent?.id,
          modelName: d.model_name ?? undefined,
        };
      });
      userEditedDetectionIds.current = new Set();
      setDetectionSearches(
        Object.fromEntries(
          results.flatMap((detection) => {
            const component = catalogComponents.find((c) => c.id === detection.matchedComponentId);
            return component ? [[detection.id, component.name]] : [];
          }),
        ),
      );
      setActiveDetectionSearchId(null);

      if (results.length === 0) {
        setDetections([]);
        setErrorMsg("Tidak ada objek terdeteksi. Coba gambar lain, deteksi ulang, atau isi komponen lewat Input Manual.");
        const finalImage = result.image_url || previewImage || imagePreview || "";
        if (finalImage) setImagePreview(finalImage);
        // Gambar tetap disimpan ke ruangan walau tidak ada simbol terdeteksi,
        // supaya bisa dilihat lagi dan disimpan ke dataset.
        if (finalImage && finalImage !== "sample") onComplete(finalImage, []);
        setDatasetNotice(null);
        setStage("done");
        return;
      }

      const finalImage = result.image_url || previewImage || imagePreview || "";
      if (finalImage) {
        setImagePreview(finalImage);
      }
      setDetections(results);
      setFocusedDetectionId(null);
      setDatasetNotice(null);
      setStage("done");
      onComplete(finalImage, results);
    } catch (error) {
      clearInterval(progressInterval);
      setProgress(100);
      setProcessingStep("Finalisasi hasil deteksi...");
      const message =
        error instanceof Error && error.message
          ? `Deteksi otomatis gagal: ${error.message}`
          : "Deteksi otomatis gagal. Silakan masukkan komponen secara manual.";
      setErrorMsg(message);
      setDetections([]);
      setStage("error");
    }
  };

  const ALLOWED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
  const ALLOWED_IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp"];
  const UNSUPPORTED_FILE_MESSAGE =
    "Format berkas tidak didukung. Unggah gambar berformat PNG, JPG, JPEG, atau WEBP.";

  const isSupportedImageFile = (file: File) => {
    const name = file.name.toLowerCase();
    const extensionOk = ALLOWED_IMAGE_EXTENSIONS.some((ext) => name.endsWith(ext));
    const typeOk = !file.type || ALLOWED_IMAGE_TYPES.includes(file.type);
    return extensionOk && typeOk;
  };

  const handleFile = (file: File) => {
    // Tolak berkas non-gambar sebelum dibaca dan dikirim ke server. Ini kesalahan
    // input pengguna, bukan kegagalan model, jadi tidak dicatat sebagai laporan.
    if (!isSupportedImageFile(file)) {
      setDetections([]);
      setErrorMsg(UNSUPPORTED_FILE_MESSAGE);
      setStage("error");
      return;
    }
    const reader = new FileReader();
    reader.onload = (e) => {
      const preview = e.target?.result as string;
      setImagePreview(preview);
      runDetection(file, preview);
    };
    reader.onerror = () => {
      const message = "Gagal membaca file gambar sebelum deteksi.";
      setStage("error");
      setErrorMsg(message);
    };
    reader.readAsDataURL(file);
  };

  const openManualEntry = () => {
    setStage("manual");
    setErrorMsg("");
  };

  // Bila katalog baru selesai dimuat setelah deteksi, isi komponen bawaan yang belum terpilih.
  useEffect(() => {
    if (catalogComponents.length === 0) return;
    const filled: Record<string, ComponentSpec> = {};
    for (const detection of detections) {
      if (detection.matchedComponentId || userEditedDetectionIds.current.has(detection.id)) continue;
      const component = pickDefaultComponent(
        detection.label,
        detection.detectedCategory ?? inferDetectedCategory(detection.label),
        catalogComponents,
      );
      if (component) filled[detection.id] = component;
    }
    if (Object.keys(filled).length === 0) return;
    setDetections((prev) =>
      prev.map((detection) =>
        filled[detection.id] ? { ...detection, matchedComponentId: filled[detection.id].id } : detection,
      ),
    );
    setDetectionSearches((current) => {
      const next = { ...current };
      for (const [id, component] of Object.entries(filled)) next[id] = component.name;
      return next;
    });
  }, [catalogComponents, detections]);

  const updateDetection = (id: string, patch: Partial<DetectionResult>) => {
    setDetections((prev) =>
      prev.map((d) => (d.id === id ? { ...d, ...patch } : d)),
    );
  };

  const focusDetection = (id: string, scrollTarget: "box" | "card") => {
    setFocusedDetectionId(id);
    if (scrollTarget === "box") {
      // Gambar yang sedang di-zoom digeser agar kotak berada di tengah
      const detection = detections.find((d) => d.id === id);
      if (detection) zoomRef.current?.focusArea(detection.bbox);
    }
    const el = scrollTarget === "box" ? detectionBoxRefs.current[id] : detectionCardRefs.current[id];
    // Untuk kotak di gambar, tunggu pergeseran zoom selesai dulu
    window.setTimeout(
      () => el?.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" }),
      scrollTarget === "box" ? 120 : 0,
    );
  };

  const removeDetection = (id: string) => {
    const index = detections.findIndex((d) => d.id === id);
    if (index >= 0) {
      setRemovedDetections((stack) => [
        ...stack,
        { detection: detections[index], index, search: detectionSearches[id] },
      ]);
    }
    setFocusedDetectionId((current) => (current === id ? null : current));
    setDetections((prev) => prev.filter((d) => d.id !== id));
    setDetectionSearches((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setActiveDetectionSearchId((current) => current === id ? null : current);
  };

  /** Kembalikan komponen yang terakhir dihapus ke posisi semula. */
  const undoRemoveDetection = () => {
    const last = removedDetections[removedDetections.length - 1];
    if (!last) return;
    setRemovedDetections((stack) => stack.slice(0, -1));
    setDetections((prev) => {
      if (prev.some((d) => d.id === last.detection.id)) return prev;
      const next = [...prev];
      next.splice(Math.min(last.index, next.length), 0, last.detection);
      return next;
    });
    if (last.search !== undefined) {
      setDetectionSearches((current) => ({ ...current, [last.detection.id]: last.search as string }));
    }
    setFocusedDetectionId(last.detection.id);
  };

  // Ctrl+Z (Cmd+Z di Mac) membatalkan penghapusan komponen di hasil deteksi.
  // Saat mengetik di kolom isian, Ctrl+Z tetap dipakai browser untuk teks.
  const undoRemoveRef = useRef(undoRemoveDetection);
  undoRemoveRef.current = undoRemoveDetection;
  useEffect(() => {
    if (!open || stage !== "done" || datasetDraft !== null) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return;
      if (event.key.toLowerCase() !== "z") return;
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) return;
      event.preventDefault();
      undoRemoveRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, stage, datasetDraft]);

  // Riwayat hapus hanya berlaku untuk hasil deteksi yang sedang ditampilkan
  useEffect(() => {
    if (stage !== "done") setRemovedDetections([]);
  }, [stage]);

  const buildDetectedParts = (): PartItem[] => {
    const grouped = new Map<
      string,
      { component: ComponentSpec; quantity: number }
    >();

    detections.forEach((detection) => {
      if (!detection.matchedComponentId) return;
      const component = catalogComponents.find(
        (c) => c.id === detection.matchedComponentId,
      );
      if (!component) return;

      const existing = grouped.get(component.id);
      if (existing) {
        existing.quantity += 1;
        return;
      }

      grouped.set(component.id, { component, quantity: 1 });
    });

    return Array.from(grouped.values()).map(({ component, quantity }) => ({
      id: uid(),
      componentId: component.id,
      name: component.name,
      category: component.category,
      unit: component.unit,
      quantity,
      price: component.price,
    }));
  };

  const handleConfirm = () => {
    if (stage === "manual") {
      const parts: PartItem[] = manualSelected
        .map((id) => catalogComponents.find((c) => c.id === id))
        .filter((comp): comp is ComponentSpec => Boolean(comp))
        .map((comp) => ({
          id: uid(),
          componentId: comp.id,
          name: comp.name,
          category: comp.category,
          unit: comp.unit,
          quantity: manualQuantities[comp.id] ?? 1,
          price: comp.price,
        }));
      onConfirm(parts);
      return;
    }

    const parts = buildDetectedParts();
    onConfirm(parts);
  };

  const modalTitle = stage === "manual" ? "Input Manual Komponen" : "Deteksi Simbol pada Denah";
  const modalSubtitle =
    stage === "manual"
      ? "Pilih komponen dari katalog secara manual untuk ditambahkan ke RAB."
      : "Unggah gambar denah, deteksi otomatis dengan YOLOv8 via FastAPI.";

  return (
    <>
    <Modal
      open={open}
      onClose={onClose}
      title={modalTitle}
      subtitle={modalSubtitle}
      maxWidth="max-w-4xl"
    >
      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp"
        className="hidden"
        onChange={(e) => e.target.files?.[0] && handleFile(e.target.files[0])}
      />

      {stage === "upload" && (
        <div
          ref={dragRef}
          onDragOver={(e) => {
            e.preventDefault();
            dragRef.current?.classList.add(
              "border-brand-500",
              "bg-brand-50/40",
            );
          }}
          onDragLeave={() =>
            dragRef.current?.classList.remove(
              "border-brand-500",
              "bg-brand-50/40",
            )
          }
          onDrop={(e) => {
            e.preventDefault();
            dragRef.current?.classList.remove(
              "border-brand-500",
              "bg-brand-50/40",
            );
            if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]);
          }}
          className="rounded-2xl border-2 border-dashed border-slate-200 bg-slate-50/40 py-12 text-center transition-all"
        >
          <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-brand-100 text-brand-600">
            <Upload className="h-7 w-7" />
          </div>
          <h4 className="mt-4 text-base font-semibold text-slate-800">
            Unggah Gambar Denah
          </h4>
          <p className="mt-1 text-sm text-slate-500">
            Drag & drop gambar denah ke sini, atau klik tombol di bawah. Gambar
            dikirim ke server FastAPI untuk diproses.
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
            <button
              className="btn-primary"
              onClick={() => fileRef.current?.click()}
            >
              <Upload className="h-4 w-4" />
              Pilih File
            </button>
            <button className="btn-secondary" onClick={openManualEntry}>
              <PencilIcon className="h-4 w-4" />
              Input Manual
            </button>
          </div>
          <p className="mt-4 text-xs text-slate-400">
            Mendukung: PNG, JPG, JPEG, WEBP
          </p>
        </div>
      )}

      {stage === "processing" && (
        <div className="py-10">
          <div className="mx-auto max-w-md text-center">
            <div className="relative mx-auto h-20 w-20">
              <div className="absolute inset-0 rounded-full bg-brand-200 animate-pulse-ring" />
              <div className="absolute inset-0 flex items-center justify-center">
                <div className="flex h-16 w-16 items-center justify-center rounded-full bg-brand-600 text-white">
                  <ScanLine className="h-7 w-7" />
                </div>
              </div>
            </div>
            <h4 className="mt-6 text-base font-semibold text-slate-800">
              Memproses Gambar Denah
            </h4>
            <p className="mt-1 text-sm text-slate-500">{processingStep}</p>
            <div className="mt-5 h-2 w-full overflow-hidden rounded-full bg-slate-200">
              <div
                className="h-full rounded-full bg-gradient-to-r from-brand-500 to-brand-600 transition-all duration-500"
                style={{ width: `${progress}%` }}
              />
            </div>
            <div className="mt-2 font-mono text-sm font-semibold text-brand-700">
              {progress}%
            </div>
          </div>
        </div>
      )}

      {stage === "error" && (
        <div className="py-10">
          <div className="mx-auto max-w-md text-center">
            <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl bg-rose-100 text-rose-600">
              <AlertCircle className="h-7 w-7" />
            </div>
            <h4 className="mt-4 text-base font-semibold text-slate-800">
              Deteksi Gagal
            </h4>
            <p className="mt-1 text-sm text-slate-500">{errorMsg}</p>
            <p className="mt-2 text-xs text-slate-400">
              Jika gambar tidak bisa dideteksi, Anda dapat memasukkan komponen secara manual.
            </p>
            <div className="mt-5 flex flex-col gap-3 sm:flex-row sm:justify-center">
              <button
                className="btn-primary"
                onClick={() => {
                  setStage("manual");
                }}
              >
                Input Manual
              </button>
              <button
                className="btn-secondary"
                onClick={() => setStage("upload")}
              >
                Unggah Ulang
              </button>
            </div>
          </div>
        </div>
      )}

      {stage === "manual" && (
        <div className="space-y-4">
          <div className="grid gap-4 lg:grid-cols-[2fr_1fr]">
            <div className="space-y-4">
              <div>
                <label className="label-base">Cari Komponen</label>
                <input
                  type="text"
                  value={manualSearch}
                  onChange={(e) => setManualSearch(e.target.value)}
                  placeholder="Cari nama atau kategori..."
                  className="input-base w-full"
                />
              </div>
              <div className="max-h-[55vh] overflow-y-auto rounded-3xl border border-slate-200 bg-white p-3">
                {catalogLoading ? (
                  <div className="py-12 text-center text-sm text-slate-500">Memuat katalog komponen...</div>
                ) : manualResults.length === 0 ? (
                  <div className="py-12 text-center text-sm text-slate-500">
                    Tidak ada komponen yang sesuai. Coba kata kunci lain.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {manualResults.map((comp) => {
                      const selected = manualSelected.includes(comp.id);
                      return (
                        <button
                          key={comp.id}
                          type="button"
                          onClick={() => toggleManualSelected(comp.id)}
                          className={`flex w-full items-center justify-between rounded-2xl border px-4 py-3 text-left transition-all ${
                            selected
                              ? 'border-brand-600 bg-brand-50'
                              : 'border-slate-200 bg-white hover:border-slate-300'
                          }`}
                        >
                          <div>
                            <div className="text-sm font-medium text-slate-900">
                              {comp.name}
                            </div>
                            <div className="text-xs text-slate-500">
                              {comp.category} · {formatRupiah(comp.price)} / {comp.unit}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <span className="rounded-full bg-slate-100 px-2 py-1 text-xs text-slate-600">
                              {selected ? 'Dipilih' : 'Pilih'}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            <div className="rounded-3xl border border-slate-200 bg-slate-50 p-4">
              <div className="mb-3 flex items-center justify-between">
                <div>
                  <h4 className="text-sm font-semibold text-slate-800">Komponen Terpilih</h4>
                  <p className="text-xs text-slate-500">{manualSelected.length} komponen</p>
                </div>
                <button
                  type="button"
                  className="text-xs text-brand-600"
                  onClick={() => {
                    setManualSelected([]);
                    setManualQuantities({});
                  }}
                >
                  Kosongkan
                </button>
              </div>
              <div className="space-y-3">
                {manualSelected.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-slate-200 bg-white p-4 text-center text-sm text-slate-500">
                    Pilih komponen dari daftar untuk menambahkan.
                  </div>
                ) : (
                  manualSelected
                    .map((id) => catalogComponents.find((c) => c.id === id))
                    .filter((comp): comp is ComponentSpec => Boolean(comp))
                    .map((comp) => (
                      <div key={comp.id} className="rounded-2xl border border-slate-200 bg-white p-3">
                        <div className="flex items-center justify-between gap-3">
                          <div>
                            <div className="text-sm font-medium text-slate-900">{comp.name}</div>
                            <div className="text-xs text-slate-500">{comp.category}</div>
                          </div>
                          <input
                            type="number"
                            min={1}
                            value={manualQuantities[comp.id] ?? 1}
                            onChange={(e) => updateManualQuantity(comp.id, Number(e.target.value) || 1)}
                            className="w-20 rounded-xl border border-slate-200 bg-slate-100 px-3 py-2 text-sm text-center"
                          />
                        </div>
                      </div>
                    ))
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-3 sm:flex-row sm:justify-end">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setStage("upload")}
            >
              Kembali
            </button>
            <button
              type="button"
              className="btn-primary"
              disabled={manualSelected.length === 0}
              onClick={handleConfirm}
            >
              Tambahkan ke RAB
            </button>
          </div>
        </div>
      )}

      {stage === "done" && (
        <div className="space-y-4">
          <div className="grid gap-4 md:grid-cols-2">
            {/* Image preview with bounding boxes */}
            <div>
              <div className="mb-2 flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <ScanLine className="h-4 w-4 text-brand-600" />
                  <h4 className="text-sm font-semibold text-slate-700">
                    Hasil Deteksi Visual
                  </h4>
                </div>
              </div>
              <ZoomPanView
                ref={zoomRef}
                className="rounded-xl border border-slate-200 bg-slate-900"
                resetKey={imagePreview}
                // Klik area kosong gambar menghapus sorotan
                onBackgroundClick={() => setFocusedDetectionId(null)}
              >
                {imagePreview && imagePreview !== "sample" ? (
                  <img
                    src={imagePreview}
                    alt="Denah"
                    className="block w-full pointer-events-none"
                    style={{ height: 'auto' }}
                  />
                ) : (
                  <SampleSLD />
                )}
                {detections.map((d, idx) => {
                  const isFocused = focusedDetectionId === d.id;
                  const isDimmed = focusedDetectionId !== null && !isFocused;
                  return (
                    <div
                      key={d.id}
                      ref={(el) => {
                        detectionBoxRefs.current[d.id] = el;
                      }}
                      role="button"
                      tabIndex={0}
                      aria-label={`Hasil deteksi nomor ${idx + 1}: ${d.label}`}
                      title={`${idx + 1}. ${d.label} (${(d.confidence * 100).toFixed(0)}%)`}
                      onClick={() => focusDetection(d.id, "card")}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          focusDetection(d.id, "card");
                        }
                      }}
                      className={`absolute cursor-pointer transition-all duration-150 ${
                        isFocused
                          ? "z-20 border-[3px] border-amber-400 bg-amber-300/30 shadow-[0_0_0_3px_rgba(251,191,36,0.45)]"
                          : `z-10 border-2 border-brand-400 bg-brand-400/10 ${isDimmed ? "opacity-40" : ""}`
                      }`}
                      style={{
                        left: `${d.bbox.x}%`,
                        top: `${d.bbox.y}%`,
                        width: `${d.bbox.width}%`,
                        height: `${d.bbox.height}%`,
                        // Garis kotak tetap tipis saat gambar di-zoom
                        borderWidth: `calc(${isFocused ? 3 : 2}px / var(--zoom, 1))`,
                      }}
                    >
                      <span
                        className={`pointer-events-none absolute left-0 min-w-[16px] rounded px-1 text-center text-[10px] font-bold leading-4 text-white ${
                          d.bbox.y < 4 ? "top-0" : "-top-4"
                        } ${
                          isFocused ? "bg-amber-500" : "bg-brand-600"
                        }`}
                        style={{
                          transform: "scale(calc(1 / var(--zoom, 1)))",
                          transformOrigin: d.bbox.y < 4 ? "left top" : "left bottom",
                        }}
                      >
                        {idx + 1}
                      </span>
                    </div>
                  );
                })}
              </ZoomPanView>
            </div>

            {/* Detection list */}
            <div className="md:flex md:h-0 md:min-h-full md:flex-col md:overflow-hidden">
              <div className="mb-2 flex items-center justify-between">
                <h4 className="text-sm font-semibold text-slate-700">
                  Komponen Terdeteksi ({detections.length})
                </h4>
                <button
                  className="btn-ghost text-xs"
                  onClick={() => setStage("upload")}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  Deteksi Ulang
                </button>
              </div>
              {modelsUsed.length > 1 && (
                <p className="mb-2 text-xs text-slate-500" title={modelsUsed.join(", ")}>
                  Dideteksi dengan {modelsUsed.length} model: {modelsUsed.join(", ")}
                </p>
              )}
              {modelWarnings.map((warning) => (
                <p key={warning} className="mb-2 rounded-lg bg-amber-50 px-2 py-1 text-xs text-amber-800">{warning}</p>
              ))}
              {removedDetections.length > 0 && (
                <div className="mb-2 flex items-center justify-between gap-2 rounded-lg bg-slate-100 px-2 py-1.5 text-xs text-slate-600" role="status">
                  <span className="min-w-0 truncate">
                    {removedDetections.length === 1
                      ? `"${removedDetections[0].detection.label}" dihapus.`
                      : `${removedDetections.length} komponen dihapus.`}
                  </span>
                  <button
                    type="button"
                    className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 font-semibold text-brand-700 hover:bg-white"
                    onClick={undoRemoveDetection}
                    title="Batalkan hapus (Ctrl+Z)"
                  >
                    <Undo2 className="h-3.5 w-3.5" /> Batalkan (Ctrl+Z)
                  </button>
                </div>
              )}
              <div className="max-h-72 space-y-2 overflow-y-auto pr-1 md:min-h-0 md:max-h-none md:flex-1">
                {detections.map((d, idx) => {
                  const detectedCategory = d.detectedCategory ?? inferDetectedCategory(d.label);
                  const searchKeyword = detectionSearches[d.id] ?? "";
                  const comp = catalogComponents.find(
                    (c) => c.id === d.matchedComponentId,
                  );
                  const categoryComponents = catalogComponents.filter(
                    (component) => component.category === detectedCategory,
                  );
                  // Saat kotak masih berisi nama komponen terpilih, tampilkan semua pilihan
                  // satu kategori agar pengguna bisa langsung menggantinya.
                  const normalizedSearch =
                    comp && searchKeyword === comp.name ? "" : searchKeyword.trim().toLowerCase();
                  const filteredComponents = normalizedSearch
                    ? catalogComponents.filter((component) =>
                        `${component.name} ${component.category} ${component.unit}`
                          .toLowerCase()
                          .includes(normalizedSearch),
                      )
                    : categoryComponents;
                  return (
                    <div
                      key={d.id}
                      ref={(el) => {
                        detectionCardRefs.current[d.id] = el;
                      }}
                      onClick={() => focusDetection(d.id, "box")}
                      className={`cursor-pointer rounded-xl border bg-white p-3 animate-scale-in transition-shadow ${
                        focusedDetectionId === d.id
                          ? "border-amber-300 ring-2 ring-amber-400"
                          : "border-slate-200 hover:border-brand-200"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="flex h-6 w-6 items-center justify-center rounded-md bg-brand-100 text-xs font-bold text-brand-700">
                            {idx + 1}
                          </span>
                          <div>
                            <div className="text-sm font-semibold text-slate-800">
                              {detectedCategory}
                            </div>
                            <div className="text-xs text-slate-500">
                              Class model: {d.label} · Conf: {(d.confidence * 100).toFixed(0)}%
                              {modelsUsed.length > 1 && d.modelName ? ` · ${d.modelName}` : ""}
                            </div>
                          </div>
                        </div>
                        <button
                          onClick={(event) => {
                            event.stopPropagation();
                            removeDetection(d.id);
                          }}
                          aria-label={`Hapus hasil deteksi nomor ${idx + 1}`}
                          className="rounded-md p-1 text-slate-300 hover:bg-rose-50 hover:text-rose-600"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                      <div className="mt-2 block text-xs font-medium text-slate-600">
                        <span>Pilih komponen</span>
                        <div className="relative mt-1.5">
                          <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-2.5 focus-within:border-brand-500 focus-within:ring-2 focus-within:ring-brand-500/10">
                            <Search className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                            <input
                              type="search"
                              className="min-h-9 w-full border-0 bg-transparent py-1.5 text-xs text-slate-800 outline-none placeholder:text-slate-400"
                              value={searchKeyword}
                              onFocus={() => setActiveDetectionSearchId(d.id)}
                              onBlur={() => {
                                window.setTimeout(() => {
                                  setActiveDetectionSearchId((current) => current === d.id ? null : current);
                                }, 120);
                              }}
                              onChange={(event) => {
                                setDetectionSearches((current) => ({
                                  ...current,
                                  [d.id]: event.target.value,
                                }));
                                userEditedDetectionIds.current.add(d.id);
                                if (d.matchedComponentId) {
                                  updateDetection(d.id, { matchedComponentId: undefined });
                                }
                                setActiveDetectionSearchId(d.id);
                              }}
                              onKeyDown={(event) => {
                                if (event.key === "Escape") setActiveDetectionSearchId(null);
                              }}
                              placeholder={`Pilih atau cari ${detectedCategory.toLowerCase()}...`}
                              autoComplete="off"
                            />
                            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                          </div>
                          {activeDetectionSearchId === d.id && (
                            <div className="mt-1 max-h-52 overflow-y-auto rounded-xl border border-slate-200 bg-white p-1.5 shadow-lg">
                              {filteredComponents.length > 0 ? filteredComponents.map((component) => (
                                <button
                                  key={component.id}
                                  type="button"
                                  className="flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left hover:bg-brand-50"
                                  onMouseDown={(event) => event.preventDefault()}
                                  onClick={() => {
                                    userEditedDetectionIds.current.add(d.id);
                                    updateDetection(d.id, { matchedComponentId: component.id });
                                    rememberLastComponentId(d.label, component.id);
                                    setDetectionSearches((current) => ({ ...current, [d.id]: component.name }));
                                    setActiveDetectionSearchId(null);
                                  }}
                                >
                                  <span className="min-w-0">
                                    <strong className="block truncate text-xs text-slate-800">{component.name}</strong>
                                    <small className="block truncate text-[10px] text-slate-500">{component.category} · {component.unit}</small>
                                  </span>
                                  <span className="shrink-0 text-[10px] font-semibold text-brand-700">{formatRupiah(component.price)}</span>
                                </button>
                              )) : (
                                <div className="px-3 py-4 text-center text-xs text-slate-500">Komponen tidak ditemukan.</div>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                      {comp && (
                        <div className="mt-2 flex items-center justify-between rounded-lg bg-emerald-50 px-2.5 py-1.5">
                          <span className="text-xs text-emerald-700">Dipilih: {comp.name}</span>
                          <span className="text-xs font-semibold text-emerald-700">{formatRupiah(comp.price)}</span>
                        </div>
                      )}
                      {categoryComponents.length === 0 && (
                        <div className="mt-2 rounded-lg bg-amber-50 px-2.5 py-2 text-xs text-amber-700">
                          Belum ada komponen kategori {detectedCategory} di katalog akun.
                        </div>
                      )}
                    </div>
                  );
                })}
                {detections.length === 0 && (
                  <div className="py-8 text-center text-sm text-slate-500">
                    Tidak ada deteksi tersisa.
                  </div>
                )}
              </div>
            </div>
          </div>

          {datasetNotice && (
            <div className="rounded-xl bg-emerald-50 px-4 py-2 text-sm text-emerald-700" role="status">
              {datasetNotice}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-brand-50 px-4 py-3">
            <div className="flex items-center gap-2 text-sm text-brand-700">
              <CheckCircle2 className="h-4 w-4" />
              {detections.length === 0
                ? "Tidak ada hasil deteksi. Gunakan Input Manual atau ganti gambar."
                : allDetectionsSelected
                  ? `${selectedDetectionCount} komponen siap ditambahkan ke RAB.`
                  : `Pilih tipe komponen untuk setiap hasil deteksi (${selectedDetectionCount}/${detections.length}).`}
            </div>
            <div className="flex flex-wrap gap-2">
              {canSaveToDataset && (
                <button
                  type="button"
                  className="btn-secondary"
                  title="Kotakkan simbol pada gambar ini lalu simpan sebagai data training model milikmu"
                  onClick={() => {
                    setDatasetNotice(null);
                    setDatasetDraft(detectionsToBoxes(detections));
                  }}
                >
                  <Database className="h-4 w-4" />
                  Simpan ke Dataset
                </button>
              )}
              <button className="btn-ghost" onClick={() => setStage("upload")}>
                Ganti Gambar
              </button>
              <button className="btn-secondary" onClick={() => setStage("manual")}>
                Input Manual
              </button>
              <button
                className="btn-primary"
                onClick={handleConfirm}
                disabled={!allDetectionsSelected}
              >
                <CheckCircle2 className="h-4 w-4" />
                Konfirmasi & Tambah
              </button>
            </div>
          </div>
        </div>
      )}
    </Modal>

    <DatasetAnnotator
      open={datasetDraft !== null}
      onClose={() => setDatasetDraft(null)}
      title="Simpan ke Dataset"
      subtitle={detections.length === 0
        ? "Tidak ada simbol terdeteksi. Kotakkan sendiri semua simbol pada gambar ini."
        : "Perbaiki kotak hasil deteksi sampai semua simbol tertandai dengan benar."}
      imageSrc={canSaveToDataset ? imagePreview ?? undefined : undefined}
      initialBoxes={datasetDraft?.boxes ?? []}
      skippedCount={datasetDraft?.skipped ?? 0}
      onSave={async ({ boxes, width, height }) => {
        const image = imagePreview ? await imageToBlob(imagePreview) : null;
        if (!image) throw new Error("Gambar tidak bisa diambil. Coba unggah ulang gambarnya.");
        await createDatasetItem({ image, width, height, boxes, projectName, floorName, roomName });
        setDatasetDraft(null);
        setDatasetNotice(`Tersimpan ke dataset (${boxes.length} kotak). Kelola di menu Dataset.`);
      }}
    />
    </>
  );
}

function SampleSLD() {
  return (
    <div className="relative h-full w-full bg-slate-900 p-4">
      <svg
        viewBox="0 0 100 75"
        className="h-full w-full"
        preserveAspectRatio="xMidYMid meet"
      >
        <defs>
          <pattern id="grid" width="5" height="5" patternUnits="userSpaceOnUse">
            <path
              d="M 5 0 L 0 0 0 5"
              fill="none"
              stroke="rgba(255,255,255,0.05)"
              strokeWidth="0.3"
            />
          </pattern>
        </defs>
        <rect width="100" height="75" fill="url(#grid)" />

        <line
          x1="24"
          y1="26"
          x2="40"
          y2="26"
          stroke="#475569"
          strokeWidth="0.8"
        />
        <line
          x1="62"
          y1="29"
          x2="68"
          y2="29"
          stroke="#475569"
          strokeWidth="0.8"
        />
        <line
          x1="35"
          y1="59"
          x2="55"
          y2="57"
          stroke="#475569"
          strokeWidth="0.8"
        />
        <line
          x1="62"
          y1="57"
          x2="75"
          y2="58"
          stroke="#475569"
          strokeWidth="0.8"
        />
        <line
          x1="37"
          y1="80"
          x2="60"
          y2="80"
          stroke="#475569"
          strokeWidth="0.8"
        />

        <rect
          x="15"
          y="20"
          width="18"
          height="12"
          fill="none"
          stroke="#38bdf8"
          strokeWidth="1"
          rx="1"
        />
        <line
          x1="18"
          y1="23"
          x2="18"
          y2="29"
          stroke="#38bdf8"
          strokeWidth="0.8"
        />
        <line
          x1="21"
          y1="23"
          x2="21"
          y2="29"
          stroke="#38bdf8"
          strokeWidth="0.8"
        />
        <line
          x1="24"
          y1="23"
          x2="24"
          y2="29"
          stroke="#38bdf8"
          strokeWidth="0.8"
        />
        <text x="24" y="18" fill="#94a3b8" fontSize="2.5" textAnchor="middle">
          MCB 16A
        </text>

        <rect
          x="40"
          y="18"
          width="22"
          height="16"
          fill="none"
          stroke="#fbbf24"
          strokeWidth="1"
          rx="1"
        />
        <text x="51" y="27" fill="#fbbf24" fontSize="3" textAnchor="middle">
          MCCB
        </text>
        <text x="51" y="31" fill="#94a3b8" fontSize="2" textAnchor="middle">
          100A 3P
        </text>

        <rect
          x="68"
          y="22"
          width="20"
          height="14"
          fill="none"
          stroke="#34d399"
          strokeWidth="1"
          rx="1"
        />
        <text x="78" y="30" fill="#34d399" fontSize="2.5" textAnchor="middle">
          RCCB
        </text>

        <circle
          cx="62"
          cy="57"
          r="7"
          fill="none"
          stroke="#fbbf24"
          strokeWidth="1"
        />
        <line
          x1="58"
          y1="53"
          x2="66"
          y2="61"
          stroke="#fbbf24"
          strokeWidth="0.8"
        />
        <line
          x1="66"
          y1="53"
          x2="58"
          y2="61"
          stroke="#fbbf24"
          strokeWidth="0.8"
        />

        <rect
          x="75"
          y="52"
          width="16"
          height="12"
          fill="none"
          stroke="#38bdf8"
          strokeWidth="1"
          rx="1"
        />
        <circle
          cx="79"
          cy="58"
          r="1.5"
          fill="none"
          stroke="#38bdf8"
          strokeWidth="0.6"
        />
        <circle
          cx="87"
          cy="58"
          r="1.5"
          fill="none"
          stroke="#38bdf8"
          strokeWidth="0.6"
        />

        <rect
          x="30"
          y="75"
          width="14"
          height="10"
          fill="none"
          stroke="#a78bfa"
          strokeWidth="1"
          rx="1"
        />
        <line
          x1="33"
          y1="78"
          x2="41"
          y2="82"
          stroke="#a78bfa"
          strokeWidth="0.8"
        />

        <rect
          x="60"
          y="72"
          width="24"
          height="18"
          fill="none"
          stroke="#f87171"
          strokeWidth="1"
          rx="1"
        />
        <text x="72" y="82" fill="#f87171" fontSize="2.5" textAnchor="middle">
          PANEL
        </text>
      </svg>
    </div>
  );
}
