import { supabase } from './supabase';
import type { DetectionResult } from '../types';

/**
 * Dataset training milik user. Setiap gambar disimpan di bucket privat "training-images"
 * (folder <user_id>/) dan kotaknya di tabel dataset_items dalam format YOLO ternormalisasi:
 * cx, cy, w, h bernilai 0..1 terhadap lebar/tinggi gambar.
 */
export const DATASET_LABELS = ['saklar ganda', 'saklar tunggal', 'stop kontak', 'titik lampu'] as const;
export type DatasetLabel = (typeof DATASET_LABELS)[number];
export const MIN_VERSION_IMAGES = 5;
export const TRAINING_BUCKET = 'training-images';

export const LABEL_COLORS: Record<DatasetLabel, { border: string; fill: string; chip: string }> = {
  'saklar ganda': { border: '#7c3aed', fill: 'rgba(124,58,237,0.14)', chip: 'bg-violet-100 text-violet-800' },
  'saklar tunggal': { border: '#0284c7', fill: 'rgba(2,132,199,0.14)', chip: 'bg-sky-100 text-sky-800' },
  'stop kontak': { border: '#ea580c', fill: 'rgba(234,88,12,0.14)', chip: 'bg-orange-100 text-orange-800' },
  'titik lampu': { border: '#16a34a', fill: 'rgba(22,163,74,0.14)', chip: 'bg-green-100 text-green-800' },
};

export interface DatasetBox {
  label: DatasetLabel;
  cx: number;
  cy: number;
  w: number;
  h: number;
}

export interface DatasetItem {
  id: string;
  user_id: string;
  image_path: string;
  width: number;
  height: number;
  boxes: DatasetBox[];
  project_name: string | null;
  floor_name: string | null;
  room_name: string | null;
  created_at: string;
}

export interface DatasetVersion {
  id: string;
  target: 'pribadi';
  name: string;
  split: { train: string[]; val: string[]; test: string[] };
  class_names: string[];
  image_count: number;
  box_count: number;
  created_at: string;
}

export const DATASET_ITEM_COLUMNS = 'id, user_id, image_path, width, height, boxes, project_name, floor_name, room_name, created_at';

const normalizeLabel = (value: string) => value.replace(/[\s_-]+/g, ' ').trim().toLowerCase();

export const toDatasetLabel = (value: string): DatasetLabel | null => {
  const normalized = normalizeLabel(value);
  return (DATASET_LABELS as readonly string[]).includes(normalized) ? (normalized as DatasetLabel) : null;
};

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** Rapikan kotak agar selalu berada di dalam gambar (syarat label YOLO). */
export function clampBox(box: DatasetBox): DatasetBox {
  const x1 = clamp01(box.cx - box.w / 2);
  const y1 = clamp01(box.cy - box.h / 2);
  const x2 = clamp01(box.cx + box.w / 2);
  const y2 = clamp01(box.cy + box.h / 2);
  const round = (value: number) => Math.round(value * 1e6) / 1e6;
  return { label: box.label, cx: round((x1 + x2) / 2), cy: round((y1 + y2) / 2), w: round(x2 - x1), h: round(y2 - y1) };
}

/**
 * Hasil deteksi (persen, pojok kiri atas) menjadi kotak dataset. Kelas di luar 4 kelas
 * standar tidak bisa dipakai training model ini, jadi dilewati dan dihitung.
 */
export function detectionsToBoxes(detections: DetectionResult[]): { boxes: DatasetBox[]; skipped: number } {
  const boxes: DatasetBox[] = [];
  let skipped = 0;
  detections.forEach((detection) => {
    const label = toDatasetLabel(detection.label);
    if (!label) {
      skipped += 1;
      return;
    }
    const { x, y, width, height } = detection.bbox;
    const box = clampBox({ label, cx: (x + width / 2) / 100, cy: (y + height / 2) / 100, w: width / 100, h: height / 100 });
    if (box.w > 0 && box.h > 0) boxes.push(box);
  });
  return { boxes, skipped };
}

export const countByLabel = (boxes: DatasetBox[]) =>
  DATASET_LABELS.map((label) => ({ label, count: boxes.filter((box) => box.label === label).length }));

const ALLOWED_TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/** Bucket dataset hanya menerima JPG/PNG/WebP; format lain diubah ke JPG. */
async function ensureAllowedImage(blob: Blob): Promise<Blob> {
  if (ALLOWED_TYPES[blob.type]) return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Gambar tidak bisa diproses di browser ini.');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  return new Promise((resolve, reject) => {
    canvas.toBlob((result) => (result ? resolve(result) : reject(new Error('Gambar gagal diubah ke JPG.'))), 'image/jpeg', 0.92);
  });
}

async function currentUserId() {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.user) throw new Error('Sesi login tidak ditemukan. Silakan login ulang.');
  return session.user.id;
}

/** Simpan gambar + kotak sebagai item dataset baru milik user yang login. */
export async function createDatasetItem(params: {
  image: Blob;
  width: number;
  height: number;
  boxes: DatasetBox[];
  projectName?: string;
  floorName?: string;
  roomName?: string;
}): Promise<string> {
  const userId = await currentUserId();
  const blob = await ensureAllowedImage(params.image);
  const path = `${userId}/${crypto.randomUUID()}.${ALLOWED_TYPES[blob.type] ?? 'jpg'}`;
  const { error: uploadError } = await supabase.storage
    .from(TRAINING_BUCKET)
    .upload(path, blob, { contentType: blob.type || 'image/jpeg', upsert: false });
  if (uploadError) throw new Error(`Gambar gagal diunggah: ${uploadError.message}`);

  const { data, error } = await supabase
    .from('dataset_items')
    .insert({
      user_id: userId,
      image_path: path,
      width: params.width,
      height: params.height,
      boxes: params.boxes.map(clampBox),
      project_name: params.projectName?.trim() || null,
      floor_name: params.floorName?.trim() || null,
      room_name: params.roomName?.trim() || null,
    })
    .select('id')
    .single();
  if (error || !data) {
    await supabase.storage.from(TRAINING_BUCKET).remove([path]);
    throw new Error(`Data gagal disimpan: ${error?.message ?? 'tidak ada respons'}`);
  }
  return (data as { id: string }).id;
}

export async function updateDatasetItem(id: string, boxes: DatasetBox[]) {
  const { error } = await supabase
    .from('dataset_items')
    .update({ boxes: boxes.map(clampBox) })
    .eq('id', id);
  if (error) throw new Error(`Perubahan gagal disimpan: ${error.message}`);
}

export async function deleteDatasetItem(item: Pick<DatasetItem, 'id' | 'image_path'>) {
  const { error } = await supabase.from('dataset_items').delete().eq('id', item.id);
  if (error) throw new Error(`Gambar dataset gagal dihapus: ${error.message}`);
  await supabase.storage.from(TRAINING_BUCKET).remove([item.image_path]);
}

/** URL bertanda tangan untuk banyak gambar sekaligus (1 jam). */
export async function signTrainingImages(paths: string[]): Promise<Record<string, string>> {
  if (paths.length === 0) return {};
  const { data } = await supabase.storage.from(TRAINING_BUCKET).createSignedUrls(paths, 3600);
  const result: Record<string, string> = {};
  (data ?? []).forEach((entry) => {
    if (entry.path && entry.signedUrl) result[entry.path] = entry.signedUrl;
  });
  return result;
}

/** Pesan error database dibuat lebih mudah dipahami. */
export function friendlyDatasetError(message: string) {
  if (message.includes('dataset_items_boxes_valid')) return 'Ada kotak yang keluar dari gambar atau kelasnya tidak dikenal. Periksa kembali kotaknya.';
  return message;
}
