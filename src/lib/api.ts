/**
 * API client untuk komunikasi dengan backend FastAPI.
 * Digunakan hanya untuk endpoint deteksi YOLOv8.
 * Autentikasi & penyimpanan project menggunakan Supabase langsung dari frontend.
 */

// Same-origin by default so a single Cloudflare Tunnel can expose both the
// frontend and the FastAPI backend through Vite's /api proxy.
const API_URL = import.meta.env.VITE_API_URL || '/api';

/** Alamat API lengkap, untuk dipakai dari luar website (mis. Google Colab). */
export const apiPublicUrl = () => new URL(API_URL, window.location.origin).toString().replace(/\/$/, '');

/** Error dari backend yang membawa kode status HTTP, agar pemanggil dapat
 * membedakan kesalahan input pengguna (4xx) dari kegagalan server (5xx). */
export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export interface ApiDetectionItem {
  label: string;
  confidence: number;
  bbox: { x: number; y: number; width: number; height: number };
  matched_component_id?: string | null;
  /** Model yang menemukan objek ini (deteksi multi-model). */
  model_id?: string | null;
  model_name?: string | null;
}

export interface ApiDetectionModelInfo {
  id: string;
  name: string;
  is_system: boolean;
}

export interface ApiDetectionResponse {
  detections: ApiDetectionItem[];
  image_url: string | null;
  models_used?: ApiDetectionModelInfo[];
  warnings?: string[];
}

export interface ApiModelValidation {
  id: string;
  status: 'pending' | 'ready' | 'failed';
  status_message: string | null;
  class_names: string[] | null;
  input_size: number | null;
}

export async function apiDetectImage(file: File, token: string): Promise<ApiDetectionResponse> {
  const formData = new FormData();
  formData.append('file', file);

  const res = await fetch(`${API_URL}/detect`, {
    method: 'POST',
    body: formData,
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!res.ok) {
    let message = `Deteksi gagal (${res.status})`;
    try {
      const body = await res.json();
      message = body.detail || message;
    } catch {
      // not JSON
    }
    throw new ApiError(message, res.status);
  }

  return res.json() as Promise<ApiDetectionResponse>;
}

/** Minta backend memeriksa file ONNX milik user (bentuk input/output, nama kelas, percobaan deteksi). */
export async function apiValidateModel(modelId: string, token: string): Promise<ApiModelValidation> {
  const res = await fetch(`${API_URL}/models/${modelId}/validate`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
  });

  if (!res.ok) {
    let message = `Validasi model gagal (${res.status})`;
    try {
      const body = await res.json();
      message = body.detail || message;
    } catch {
      // not JSON
    }
    throw new ApiError(message, res.status);
  }

  return res.json() as Promise<ApiModelValidation>;
}

export interface ApiActiveModel {
  id: string;
  name: string;
  is_system: boolean;
  load_seconds: number;
}

async function postModelAction(path: string, token: string, fallback: string): Promise<ApiActiveModel> {
  const res = await fetch(`${API_URL}/models/${path}`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
  });

  if (!res.ok) {
    let message = `${fallback} (${res.status})`;
    try {
      const body = await res.json();
      message = body.detail || message;
    } catch {
      // not JSON
    }
    throw new ApiError(message, res.status);
  }

  return res.json() as Promise<ApiActiveModel>;
}

/** Aktifkan satu model milik user (model lain miliknya dinonaktifkan) dan muat ke memori server. */
export function apiActivateModel(modelId: string, token: string): Promise<ApiActiveModel> {
  return postModelAction(`${modelId}/activate`, token, 'Model gagal diaktifkan');
}

/** Kembali memakai model bawaan: semua model milik user dinonaktifkan. */
export function apiUseDefaultModel(token: string): Promise<ApiActiveModel> {
  return postModelAction('use-default', token, 'Gagal kembali ke model bawaan');
}

export interface ApiTrainingToken {
  token: string;
  expires_at: string;
  version_name: string;
}

/** Buat kode akses sekali pakai (24 jam) untuk training versi dataset di Google Colab. */
export async function apiCreateTrainingToken(versionId: string, token: string): Promise<ApiTrainingToken> {
  const res = await fetch(`${API_URL}/training/versions/${versionId}/token`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${token}`,
    },
  });

  if (!res.ok) {
    let message = `Kode akses gagal dibuat (${res.status})`;
    try {
      const body = await res.json();
      message = body.detail || message;
    } catch {
      // not JSON
    }
    throw new ApiError(message, res.status);
  }

  return res.json() as Promise<ApiTrainingToken>;
}
