import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { Loader2, Trash2, ZoomIn, ZoomOut } from 'lucide-react';
import { Modal } from './Modal';
import {
  DATASET_LABELS, LABEL_COLORS, clampBox, countByLabel, friendlyDatasetError,
  type DatasetBox, type DatasetLabel,
} from '../lib/dataset';

interface EditableBox extends DatasetBox {
  id: string;
}

type Drag =
  | { mode: 'draw'; startX: number; startY: number }
  | { mode: 'move'; id: string; offsetX: number; offsetY: number }
  | { mode: 'resize'; id: string; anchorX: number; anchorY: number }
  | { mode: 'pan'; startX: number; startY: number; scrollLeft: number; scrollTop: number };

export interface DatasetAnnotatorResult {
  boxes: DatasetBox[];
  width: number;
  height: number;
}

interface DatasetAnnotatorProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  imageSrc?: string;
  imageError?: string | null;
  initialBoxes: DatasetBox[];
  /** Jumlah hasil deteksi yang dilewati karena kelasnya di luar 4 kelas standar. */
  skippedCount?: number;
  readOnly?: boolean;
  saveLabel?: string;
  onSave?: (result: DatasetAnnotatorResult) => Promise<void>;
}

const MIN_SIZE = 0.004;
const MIN_ZOOM = 1;
const MAX_ZOOM = 6;
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

// Kursor tanda + gelap dengan garis tepi putih, agar tetap terlihat di gambar denah berlatar putih
// maupun di garis denah yang gelap. Titik tengah (12,12) adalah titik klik.
const DRAW_CURSOR_SVG = "<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24'>"
  + "<path d='M12 1v8M12 15v8M1 12h8M15 12h8' stroke='white' stroke-width='4' stroke-linecap='square'/>"
  + "<path d='M12 1v8M12 15v8M1 12h8M15 12h8' stroke='#111827' stroke-width='2' stroke-linecap='square'/>"
  + "<circle cx='12' cy='12' r='1.5' fill='#111827' stroke='white' stroke-width='1'/></svg>";
const DRAW_CURSOR = `url("data:image/svg+xml,${encodeURIComponent(DRAW_CURSOR_SVG)}") 12 12, crosshair`;
const newId = () => crypto.randomUUID();

const boxFromCorners = (label: DatasetLabel, x1: number, y1: number, x2: number, y2: number): DatasetBox => {
  const left = clamp(Math.min(x1, x2), 0, 1);
  const top = clamp(Math.min(y1, y2), 0, 1);
  const right = clamp(Math.max(x1, x2), 0, 1);
  const bottom = clamp(Math.max(y1, y2), 0, 1);
  return { label, cx: (left + right) / 2, cy: (top + bottom) / 2, w: right - left, h: bottom - top };
};

/**
 * Editor kotak label dataset. Semua simbol pada gambar harus dikotakkan, karena pada
 * training YOLO bagian gambar tanpa kotak dianggap latar belakang (bukan simbol).
 */
export function DatasetAnnotator({
  open, onClose, title, subtitle, imageSrc, imageError, initialBoxes,
  skippedCount = 0, readOnly = false, saveLabel = 'Simpan ke dataset', onSave,
}: DatasetAnnotatorProps) {
  const [boxes, setBoxes] = useState<EditableBox[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeLabel, setActiveLabel] = useState<DatasetLabel>('titik lampu');
  const [draft, setDraft] = useState<DatasetBox | null>(null);
  // Ctrl/Cmd ditahan: kursor berubah jadi tangan untuk menggeser gambar
  const [ctrlHeld, setCtrlHeld] = useState(false);
  const [panning, setPanning] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [confirmComplete, setConfirmComplete] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<Drag | null>(null);
  // Zoom saat ini untuk pendengar wheel, dan titik gambar yang harus tetap di bawah kursor setelah zoom
  const zoomRef = useRef(1);
  const zoomAnchorRef = useRef<{ ratioX: number; ratioY: number; offsetX: number; offsetY: number } | null>(null);
  zoomRef.current = zoom;

  // Isi editor diatur ulang setiap kali dibuka
  useEffect(() => {
    if (!open) return;
    setBoxes(initialBoxes.map((box) => ({ ...clampBox(box), id: newId() })));
    setSelectedId(null);
    setDraft(null);
    setZoom(1);
    setNatural(null);
    setConfirmComplete(false);
    setSaving(false);
    setError(null);
    dragRef.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const selected = boxes.find((box) => box.id === selectedId) ?? null;

  /** Ubah zoom sambil menjaga titik gambar di posisi (offsetX, offsetY) area gulir tetap di tempatnya. */
  const zoomAt = (nextZoom: number, offsetX?: number, offsetY?: number) => {
    const scroller = scrollRef.current;
    const surface = surfaceRef.current;
    const next = clamp(Math.round(nextZoom * 100) / 100, MIN_ZOOM, MAX_ZOOM);
    if (next === zoomRef.current) return;
    if (scroller && surface && surface.offsetWidth > 0 && surface.offsetHeight > 0) {
      const x = offsetX ?? scroller.clientWidth / 2;
      const y = offsetY ?? scroller.clientHeight / 2;
      zoomAnchorRef.current = {
        ratioX: (scroller.scrollLeft + x) / surface.offsetWidth,
        ratioY: (scroller.scrollTop + y) / surface.offsetHeight,
        offsetX: x,
        offsetY: y,
      };
    }
    zoomRef.current = next;
    setZoom(next);
  };

  // Setelah ukuran gambar berubah, geser area gulir agar titik di bawah kursor tidak berpindah
  useLayoutEffect(() => {
    const anchor = zoomAnchorRef.current;
    const scroller = scrollRef.current;
    const surface = surfaceRef.current;
    zoomAnchorRef.current = null;
    if (!anchor || !scroller || !surface) return;
    scroller.scrollLeft = anchor.ratioX * surface.offsetWidth - anchor.offsetX;
    scroller.scrollTop = anchor.ratioY * surface.offsetHeight - anchor.offsetY;
  }, [zoom]);

  // Lacak tombol Ctrl/Cmd selama editor terbuka (untuk kursor tangan)
  useEffect(() => {
    if (!open) return;
    const sync = (event: KeyboardEvent) => setCtrlHeld(event.ctrlKey || event.metaKey);
    const release = () => setCtrlHeld(false);
    window.addEventListener('keydown', sync);
    window.addEventListener('keyup', sync);
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('keydown', sync);
      window.removeEventListener('keyup', sync);
      window.removeEventListener('blur', release);
      setCtrlHeld(false);
    };
  }, [open]);

  // Ctrl/Cmd + scroll (dan pinch di touchpad) hanya memperbesar gambar, bukan seluruh halaman.
  // Harus memakai listener non-passive agar zoom bawaan browser bisa dicegah.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!open || !scroller) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const rect = scroller.getBoundingClientRect();
      const delta = event.deltaMode === 1 ? event.deltaY * 33 : event.deltaY;
      zoomAt(zoomRef.current * Math.exp(-delta * 0.0015), event.clientX - rect.left, event.clientY - rect.top);
    };
    scroller.addEventListener('wheel', onWheel, { passive: false });
    return () => scroller.removeEventListener('wheel', onWheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, imageSrc]);

  const chooseLabel = (label: DatasetLabel) => {
    setActiveLabel(label);
    if (selectedId) setBoxes((current) => current.map((box) => (box.id === selectedId ? { ...box, label } : box)));
  };

  const removeSelected = () => {
    if (!selectedId) return;
    setBoxes((current) => current.filter((box) => box.id !== selectedId));
    setSelectedId(null);
  };

  // Pintasan: 1-4 memilih label, Delete/Backspace menghapus kotak terpilih
  useEffect(() => {
    if (!open || readOnly) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) return;
      const index = Number(event.key) - 1;
      if (index >= 0 && index < DATASET_LABELS.length) {
        event.preventDefault();
        chooseLabel(DATASET_LABELS[index]);
      } else if ((event.key === 'Delete' || event.key === 'Backspace') && selectedId) {
        event.preventDefault();
        removeSelected();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const pointFromEvent = (event: ReactPointerEvent<HTMLDivElement>) => {
    const rect = surfaceRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return null;
    return {
      x: clamp((event.clientX - rect.left) / rect.width, 0, 1),
      y: clamp((event.clientY - rect.top) / rect.height, 0, 1),
    };
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    // Ctrl/Cmd + tarik: geser gambar (juga di mode pratinjau)
    const scroller = scrollRef.current;
    if ((event.ctrlKey || event.metaKey) && scroller) {
      dragRef.current = { mode: 'pan', startX: event.clientX, startY: event.clientY, scrollLeft: scroller.scrollLeft, scrollTop: scroller.scrollTop };
      setPanning(true);
      event.currentTarget.setPointerCapture(event.pointerId);
      event.preventDefault();
      return;
    }
    if (readOnly || !natural) return;
    const point = pointFromEvent(event);
    if (!point) return;
    const target = event.target as HTMLElement;
    const handleId = target.closest<HTMLElement>('[data-handle]')?.dataset.handle;
    const boxId = target.closest<HTMLElement>('[data-box-id]')?.dataset.boxId;
    const box = boxes.find((item) => item.id === (handleId ?? boxId));
    if (handleId && box) {
      dragRef.current = { mode: 'resize', id: box.id, anchorX: box.cx - box.w / 2, anchorY: box.cy - box.h / 2 };
      setSelectedId(box.id);
    } else if (boxId && box) {
      dragRef.current = { mode: 'move', id: box.id, offsetX: point.x - box.cx, offsetY: point.y - box.cy };
      setSelectedId(box.id);
      setActiveLabel(box.label);
    } else {
      dragRef.current = { mode: 'draw', startX: point.x, startY: point.y };
      setSelectedId(null);
      setDraft(null);
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const modifier = event.ctrlKey || event.metaKey;
    if (modifier !== ctrlHeld) setCtrlHeld(modifier);
    const drag = dragRef.current;
    if (drag?.mode === 'pan') {
      const scroller = scrollRef.current;
      if (scroller) {
        scroller.scrollLeft = drag.scrollLeft - (event.clientX - drag.startX);
        scroller.scrollTop = drag.scrollTop - (event.clientY - drag.startY);
      }
      return;
    }
    if (!drag) return;
    const point = pointFromEvent(event);
    if (!point) return;
    if (drag.mode === 'draw') {
      setDraft(boxFromCorners(activeLabel, drag.startX, drag.startY, point.x, point.y));
    } else if (drag.mode === 'move') {
      setBoxes((current) => current.map((box) => (box.id === drag.id
        ? {
          ...box,
          cx: clamp(point.x - drag.offsetX, box.w / 2, 1 - box.w / 2),
          cy: clamp(point.y - drag.offsetY, box.h / 2, 1 - box.h / 2),
        }
        : box)));
    } else {
      setBoxes((current) => current.map((box) => {
        if (box.id !== drag.id) return box;
        const resized = boxFromCorners(box.label, drag.anchorX, drag.anchorY, point.x, point.y);
        if (resized.w < MIN_SIZE || resized.h < MIN_SIZE) return box;
        return { ...resized, id: box.id };
      }));
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    dragRef.current = null;
    setPanning(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
    if (drag?.mode === 'draw') {
      const point = pointFromEvent(event);
      const drawn = point ? boxFromCorners(activeLabel, drag.startX, drag.startY, point.x, point.y) : draft;
      if (drawn && drawn.w >= MIN_SIZE && drawn.h >= MIN_SIZE) {
        const box = { ...drawn, label: activeLabel, id: newId() };
        setBoxes((current) => [...current, box]);
        setSelectedId(box.id);
      }
      setDraft(null);
    }
  };

  const save = async () => {
    if (!onSave || !natural) return;
    if (!confirmComplete) {
      setError('Centang dulu pernyataan bahwa semua simbol sudah dikotakkan.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await onSave({
        // eslint-disable-next-line @typescript-eslint/no-unused-vars -- id lokal sengaja dibuang sebelum disimpan
        boxes: boxes.map(({ id: _id, ...box }) => clampBox(box)),
        width: natural.width,
        height: natural.height,
      });
    } catch (err) {
      setError(friendlyDatasetError(err instanceof Error ? err.message : 'Gagal menyimpan.'));
    } finally {
      setSaving(false);
    }
  };

  const counts = countByLabel(boxes);

  return (
    <Modal open={open} onClose={() => { if (!saving) onClose(); }} title={title} subtitle={subtitle} maxWidth="max-w-6xl">
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_260px]">
        <div className="min-w-0">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-slate-500">
              {readOnly
                ? 'Pratinjau kotak label. Ctrl + scroll untuk zoom, Ctrl + tarik untuk menggeser gambar.'
                : 'Tarik di area kosong untuk membuat kotak. Klik kotak untuk memilih, geser untuk memindah, tarik titik pojok kanan bawah untuk mengubah ukuran. Ctrl + scroll untuk zoom, Ctrl + tarik untuk menggeser gambar.'}
            </p>
            <div className="inline-flex items-center rounded-full border border-slate-200 bg-white">
              <button type="button" title="Perkecil (Ctrl + scroll)" disabled={zoom <= MIN_ZOOM} onClick={() => zoomAt(zoom / 1.5)} className="rounded-l-full px-2.5 py-1.5 text-slate-600 hover:bg-slate-100 disabled:opacity-40"><ZoomOut className="h-4 w-4" /></button>
              <button type="button" title="Ukuran awal" onClick={() => zoomAt(1)} className="min-w-[3.25rem] px-1 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100">{Math.round(zoom * 100)}%</button>
              <button type="button" title="Perbesar (Ctrl + scroll)" disabled={zoom >= MAX_ZOOM} onClick={() => zoomAt(zoom * 1.5)} className="rounded-r-full px-2.5 py-1.5 text-slate-600 hover:bg-slate-100 disabled:opacity-40"><ZoomIn className="h-4 w-4" /></button>
            </div>
          </div>
          <div ref={scrollRef} className="max-h-[62vh] overflow-auto overscroll-contain rounded-xl border border-slate-200 bg-slate-100">
            {imageSrc ? (
              <div
                ref={surfaceRef}
                className="relative select-none touch-none"
                style={{ width: `${zoom * 100}%`, cursor: panning ? 'grabbing' : ctrlHeld ? 'grab' : readOnly ? 'default' : DRAW_CURSOR }}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
              >
                <img
                  src={imageSrc}
                  alt="Gambar dataset"
                  draggable={false}
                  className="block h-auto w-full"
                  onLoad={(event) => setNatural({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
                />
                {boxes.map((box) => {
                  const color = LABEL_COLORS[box.label];
                  const isSelected = box.id === selectedId;
                  return (
                    <div
                      key={box.id}
                      data-box-id={box.id}
                      title={box.label}
                      className={`absolute ${readOnly || ctrlHeld || panning ? '' : 'cursor-move'}`}
                      style={{
                        left: `${(box.cx - box.w / 2) * 100}%`,
                        top: `${(box.cy - box.h / 2) * 100}%`,
                        width: `${box.w * 100}%`,
                        height: `${box.h * 100}%`,
                        border: `${isSelected ? 3 : 2}px solid ${color.border}`,
                        background: color.fill,
                        boxShadow: isSelected ? '0 0 0 2px #fff' : undefined,
                      }}
                    >
                      {isSelected && (
                        <span className="pointer-events-none absolute -top-5 left-0 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-semibold text-white" style={{ background: color.border }}>{box.label}</span>
                      )}
                      {isSelected && !readOnly && (
                        <span
                          data-handle={box.id}
                          className={`absolute -bottom-1.5 -right-1.5 h-3 w-3 rounded-sm border-2 border-white ${ctrlHeld || panning ? '' : 'cursor-nwse-resize'}`}
                          style={{ background: color.border }}
                        />
                      )}
                    </div>
                  );
                })}
                {draft && (
                  <div
                    className="pointer-events-none absolute border-2 border-dashed"
                    style={{
                      left: `${(draft.cx - draft.w / 2) * 100}%`,
                      top: `${(draft.cy - draft.h / 2) * 100}%`,
                      width: `${draft.w * 100}%`,
                      height: `${draft.h * 100}%`,
                      borderColor: LABEL_COLORS[activeLabel].border,
                    }}
                  />
                )}
              </div>
            ) : (
              <div className="flex min-h-[300px] flex-col items-center justify-center gap-2 p-6 text-sm text-slate-500">
                {imageError ? <span className="text-rose-600">{imageError}</span> : <><Loader2 className="h-6 w-6 animate-spin text-sky-500" /> Memuat gambar...</>}
              </div>
            )}
          </div>
        </div>

        <aside className="space-y-4">
          <div>
            <p className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-500">{selected ? 'Label kotak terpilih' : 'Label kotak baru'}</p>
            <div className="grid gap-1.5">
              {DATASET_LABELS.map((label, index) => {
                const active = (selected?.label ?? activeLabel) === label;
                return (
                  <button
                    key={label}
                    type="button"
                    disabled={readOnly}
                    onClick={() => chooseLabel(label)}
                    className={`flex items-center justify-between rounded-lg border px-3 py-2 text-left text-sm transition-colors ${active ? 'border-slate-900 bg-slate-900 text-white' : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'} disabled:cursor-default`}
                  >
                    <span className="flex items-center gap-2"><span className="h-3 w-3 rounded-sm" style={{ background: LABEL_COLORS[label].border }} />{label}</span>
                    <span className={`text-xs ${active ? 'text-slate-300' : 'text-slate-400'}`}>{readOnly ? counts[index].count : `${index + 1}`}</span>
                  </button>
                );
              })}
            </div>
            {!readOnly && <p className="mt-1.5 text-[11px] text-slate-400">Tombol 1-4 untuk ganti label, Delete untuk hapus kotak.</p>}
          </div>

          {selected && !readOnly && (
            <button type="button" onClick={removeSelected} className="flex w-full items-center justify-center gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm font-medium text-rose-700 hover:bg-rose-100">
              <Trash2 className="h-4 w-4" /> Hapus kotak terpilih
            </button>
          )}

          <div className="rounded-xl bg-slate-50 p-3 text-sm">
            <p className="font-semibold text-slate-800">{boxes.length} kotak</p>
            <ul className="mt-1 space-y-0.5 text-xs text-slate-600">
              {counts.map(({ label, count }) => <li key={label} className="flex justify-between"><span>{label}</span><span>{count}</span></li>)}
            </ul>
            {skippedCount > 0 && (
              <p className="mt-2 text-xs text-amber-700">{skippedCount} hasil deteksi berkelas di luar 4 kelas standar tidak dimasukkan. Kotakkan ulang bila simbolnya termasuk salah satu kelas di atas.</p>
            )}
          </div>

          {!readOnly && (
            <div className="space-y-3 text-sm">
              <label className="flex items-start gap-2">
                <input type="checkbox" className="mt-1" checked={confirmComplete} onChange={(event) => setConfirmComplete(event.target.checked)} />
                <span className="text-slate-700"><b>Semua simbol</b> saklar, stop kontak, dan titik lampu di gambar ini sudah dikotakkan dengan label yang benar.</span>
              </label>
              <p className="text-[11px] leading-relaxed text-slate-500">Wajib lengkap: simbol yang tidak dikotakkan akan dipelajari model sebagai "bukan simbol", sehingga model malah makin sulit mendeteksinya.</p>
              {error && <div className="rounded-lg bg-rose-50 px-3 py-2 text-xs text-rose-700" role="alert">{error}</div>}
              <div className="flex gap-2">
                <button type="button" className="btn-secondary flex-1 justify-center" disabled={saving} onClick={onClose}>Batal</button>
                <button type="button" className="btn-primary flex-1 justify-center" disabled={saving || !natural || !onSave} onClick={() => void save()}>
                  {saving && <Loader2 className="h-4 w-4 animate-spin" />} {saveLabel}
                </button>
              </div>
            </div>
          )}
          {readOnly && <button type="button" className="btn-secondary w-full justify-center" onClick={onClose}>Tutup</button>}
        </aside>
      </div>
    </Modal>
  );
}
