import { useEffect, useState } from 'react';
import { supabase } from './supabase';
import type { Floor } from '../types';

/**
 * Gambar denah ruangan disimpan di Supabase Storage (bucket privat "project-images"),
 * bukan sebagai teks base64 di dalam data proyek. Di data proyek cukup tersimpan
 * referensi "storage:<user_id>/<nama-file>", sehingga data proyek tetap kecil dan
 * cepat disimpan maupun dibuka. Gambar base64 lama tetap bisa ditampilkan dan
 * otomatis dipindah ke Storage pada penyimpanan berikutnya.
 */
export const PROJECT_IMAGE_BUCKET = 'project-images';
const REF_PREFIX = 'storage:';
const SIGNED_URL_SECONDS = 6 * 60 * 60;
const SIGNED_URL_REUSE_MS = (SIGNED_URL_SECONDS - 10 * 60) * 1000;

export const isStoredImageRef = (value?: string | null): value is string =>
  typeof value === 'string' && value.startsWith(REF_PREFIX);

const isInlineImage = (value?: string | null): value is string =>
  typeof value === 'string' && value.startsWith('data:image/');

export const hasInlineImages = (floors: Floor[] | undefined) =>
  (floors ?? []).some((floor) => floor.rooms.some((room) => isInlineImage(room.detectionImage)));

// Gambar base64 yang sudah/sedang diunggah, agar autosave berikutnya tidak mengunggah ulang
const uploadedRefs = new Map<string, string>();
const pendingUploads = new Map<string, Promise<string | null>>();

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/bmp': 'bmp',
};

export function dataUrlToBlob(dataUrl: string): Blob | null {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.*)$/is.exec(dataUrl);
  if (!match) return null;
  try {
    const binary = atob(match[2]);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: match[1].toLowerCase() });
  } catch {
    return null;
  }
}

async function uploadInlineImage(dataUrl: string, userId: string): Promise<string | null> {
  const blob = dataUrlToBlob(dataUrl);
  if (!blob) return null;
  const ext = EXTENSIONS[blob.type] ?? 'jpg';
  const path = `${userId}/${crypto.randomUUID()}.${ext}`;
  const { error } = await supabase.storage
    .from(PROJECT_IMAGE_BUCKET)
    .upload(path, blob, { contentType: blob.type, upsert: false, cacheControl: '31536000' });
  if (error) return null;
  return `${REF_PREFIX}${path}`;
}

function getImageRef(dataUrl: string, userId: string): Promise<string | null> {
  const done = uploadedRefs.get(dataUrl);
  if (done) return Promise.resolve(done);
  const pending = pendingUploads.get(dataUrl);
  if (pending) return pending;
  const task = uploadInlineImage(dataUrl, userId)
    .then((ref) => {
      if (ref) uploadedRefs.set(dataUrl, ref);
      return ref;
    })
    .finally(() => pendingUploads.delete(dataUrl));
  pendingUploads.set(dataUrl, task);
  return task;
}

/**
 * Ganti gambar base64 pada semua ruangan dengan referensi Storage sebelum disimpan.
 * Bila unggahan gagal (mis. koneksi putus), gambar base64 tetap disimpan apa adanya
 * agar tidak ada data yang hilang; percobaan diulang pada penyimpanan berikutnya.
 */
export async function externalizeFloorImages(floors: Floor[], userId: string): Promise<Floor[]> {
  if (!hasInlineImages(floors)) return floors;
  return Promise.all(floors.map(async (floor) => ({
    ...floor,
    rooms: await Promise.all(floor.rooms.map(async (room) => {
      if (!isInlineImage(room.detectionImage)) return room;
      const ref = await getImageRef(room.detectionImage, userId);
      return ref ? { ...room, detectionImage: ref } : room;
    })),
  })));
}

/** Ambil berkas gambar denah (base64 lama atau dari Storage) sebagai Blob. */
export async function getProjectImageBlob(value: string): Promise<Blob | null> {
  if (value.startsWith('data:image/')) return dataUrlToBlob(value);
  if (!value.startsWith(REF_PREFIX)) return null;
  const { data, error } = await supabase.storage.from(PROJECT_IMAGE_BUCKET).download(value.slice(REF_PREFIX.length));
  if (error || !data) return null;
  return data;
}

const signedUrls = new Map<string, { url: string; expiresAt: number }>();

async function resolveStoredImage(ref: string): Promise<string | null> {
  const cached = signedUrls.get(ref);
  if (cached && cached.expiresAt > Date.now()) return cached.url;
  const { data, error } = await supabase.storage
    .from(PROJECT_IMAGE_BUCKET)
    .createSignedUrl(ref.slice(REF_PREFIX.length), SIGNED_URL_SECONDS);
  if (error || !data?.signedUrl) return null;
  signedUrls.set(ref, { url: data.signedUrl, expiresAt: Date.now() + SIGNED_URL_REUSE_MS });
  return data.signedUrl;
}

/**
 * Alamat gambar yang bisa dipakai di <img>. Base64 lama dikembalikan apa adanya;
 * referensi Storage diubah menjadi URL bertanda tangan. Selama masih dimuat
 * (atau gagal), nilainya undefined dan status memberi tahu keadaannya.
 */
export function useProjectImageSrc(value?: string): { src: string | undefined; status: 'none' | 'loading' | 'ready' | 'error' } {
  const [resolved, setResolved] = useState<{ ref: string; url: string | null } | null>(null);

  useEffect(() => {
    if (!isStoredImageRef(value)) return;
    let cancelled = false;
    void resolveStoredImage(value).then((url) => {
      if (!cancelled) setResolved({ ref: value, url });
    });
    return () => { cancelled = true; };
  }, [value]);

  if (!value) return { src: undefined, status: 'none' };
  if (!isStoredImageRef(value)) return { src: value, status: 'ready' };
  if (resolved?.ref !== value) return { src: undefined, status: 'loading' };
  return resolved.url ? { src: resolved.url, status: 'ready' } : { src: undefined, status: 'error' };
}
