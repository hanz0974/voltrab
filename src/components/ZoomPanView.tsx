import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Maximize2, ZoomIn, ZoomOut } from "lucide-react";

const MIN_ZOOM = 1;
const MAX_ZOOM = 8;
const BUTTON_STEP = 1.25;
const DRAG_THRESHOLD = 3; // px; geser lebih dari ini dianggap menggeser gambar, bukan klik

interface View {
  scale: number;
  x: number;
  y: number;
}

/** Area dalam persen (0-100) terhadap ukuran gambar, sama seperti bbox hasil deteksi. */
export interface ZoomArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ZoomPanHandle {
  /** Saat diperbesar, geser tampilan agar area ini berada di tengah. */
  focusArea: (area: ZoomArea) => void;
  reset: () => void;
}

interface ZoomPanViewProps {
  children: ReactNode;
  className?: string;
  /** Klik pada area kosong (bukan pada kotak deteksi). */
  onBackgroundClick?: () => void;
  /** Tampilan dikembalikan ke 100% setiap nilai ini berubah (mis. gambar baru). */
  resetKey?: unknown;
}

const clampNumber = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/**
 * Pembungkus gambar yang bisa diperbesar/diperkecil (tombol dan scroll wheel) dan digeser
 * dengan menahan Ctrl (atau Cmd di Mac) sambil menyeret. Di layar sentuh, gambar yang sedang
 * diperbesar bisa digeser dengan satu jari. Isi diberi variabel CSS --zoom agar elemen di
 * dalamnya (mis. garis kotak deteksi) bisa menjaga ketebalannya.
 */
export const ZoomPanView = forwardRef<ZoomPanHandle, ZoomPanViewProps>(function ZoomPanView(
  { children, className = "", onBackgroundClick, resetKey },
  ref,
) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>({ scale: 1, x: 0, y: 0 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const [ctrlHeld, setCtrlHeld] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
    withModifier: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);

  /** Batasi skala dan posisi agar gambar tidak bisa digeser keluar dari bingkai. */
  const clamp = useCallback((next: View): View => {
    const scale = clampNumber(next.scale, MIN_ZOOM, MAX_ZOOM);
    const el = viewportRef.current;
    if (!el) return { scale, x: next.x, y: next.y };
    const width = el.clientWidth;
    const height = el.clientHeight;
    return {
      scale,
      x: clampNumber(next.x, width - width * scale, 0),
      y: clampNumber(next.y, height - height * scale, 0),
    };
  }, []);

  /** Perbesar/perkecil dengan titik (px, py) pada bingkai tetap di tempatnya. */
  const zoomAt = useCallback((factor: number, px?: number, py?: number) => {
    const el = viewportRef.current;
    if (!el) return;
    const current = viewRef.current;
    const anchorX = px ?? el.clientWidth / 2;
    const anchorY = py ?? el.clientHeight / 2;
    const scale = clampNumber(current.scale * factor, MIN_ZOOM, MAX_ZOOM);
    const ratio = scale / current.scale;
    setView(clamp({
      scale,
      x: anchorX - (anchorX - current.x) * ratio,
      y: anchorY - (anchorY - current.y) * ratio,
    }));
  }, [clamp]);

  const reset = useCallback(() => setView({ scale: 1, x: 0, y: 0 }), []);

  useImperativeHandle(ref, () => ({
    reset,
    focusArea: (area) => {
      const el = viewportRef.current;
      const current = viewRef.current;
      if (!el || current.scale <= MIN_ZOOM) return;
      const centerX = ((area.x + area.width / 2) / 100) * el.clientWidth;
      const centerY = ((area.y + area.height / 2) / 100) * el.clientHeight;
      setView(clamp({
        scale: current.scale,
        x: el.clientWidth / 2 - centerX * current.scale,
        y: el.clientHeight / 2 - centerY * current.scale,
      }));
    },
  }), [clamp, reset]);

  useEffect(() => { reset(); }, [resetKey, reset]);

  // Scroll wheel: listener non-passive agar halaman/modal tidak ikut ter-scroll
  // (dan Ctrl + scroll tidak memperbesar seluruh halaman browser).
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      const delta = event.deltaMode === 1 ? event.deltaY * 33 : event.deltaY;
      zoomAt(Math.exp(-delta * 0.0015), event.clientX - rect.left, event.clientY - rect.top);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  // Lacak tombol Ctrl/Cmd untuk menampilkan kursor "tangan"
  useEffect(() => {
    const update = (event: KeyboardEvent) => setCtrlHeld(event.ctrlKey || event.metaKey);
    const clear = () => setCtrlHeld(false);
    window.addEventListener("keydown", update);
    window.addEventListener("keyup", update);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("keydown", update);
      window.removeEventListener("keyup", update);
      window.removeEventListener("blur", clear);
    };
  }, []);

  // Ukuran bingkai berubah (mis. jendela diperkecil): posisi disesuaikan lagi
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setView((current) => clamp(current)));
    observer.observe(el);
    return () => observer.disconnect();
  }, [clamp]);

  const zoomPercent = Math.round(view.scale * 100);
  const canPanTouch = view.scale > MIN_ZOOM;
  const cursorClass = dragging
    ? "cursor-grabbing [&_*]:!cursor-grabbing"
    : ctrlHeld
      ? "cursor-grab [&_*]:!cursor-grab"
      : "";

  return (
    <div>
      <div
        ref={viewportRef}
        className={`relative overflow-hidden select-none ${cursorClass} ${className}`}
        style={{ touchAction: canPanTouch ? "none" : "pan-y" }}
        onPointerDown={(event) => {
          const withModifier = event.ctrlKey || event.metaKey;
          const touchPan = event.pointerType === "touch" && viewRef.current.scale > MIN_ZOOM;
          if (!(withModifier && event.button === 0) && !touchPan) return;
          if (withModifier) {
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
          }
          dragRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            originX: viewRef.current.x,
            originY: viewRef.current.y,
            moved: false,
            withModifier,
          };
          if (withModifier) setDragging(true);
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (!drag || drag.pointerId !== event.pointerId) return;
          const dx = event.clientX - drag.startX;
          const dy = event.clientY - drag.startY;
          if (!drag.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
          if (!drag.moved) {
            // Sentuhan baru di-capture setelah benar-benar digeser, agar ketukan biasa tetap mengenai kotak deteksi
            drag.moved = true;
            if (!event.currentTarget.hasPointerCapture(event.pointerId)) {
              event.currentTarget.setPointerCapture(event.pointerId);
            }
            setDragging(true);
          }
          setView(clamp({ scale: viewRef.current.scale, x: drag.originX + dx, y: drag.originY + dy }));
        }}
        onPointerUp={(event) => {
          const drag = dragRef.current;
          if (!drag || drag.pointerId !== event.pointerId) return;
          // Ctrl + klik tidak memilih kotak deteksi; ketukan tanpa geser di layar sentuh tetap memilih
          suppressClickRef.current = drag.withModifier || drag.moved;
          dragRef.current = null;
          setDragging(false);
        }}
        onPointerCancel={() => {
          dragRef.current = null;
          setDragging(false);
        }}
        onClickCapture={(event) => {
          if (!suppressClickRef.current) return;
          suppressClickRef.current = false;
          event.stopPropagation();
          event.preventDefault();
        }}
        onScroll={(event) => {
          // Bingkai tidak boleh ter-scroll (mis. oleh scrollIntoView); posisi diatur lewat transform
          event.currentTarget.scrollTop = 0;
          event.currentTarget.scrollLeft = 0;
        }}
        onContextMenu={(event) => {
          // Ctrl + klik di Mac membuka menu konteks
          if (event.ctrlKey) event.preventDefault();
        }}
      >
        <div
          className="origin-top-left"
          style={{
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
            transition: dragging ? "none" : "transform 80ms ease-out",
            "--zoom": view.scale,
          } as CSSProperties}
          onClick={(event) => {
            if (event.target === event.currentTarget) onBackgroundClick?.();
          }}
        >
          {children}
        </div>
      </div>

      {/* Kontrol zoom diletakkan di bawah gambar agar tidak menutupi denah */}
      <div className="mt-2 flex items-center justify-between gap-3">
        <p className="min-w-0 text-[11px] leading-snug text-slate-500">
          Scroll atau tombol +/− untuk zoom · tahan Ctrl lalu seret untuk menggeser gambar
        </p>
        <div className="flex shrink-0 items-center gap-0.5 rounded-lg bg-white p-0.5 ring-1 ring-slate-200">
          <button
            type="button"
            className="grid h-7 w-7 place-items-center rounded-md text-slate-600 hover:bg-slate-100 disabled:opacity-40"
            onClick={() => zoomAt(1 / BUTTON_STEP)}
            disabled={view.scale <= MIN_ZOOM}
            aria-label="Perkecil"
            title="Perkecil"
          >
            <ZoomOut className="h-4 w-4" />
          </button>
          <button
            type="button"
            className="min-w-[3rem] rounded-md px-1 text-xs font-semibold tabular-nums text-slate-700 hover:bg-slate-100"
            onClick={reset}
            title="Kembali ke 100%"
          >
            {zoomPercent}%
          </button>
          <button
            type="button"
            className="grid h-7 w-7 place-items-center rounded-md text-slate-600 hover:bg-slate-100 disabled:opacity-40"
            onClick={() => zoomAt(BUTTON_STEP)}
            disabled={view.scale >= MAX_ZOOM}
            aria-label="Perbesar"
            title="Perbesar"
          >
            <ZoomIn className="h-4 w-4" />
          </button>
          <button
            type="button"
            className="grid h-7 w-7 place-items-center rounded-md text-slate-600 hover:bg-slate-100 disabled:opacity-40"
            onClick={reset}
            disabled={view.scale <= MIN_ZOOM}
            aria-label="Tampilkan seluruh gambar"
            title="Tampilkan seluruh gambar"
          >
            <Maximize2 className="h-4 w-4" />
          </button>
        </div>
      </div>
    </div>
  );
});
