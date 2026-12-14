import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, Brain, CheckCircle2, Clock, Loader2, Lock, RefreshCw, Trash2, Upload, X,
} from 'lucide-react';
import { supabase } from '../lib/supabase';
import { apiActivateModel, apiUseDefaultModel, apiValidateModel } from '../lib/api';
import { Modal } from './Modal';

/** 4 kelas standar VoltRAB; kelas model user dipetakan ke salah satunya. */
const STANDARD_LABELS = ['saklar ganda', 'saklar tunggal', 'stop kontak', 'titik lampu'] as const;
const MAX_MODEL_MB = 150;
const UPLOAD_CANCELLED = 'Upload dibatalkan.';
const AUTO = '__auto__';
const IGNORE = '__ignore__';

interface DetectionModel {
  id: string;
  name: string;
  description: string | null;
  file_path: string | null;
  file_size: number | null;
  is_system: boolean;
  is_enabled: boolean;
  status: 'pending' | 'ready' | 'failed';
  status_message: string | null;
  class_names: string[] | null;
  input_size: number | null;
  source: 'upload' | 'training' | 'system';
  metrics: { map50?: number; map50_95?: number; base_map50_95?: number; test_map50_95?: number } | null;
  created_at: string;
}

type ClassMap = Record<string, Record<string, string | null>>;

const MODEL_COLUMNS = 'id, name, description, file_path, file_size, is_system, is_enabled, status, status_message, class_names, input_size, source, metrics, created_at';

const formatSize = (bytes: number | null) => (bytes ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : '-');
const normalize = (value: string) => value.replace(/[\s_-]+/g, ' ').trim().toLowerCase();
const autoLabel = (className: string) => {
  const normalized = normalize(className);
  return (STANDARD_LABELS as readonly string[]).includes(normalized) ? normalized : null;
};

/** Pesan error database dibuat lebih mudah dipahami. */
const friendlyError = (message: string) => {
  if (message.includes('belum lolos validasi')) return 'Model ini belum lolos validasi, jadi belum bisa diaktifkan.';
  return message;
};

// supabase-js tidak menyediakan progres unggah, sehingga berkas dikirim langsung ke
// REST API Supabase Storage memakai XMLHttpRequest agar progresnya dapat ditampilkan.
const uploadModelFile = (
  path: string,
  file: File,
  accessToken: string,
  onProgress: (loaded: number, total: number) => void,
  xhrRef: { current: XMLHttpRequest | null },
) =>
  new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhrRef.current = xhr;
    xhr.open('POST', `${import.meta.env.VITE_SUPABASE_URL}/storage/v1/object/yolo-models/${path}`);
    xhr.setRequestHeader('Authorization', `Bearer ${accessToken}`);
    xhr.setRequestHeader('apikey', import.meta.env.VITE_SUPABASE_ANON_KEY as string);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('x-upsert', 'false');
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded, event.total);
    };
    xhr.onload = () => {
      xhrRef.current = null;
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
        return;
      }
      let message = `Upload gagal (HTTP ${xhr.status})`;
      try {
        const body = JSON.parse(xhr.responseText);
        message = body.message || body.error || message;
      } catch {
        // respons bukan JSON
      }
      reject(new Error(message));
    };
    xhr.onerror = () => {
      xhrRef.current = null;
      reject(new Error('Koneksi terputus saat mengunggah model.'));
    };
    xhr.onabort = () => {
      xhrRef.current = null;
      reject(new Error(UPLOAD_CANCELLED));
    };
    xhr.send(file);
  });

function StatusBadge({ model }: { model: DetectionModel }) {
  if (model.status === 'ready') {
    return <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-semibold text-emerald-700"><CheckCircle2 className="h-3.5 w-3.5" /> Siap</span>;
  }
  if (model.status === 'failed') {
    return <span className="inline-flex items-center gap-1 rounded-full bg-rose-50 px-2 py-0.5 text-xs font-semibold text-rose-700"><AlertCircle className="h-3.5 w-3.5" /> Gagal validasi</span>;
  }
  return <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-semibold text-amber-700"><Clock className="h-3.5 w-3.5" /> Belum divalidasi</span>;
}

interface ModelsWorkspaceProps {
  userId: string;
}

/** Tab Model Deteksi: deteksi memakai satu model, yaitu model milik user yang diaktifkan atau model bawaan. */
export function ModelsWorkspace({ userId }: ModelsWorkspaceProps) {
  const [models, setModels] = useState<DetectionModel[]>([]);
  const [classMaps, setClassMaps] = useState<ClassMap>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [uploadName, setUploadName] = useState('');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [uploadStep, setUploadStep] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DetectionModel | null>(null);
  const xhrRef = useRef<XMLHttpRequest | null>(null);

  const systemModel = useMemo(() => models.find((model) => model.is_system) ?? null, [models]);
  const myModels = useMemo(() => models.filter((model) => !model.is_system), [models]);
  const activeModel = myModels.find((model) => model.is_enabled) ?? null;

  const loadModels = useCallback(async () => {
    setLoading(true);
    const { data, error: loadError } = await supabase
      .from('yolo_models')
      .select(MODEL_COLUMNS)
      .or(`is_system.eq.true,owner_id.eq.${userId}`)
      .order('is_system', { ascending: false })
      .order('created_at', { ascending: false });
    if (loadError) {
      setError(`Daftar model gagal dimuat: ${loadError.message}`);
      setLoading(false);
      return;
    }
    const list = (data ?? []) as DetectionModel[];
    setModels(list);
    const ids = list.filter((model) => !model.is_system).map((model) => model.id);
    if (ids.length) {
      const { data: maps } = await supabase.from('model_class_map').select('model_id, class_name, standard_label').in('model_id', ids);
      const next: ClassMap = {};
      (maps ?? []).forEach((row: { model_id: string; class_name: string; standard_label: string | null }) => {
        next[row.model_id] = { ...(next[row.model_id] ?? {}), [row.class_name]: row.standard_label };
      });
      setClassMaps(next);
    } else {
      setClassMaps({});
    }
    setError(null);
    setLoading(false);
  }, [userId]);

  useEffect(() => { void loadModels(); }, [loadModels]);

  const getToken = async () => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) throw new Error('Sesi login tidak ditemukan. Silakan login ulang.');
    return session.access_token;
  };

  const validateModel = async (model: Pick<DetectionModel, 'id' | 'name'>) => {
    setBusyId(model.id);
    setError(null);
    setNotice(null);
    try {
      const result = await apiValidateModel(model.id, await getToken());
      setNotice(result.status === 'ready'
        ? `Model "${model.name}" lolos validasi dan siap diaktifkan.`
        : `Model "${model.name}" gagal validasi: ${result.status_message}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Validasi model gagal.');
    } finally {
      setBusyId(null);
      await loadModels();
    }
  };

  /** Aktifkan model milik user: model lain dinonaktifkan dan model ini langsung dimuat ke memori server. */
  const activateModel = async (model: DetectionModel) => {
    setBusyId(model.id);
    setError(null);
    setNotice(null);
    try {
      const result = await apiActivateModel(model.id, await getToken());
      setNotice(`Model "${result.name}" aktif dan sudah dimuat di server (${result.load_seconds.toFixed(1)} detik). Model lain dinonaktifkan; deteksi berikutnya hanya memakai model ini.`);
    } catch (err) {
      setError(friendlyError(err instanceof Error ? err.message : 'Model gagal diaktifkan.'));
    } finally {
      setBusyId(null);
      await loadModels();
    }
  };

  /** Kembali ke model bawaan: semua model milik user dinonaktifkan. */
  const switchToDefaultModel = async () => {
    setBusyId('system');
    setError(null);
    setNotice(null);
    try {
      const result = await apiUseDefaultModel(await getToken());
      setNotice(`Deteksi kembali memakai model bawaan "${result.name}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal kembali ke model bawaan.');
    } finally {
      setBusyId(null);
      await loadModels();
    }
  };

  const setClassMapping = async (model: DetectionModel, className: string, value: string) => {
    setError(null);
    const result = value === AUTO
      ? await supabase.from('model_class_map').delete().eq('model_id', model.id).eq('class_name', className)
      : await supabase.from('model_class_map').upsert(
        { model_id: model.id, class_name: className, standard_label: value === IGNORE ? null : value, updated_at: new Date().toISOString() },
        { onConflict: 'model_id,class_name' },
      );
    if (result.error) {
      setError(`Pemetaan kelas gagal disimpan: ${result.error.message}`);
      return;
    }
    setClassMaps((current) => {
      const forModel = { ...(current[model.id] ?? {}) };
      if (value === AUTO) delete forModel[className];
      else forModel[className] = value === IGNORE ? null : value;
      return { ...current, [model.id]: forModel };
    });
  };

  const deleteModel = async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setBusyId(target.id);
    setError(null);
    const { error: deleteError } = await supabase.from('yolo_models').delete().eq('id', target.id);
    if (deleteError) {
      setError(`Model gagal dihapus: ${deleteError.message}`);
    } else if (target.file_path?.startsWith(`users/${userId}/`)) {
      // File di folder sendiri ikut dihapus; file model lama (folder models/) dibiarkan di storage
      await supabase.storage.from('yolo-models').remove([target.file_path]);
    }
    setDeleteTarget(null);
    setBusyId(null);
    await loadModels();
  };

  const resetUpload = () => {
    setUploadName('');
    setUploadFile(null);
    setUploadProgress(null);
    setUploadStep(null);
    setUploadError(null);
  };

  const closeUpload = () => {
    if (uploadProgress !== null) xhrRef.current?.abort();
    setUploadOpen(false);
    resetUpload();
  };

  const pickFile = (file: File | undefined) => {
    setUploadError(null);
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.onnx')) {
      setUploadError('File harus berformat .onnx (hasil export YOLOv8 Ultralytics).');
      return;
    }
    if (file.size > MAX_MODEL_MB * 1024 * 1024) {
      setUploadError(`Ukuran file maksimal ${MAX_MODEL_MB} MB.`);
      return;
    }
    setUploadFile(file);
    if (!uploadName.trim()) setUploadName(file.name.replace(/\.onnx$/i, ''));
  };

  const startUpload = async () => {
    if (!uploadFile) {
      setUploadError('Pilih file model .onnx dulu.');
      return;
    }
    const name = uploadName.trim() || uploadFile.name.replace(/\.onnx$/i, '');
    const path = `users/${userId}/${Date.now()}-${Math.random().toString(36).slice(2, 10)}.onnx`;
    setUploadError(null);
    setUploadProgress(0);
    setUploadStep('Mengunggah file model...');
    try {
      const token = await getToken();
      await uploadModelFile(path, uploadFile, token, (loaded, total) => setUploadProgress(Math.round((loaded / total) * 100)), xhrRef);
      setUploadStep('Menyimpan data model...');
      const { data: inserted, error: insertError } = await supabase
        .from('yolo_models')
        .insert({ name, file_path: path, file_size: uploadFile.size, owner_id: userId, uploaded_by: userId, is_active: false })
        .select('id, name')
        .single();
      if (insertError || !inserted) {
        await supabase.storage.from('yolo-models').remove([path]);
        throw new Error(insertError?.message || 'Data model gagal disimpan.');
      }
      setUploadStep('Memeriksa model...');
      setUploadOpen(false);
      resetUpload();
      await validateModel(inserted as { id: string; name: string });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Upload gagal.';
      if (message !== UPLOAD_CANCELLED) setUploadError(message);
      setUploadProgress(null);
      setUploadStep(null);
    }
  };

  const mappingValue = (model: DetectionModel, className: string) => {
    const map = classMaps[model.id] ?? {};
    if (!(className in map)) return AUTO;
    return map[className] ?? IGNORE;
  };

  return (
    <main className="components-workspace workspace-content-page">
      <div className="workspace-page-heading">
        <span className="workspace-kicker">DETEKSI SIMBOL</span>
        <h1>Model Deteksi</h1>
        <p>Deteksi memakai satu model dalam satu waktu. Model bawaan dipakai selama kamu belum mengaktifkan model milikmu; mengaktifkan satu model milikmu akan menggantikan model bawaan dan menonaktifkan model lain.</p>
      </div>
      <section className="manager-surface space-y-6">
        {error && <div className="rounded-xl bg-rose-50 px-4 py-3 text-sm text-rose-700" role="alert">{error}</div>}
        {notice && <div className="rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-700" role="status">{notice}</div>}

        {loading && models.length === 0 ? (
          <div className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> Memuat model...</div>
        ) : (
          <>
            <div>
              <h2 className="mb-3 text-sm font-bold uppercase tracking-wide text-slate-500">Model bawaan</h2>
              {systemModel ? (
                <article className="rounded-2xl border border-slate-200 bg-white p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex items-start gap-3">
                      <span className="grid h-10 w-10 place-items-center rounded-xl bg-sky-50 text-sky-700"><Brain className="h-5 w-5" /></span>
                      <div>
                        <h3 className="font-semibold text-slate-900">{systemModel.name}</h3>
                        <p className="text-xs text-slate-500">Ukuran input {systemModel.input_size ? `${systemModel.input_size}×${systemModel.input_size}` : '-'} · {systemModel.class_names?.length ?? 0} kelas</p>
                      </div>
                    </div>
                    {activeModel ? (
                      <button type="button" className="btn-secondary" disabled={busyId !== null} onClick={() => void switchToDefaultModel()}>
                        {busyId === 'system' ? <><Loader2 className="h-4 w-4 animate-spin" /> Memuat...</> : 'Pakai model bawaan'}
                      </button>
                    ) : (
                      <span className="inline-flex items-center gap-1 rounded-full bg-sky-50 px-2.5 py-1 text-xs font-semibold text-sky-700"><Lock className="h-3.5 w-3.5" /> Dipakai deteksi</span>
                    )}
                  </div>
                  {systemModel.class_names && (
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {systemModel.class_names.map((name) => <span key={name} className="rounded-lg bg-slate-50 px-2 py-1 text-xs text-slate-600">{name}</span>)}
                    </div>
                  )}
                </article>
              ) : (
                <p className="text-sm text-slate-500">Model bawaan belum tersedia.</p>
              )}
            </div>

            <div>
              <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
                {/* style display: aturan global ".manager-surface > div > div:first-child h2" menyembunyikan judul ini */}
                <h2 className="text-sm font-bold uppercase tracking-wide text-slate-500" style={{ display: 'block' }}>Model saya · {activeModel ? '1 aktif' : 'tidak ada yang aktif'}</h2>
                <div className="flex gap-2">
                  <button type="button" className="btn-secondary" onClick={() => void loadModels()} disabled={loading}><RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /> Muat ulang</button>
                  <button type="button" className="btn-primary" onClick={() => setUploadOpen(true)}><Upload className="h-4 w-4" /> Upload model</button>
                </div>
              </div>

              {myModels.length === 0 ? (
                <div className="rounded-2xl border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500">
                  Belum ada model milikmu. Upload file .onnx hasil export YOLOv8 (Ultralytics) untuk menambah kemampuan deteksi.
                </div>
              ) : (
                <ul className="space-y-3">
                  {myModels.map((model) => {
                    const busy = busyId === model.id;
                    return (
                      <li key={model.id} className="rounded-2xl border border-slate-200 bg-white p-4">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <h3 className="font-semibold text-slate-900">{model.name}</h3>
                              <StatusBadge model={model} />
                              {model.is_enabled && <span className="rounded-full bg-sky-50 px-2 py-0.5 text-xs font-semibold text-sky-700">Dipakai deteksi</span>}
                            </div>
                            <p className="mt-1 text-xs text-slate-500">
                              {model.source === 'training' ? 'Hasil training' : 'Upload'} · {formatSize(model.file_size)}
                              {model.input_size ? ` · input ${model.input_size}×${model.input_size}` : ''}
                              {model.class_names ? ` · ${model.class_names.length} kelas` : ''}
                              {model.metrics?.map50 !== undefined ? ` · mAP50 ${model.metrics.map50.toFixed(3)}` : ''}
                              {model.metrics?.map50_95 !== undefined ? ` · mAP50-95 ${model.metrics.map50_95.toFixed(3)}` : ''}
                              {model.metrics?.base_map50_95 !== undefined ? ` (model bawaan ${model.metrics.base_map50_95.toFixed(3)})` : ''}
                            </p>
                            {model.status === 'failed' && model.status_message && <p className="mt-1 text-xs text-rose-600">{model.status_message}</p>}
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            {busy && <Loader2 className="h-4 w-4 animate-spin text-slate-400" />}
                            {model.status !== 'ready' && (
                              <button type="button" className="btn-secondary" disabled={busy} onClick={() => void validateModel(model)}>Validasi</button>
                            )}
                            {model.status === 'ready' && (
                              <button
                                type="button"
                                className={model.is_enabled ? 'btn-secondary' : 'btn-primary'}
                                disabled={busyId !== null}
                                title={model.is_enabled ? 'Kembali memakai model bawaan' : activeModel ? `Menggantikan "${activeModel.name}"` : 'Menggantikan model bawaan'}
                                onClick={() => void (model.is_enabled ? switchToDefaultModel() : activateModel(model))}
                              >
                                {busy && !model.is_enabled ? 'Memuat ke server...' : model.is_enabled ? 'Nonaktifkan' : 'Aktifkan'}
                              </button>
                            )}
                            {model.class_names && (
                              <button type="button" className="btn-secondary" onClick={() => setExpandedId(expandedId === model.id ? null : model.id)}>
                                {expandedId === model.id ? 'Tutup kelas' : 'Atur kelas'}
                              </button>
                            )}
                            <button type="button" className="btn-secondary" disabled={busy} aria-label={`Hapus model ${model.name}`} onClick={() => setDeleteTarget(model)}><Trash2 className="h-4 w-4" /></button>
                          </div>
                        </div>

                        {expandedId === model.id && model.class_names && (
                          <div className="mt-4 rounded-xl bg-slate-50 p-3">
                            <p className="mb-2 text-xs text-slate-500">Hubungkan tiap kelas model ini ke kelas VoltRAB. "Otomatis" memakai kelas dengan nama sama, atau nama asli bila tidak ada yang sama.</p>
                            <div className="grid gap-2 sm:grid-cols-2">
                              {model.class_names.map((className) => {
                                const auto = autoLabel(className);
                                return (
                                  <label key={className} className="flex items-center justify-between gap-2 rounded-lg bg-white px-3 py-2 text-sm">
                                    <span className="truncate font-medium text-slate-700" title={className}>{className}</span>
                                    <select
                                      className="rounded-lg border border-slate-200 px-2 py-1 text-sm"
                                      value={mappingValue(model, className)}
                                      onChange={(event) => void setClassMapping(model, className, event.target.value)}
                                    >
                                      <option value={AUTO}>Otomatis ({auto ?? 'nama asli'})</option>
                                      {STANDARD_LABELS.map((label) => <option key={label} value={label}>{label}</option>)}
                                      <option value={IGNORE}>Abaikan</option>
                                    </select>
                                  </label>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </>
        )}
      </section>

      <Modal open={uploadOpen} onClose={closeUpload} title="Upload model" subtitle="File .onnx hasil export YOLOv8 (Ultralytics), maksimal 150 MB.">
        <div className="space-y-4">
          <label className="block text-sm">
            <span className="mb-1.5 block font-medium text-slate-700">Nama model</span>
            <input className="w-full rounded-xl border border-slate-200 px-3 py-2" value={uploadName} onChange={(event) => setUploadName(event.target.value)} placeholder="mis. Model panel MDP" disabled={uploadProgress !== null} />
          </label>
          <label className="block cursor-pointer rounded-2xl border-2 border-dashed border-slate-300 p-6 text-center text-sm text-slate-500 hover:border-sky-400">
            <input type="file" accept=".onnx" className="hidden" disabled={uploadProgress !== null} onChange={(event) => pickFile(event.target.files?.[0])} />
            {uploadFile ? <span className="font-medium text-slate-700">{uploadFile.name} · {formatSize(uploadFile.size)}</span> : 'Klik untuk memilih file .onnx'}
          </label>
          {uploadProgress !== null && (
            <div>
              <div className="mb-1 flex justify-between text-xs text-slate-500"><span>{uploadStep}</span><span>{uploadProgress}%</span></div>
              <div className="h-2 overflow-hidden rounded-full bg-slate-100"><div className="h-full bg-sky-500 transition-all" style={{ width: `${uploadProgress}%` }} /></div>
            </div>
          )}
          {uploadError && <div className="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700" role="alert">{uploadError}</div>}
          <p className="text-xs text-slate-500">Setelah diunggah, model diperiksa otomatis lalu masuk dalam keadaan nonaktif. Aktifkan sendiri bila sudah yakin.</p>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-secondary" onClick={closeUpload}><X className="h-4 w-4" /> {uploadProgress !== null ? 'Batalkan' : 'Tutup'}</button>
            <button type="button" className="btn-primary" disabled={!uploadFile || uploadProgress !== null} onClick={() => void startUpload()}>
              {uploadProgress !== null ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />} Upload
            </button>
          </div>
        </div>
      </Modal>

      <Modal open={deleteTarget !== null} onClose={() => setDeleteTarget(null)} title="Hapus model?" subtitle="Model tidak bisa dikembalikan setelah dihapus.">
        <p className="text-sm text-slate-600">Model <span className="font-semibold text-slate-900">{deleteTarget?.name}</span> akan dihapus dan tidak lagi dipakai deteksi.</p>
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={() => setDeleteTarget(null)}>Batal</button>
          <button type="button" className="inline-flex items-center gap-2 rounded-xl bg-rose-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-rose-700 disabled:opacity-60" disabled={busyId !== null} onClick={() => void deleteModel()}>
            <Trash2 className="h-4 w-4" /> Hapus
          </button>
        </div>
      </Modal>
    </main>
  );
}
