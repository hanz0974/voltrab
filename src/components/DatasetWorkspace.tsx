import { useCallback, useEffect, useMemo, useState } from 'react';
import { Copy, Cpu, Database, ExternalLink, Layers, Loader2, Pencil, RefreshCw, Trash2 } from 'lucide-react';
import { supabase } from '../lib/supabase';
import { apiCreateTrainingToken, apiPublicUrl } from '../lib/api';
import {
  DATASET_ITEM_COLUMNS, LABEL_COLORS, MIN_VERSION_IMAGES, countByLabel, deleteDatasetItem,
  signTrainingImages, updateDatasetItem,
  type DatasetItem, type DatasetVersion,
} from '../lib/dataset';
import { DatasetAnnotator } from './DatasetAnnotator';
import { Modal } from './Modal';

type Tab = 'items' | 'versions';

const formatDate = (value: string) => new Date(value).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' });
// Nama model dipakai di perintah shell Colab, jadi karakter khusus dibuang
const safeShellText = (value: string) => value.replace(/[^\p{L}\p{N} ._()-]/gu, '').trim().slice(0, 80);

function colabCell(apiUrl: string, token: string, modelName: string) {
  return [
    '# VoltRAB - training model pribadi (pastikan Runtime > Change runtime type > T4 GPU)',
    '!pip -q install "ultralytics==8.4.178" onnx onnxslim onnxruntime',
    `!wget -q -O voltrab_train.py "${apiUrl}/training/script"`,
    `!python voltrab_train.py --api "${apiUrl}" --token "${token}" --name "${modelName}"`,
  ].join('\n');
}

const itemTitle = (item: DatasetItem) => [item.project_name, item.floor_name, item.room_name].filter(Boolean).join(' · ') || 'Tanpa keterangan';

function ItemCard({ item, src, actions }: { item: DatasetItem; src?: string; actions: React.ReactNode }) {
  return (
    <li className="overflow-hidden rounded-2xl border border-slate-200 bg-white">
      <div className="grid aspect-video place-items-center bg-slate-100">
        {src ? <img src={src} alt={itemTitle(item)} className="h-full w-full object-contain" loading="lazy" /> : <Loader2 className="h-5 w-5 animate-spin text-slate-400" />}
      </div>
      <div className="space-y-2 p-3">
        <p className="truncate text-sm font-semibold text-slate-900" title={itemTitle(item)}>{itemTitle(item)}</p>
        <div className="flex flex-wrap gap-1">
          {countByLabel(item.boxes).filter(({ count }) => count > 0).map(({ label, count }) => (
            <span key={label} className={`rounded-md px-1.5 py-0.5 text-[11px] font-medium ${LABEL_COLORS[label].chip}`}>{label} {count}</span>
          ))}
          {item.boxes.length === 0 && <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">Tanpa simbol</span>}
        </div>
        <p className="text-[11px] text-slate-400">{item.width}×{item.height} px · {formatDate(item.created_at)}</p>
        <div className="flex flex-wrap gap-2 pt-1">{actions}</div>
      </div>
    </li>
  );
}

interface DatasetWorkspaceProps {
  userId: string;
}

/** Menu Dataset: kumpulan gambar berlabel milik user dan versi dataset untuk training model pribadi. */
export function DatasetWorkspace({ userId }: DatasetWorkspaceProps) {
  const [tab, setTab] = useState<Tab>('items');
  const [items, setItems] = useState<DatasetItem[]>([]);
  const [versions, setVersions] = useState<DatasetVersion[]>([]);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ item: DatasetItem } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DatasetItem | null>(null);
  const [versionOpen, setVersionOpen] = useState(false);
  const [versionName, setVersionName] = useState('');
  const [versionError, setVersionError] = useState<string | null>(null);
  const [creatingVersion, setCreatingVersion] = useState(false);
  const [deleteVersion, setDeleteVersion] = useState<DatasetVersion | null>(null);
  const [colab, setColab] = useState<{ version: DatasetVersion; cell?: string; expiresAt?: string; error?: string; copied?: boolean } | null>(null);

  const signMissing = useCallback(async (list: DatasetItem[]) => {
    const signed = await signTrainingImages(list.map((item) => item.image_path));
    setUrls((current) => ({ ...current, ...signed }));
  }, []);

  const loadItems = useCallback(async () => {
    const { data, error: loadError } = await supabase
      .from('dataset_items')
      .select(DATASET_ITEM_COLUMNS)
      .eq('user_id', userId)
      .order('created_at', { ascending: false });
    if (loadError) throw new Error(`Dataset gagal dimuat: ${loadError.message}`);
    const list = (data ?? []) as DatasetItem[];
    setItems(list);
    void signMissing(list);
  }, [userId, signMissing]);

  const loadVersions = useCallback(async () => {
    const { data, error: loadError } = await supabase
      .from('dataset_versions')
      .select('id, target, name, split, class_names, image_count, box_count, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false });
    if (loadError) throw new Error(`Versi dataset gagal dimuat: ${loadError.message}`);
    setVersions((data ?? []) as DatasetVersion[]);
  }, [userId]);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      await Promise.all([loadItems(), loadVersions()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Data gagal dimuat.');
    } finally {
      setLoading(false);
    }
  }, [loadItems, loadVersions]);

  useEffect(() => { void reload(); }, [reload]);

  const totalBoxes = useMemo(() => items.reduce((sum, item) => sum + item.boxes.length, 0), [items]);
  const labelTotals = useMemo(() => countByLabel(items.flatMap((item) => item.boxes)), [items]);
  const readyForVersion = items.length >= MIN_VERSION_IMAGES;

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setBusyId(deleteTarget.id);
    setError(null);
    try {
      await deleteDatasetItem(deleteTarget);
      setNotice('Gambar dihapus dari dataset.');
      await loadItems();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menghapus.');
    } finally {
      setBusyId(null);
      setDeleteTarget(null);
    }
  };

  const openVersionModal = () => {
    setVersionName(`Versi ${versions.length + 1}`);
    setVersionError(null);
    setVersionOpen(true);
  };

  const createVersion = async () => {
    setCreatingVersion(true);
    setVersionError(null);
    const { error: rpcError } = await supabase.rpc('create_dataset_version', { p_name: versionName });
    setCreatingVersion(false);
    if (rpcError) {
      setVersionError(rpcError.message);
      return;
    }
    setVersionOpen(false);
    setNotice(`Versi "${versionName.trim()}" dibuat.`);
    setTab('versions');
    try {
      await loadVersions();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat ulang.');
    }
  };

  const confirmDeleteVersion = async () => {
    if (!deleteVersion) return;
    const { error: deleteError } = await supabase.from('dataset_versions').delete().eq('id', deleteVersion.id);
    if (deleteError) setError(`Versi gagal dihapus: ${deleteError.message}`);
    setDeleteVersion(null);
    try {
      await loadVersions();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal memuat ulang.');
    }
  };

  const startColab = async (version: DatasetVersion) => {
    setColab({ version });
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) throw new Error('Sesi login tidak ditemukan. Silakan login ulang.');
      const result = await apiCreateTrainingToken(version.id, session.access_token);
      const modelName = safeShellText(`${version.name} - model pribadi`) || 'Model pribadi';
      setColab({ version, cell: colabCell(apiPublicUrl(), result.token, modelName), expiresAt: result.expires_at });
    } catch (err) {
      setColab({ version, error: err instanceof Error ? err.message : 'Kode akses gagal dibuat.' });
    }
  };

  const copyCell = async () => {
    if (!colab?.cell) return;
    try {
      await navigator.clipboard.writeText(colab.cell);
      setColab({ ...colab, copied: true });
    } catch {
      setColab({ ...colab, error: 'Gagal menyalin otomatis. Blok teksnya lalu salin manual.' });
    }
  };

  const tabs: { id: Tab; label: string; icon: React.ReactNode }[] = [
    { id: 'items', label: `Gambar (${items.length})`, icon: <Database className="h-4 w-4" /> },
    { id: 'versions', label: `Versi & training (${versions.length})`, icon: <Layers className="h-4 w-4" /> },
  ];

  return (
    <main className="components-workspace workspace-content-page">
      <div className="workspace-page-heading">
        <span className="workspace-kicker">TRAINING MODEL</span>
        <h1>Dataset</h1>
        <p>Kumpulkan gambar denah yang sudah dikotakkan lengkap, lalu bekukan menjadi versi untuk melatih model milikmu sendiri.</p>
      </div>
      <section className="manager-surface space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap gap-2">
            {tabs.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`inline-flex items-center gap-2 rounded-full px-3.5 py-2 text-sm font-medium transition-colors ${tab === item.id ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}
              >
                {item.icon} {item.label}
              </button>
            ))}
          </div>
          <button type="button" className="btn-secondary" onClick={() => void reload()} disabled={loading}><RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /> Muat ulang</button>
        </div>

        {error && <div className="rounded-xl bg-rose-50 px-4 py-3 text-sm text-rose-700" role="alert">{error}</div>}
        {notice && <div className="rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-700" role="status">{notice}</div>}

        {tab === 'items' && (
          <>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
              {/* style display: aturan global ".manager-surface > div > div:first-child p" menyembunyikan teks kartu pertama */}
              <div className="rounded-2xl bg-slate-50 p-4 lg:col-span-1"><p className="text-xs text-slate-500" style={{ display: 'block' }}>Gambar</p><p className="text-2xl font-bold text-slate-900" style={{ display: 'block' }}>{items.length}</p></div>
              <div className="rounded-2xl bg-slate-50 p-4 lg:col-span-1"><p className="text-xs text-slate-500">Kotak</p><p className="text-2xl font-bold text-slate-900">{totalBoxes}</p></div>
              {labelTotals.map(({ label, count }) => (
                <div key={label} className="rounded-2xl bg-slate-50 p-4"><p className="flex items-center gap-1.5 text-xs text-slate-500"><span className="h-2.5 w-2.5 rounded-sm" style={{ background: LABEL_COLORS[label].border }} />{label}</p><p className="text-2xl font-bold text-slate-900">{count}</p></div>
              ))}
            </div>
            {!readyForVersion && (
              <p className="rounded-xl bg-sky-50 px-4 py-3 text-sm text-sky-800">
                Butuh minimal {MIN_VERSION_IMAGES} gambar untuk membuat versi dataset ({items.length}/{MIN_VERSION_IMAGES}). Tambahkan dari halaman Perhitungan RAB: buka ruangan yang sudah dideteksi, lalu klik <b>Simpan ke Dataset</b>.
              </p>
            )}
            {loading && items.length === 0 ? (
              <div className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> Memuat dataset...</div>
            ) : items.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500">Belum ada gambar di dataset.</div>
            ) : (
              <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
                {items.map((item) => (
                  <ItemCard
                    key={item.id}
                    item={item}
                    src={urls[item.image_path]}
                    actions={(
                      <>
                        <button type="button" className="btn-secondary" onClick={() => setEditing({ item })}><Pencil className="h-4 w-4" /> Edit kotak</button>
                        <button type="button" className="btn-secondary" disabled={busyId === item.id} aria-label="Hapus gambar" onClick={() => setDeleteTarget(item)}><Trash2 className="h-4 w-4" /></button>
                      </>
                    )}
                  />
                ))}
              </ul>
            )}
          </>
        )}

        {tab === 'versions' && (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-slate-50 p-4">
              <div className="text-sm text-slate-600">
                {/* style display: lihat catatan aturan global di atas */}
                <p className="font-semibold text-slate-900" style={{ display: 'block' }}>Bekukan dataset menjadi versi</p>
                <p style={{ display: 'block' }}>Data dibagi tetap: 80% latih, 10% validasi, 10% uji. Gambar yang diubah setelah ini tidak memengaruhi versi lama. Training berjalan gratis di Google Colab (GPU T4).</p>
              </div>
              <button type="button" className="btn-primary" disabled={!readyForVersion} onClick={openVersionModal}><Layers className="h-4 w-4" /> Buat versi</button>
            </div>
            {versions.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500">Belum ada versi dataset.</div>
            ) : (
              <ul className="space-y-3">
                {versions.map((version) => (
                  <li key={version.id} className="flex flex-wrap items-start justify-between gap-3 rounded-2xl border border-slate-200 bg-white p-4">
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="font-semibold text-slate-900">{version.name}</h3>
                        <span className="rounded-full bg-sky-50 px-2 py-0.5 text-xs font-semibold text-sky-700">Model pribadi</span>
                      </div>
                      <p className="mt-1 text-xs text-slate-500">
                        {version.image_count} gambar · {version.box_count} kotak · latih {version.split.train.length} / validasi {version.split.val.length} / uji {version.split.test.length} · {formatDate(version.created_at)}
                      </p>
                    </div>
                    <div className="flex gap-2">
                      <button type="button" className="btn-primary" onClick={() => void startColab(version)}><Cpu className="h-4 w-4" /> Training di Colab</button>
                      <button type="button" className="btn-secondary" aria-label={`Hapus versi ${version.name}`} onClick={() => setDeleteVersion(version)}><Trash2 className="h-4 w-4" /></button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

      </section>

      <DatasetAnnotator
        open={editing !== null}
        onClose={() => setEditing(null)}
        title="Edit kotak dataset"
        subtitle={editing ? itemTitle(editing.item) : undefined}
        imageSrc={editing ? urls[editing.item.image_path] : undefined}
        initialBoxes={editing?.item.boxes ?? []}
        saveLabel="Simpan perubahan"
        onSave={async ({ boxes }) => {
          if (!editing) return;
          await updateDatasetItem(editing.item.id, boxes);
          setEditing(null);
          setNotice('Perubahan kotak disimpan.');
          await loadItems();
        }}
      />

      <Modal open={deleteTarget !== null} onClose={() => setDeleteTarget(null)} title="Hapus gambar dari dataset?" subtitle="Gambar dan kotaknya dihapus permanen.">
        <p className="text-sm text-slate-600">Versi dataset yang sudah dibuat tidak lagi bisa memakai gambar ini.</p>
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={() => setDeleteTarget(null)}>Batal</button>
          <button type="button" className="inline-flex items-center gap-2 rounded-xl bg-rose-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-rose-700 disabled:opacity-60" disabled={busyId !== null} onClick={() => void confirmDelete()}><Trash2 className="h-4 w-4" /> Hapus</button>
        </div>
      </Modal>

      <Modal open={versionOpen} onClose={() => { if (!creatingVersion) setVersionOpen(false); }} title="Buat versi dataset" subtitle="Dataset saat ini dibekukan untuk training.">
        <div className="space-y-4">
          <label className="block text-sm">
            <span className="mb-1.5 block font-medium text-slate-700">Nama versi</span>
            <input className="w-full rounded-xl border border-slate-200 px-3 py-2" value={versionName} maxLength={80} onChange={(event) => setVersionName(event.target.value)} />
          </label>
          <p className="text-xs text-slate-500">{items.length} gambar milikmu akan dibekukan. Dataset dasar model bawaan ikut disertakan otomatis agar model tidak melupakan yang sudah dipelajari.</p>
          {versionError && <div className="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700" role="alert">{versionError}</div>}
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-secondary" disabled={creatingVersion} onClick={() => setVersionOpen(false)}>Batal</button>
            <button type="button" className="btn-primary" disabled={creatingVersion || !versionName.trim()} onClick={() => void createVersion()}>{creatingVersion && <Loader2 className="h-4 w-4 animate-spin" />} Buat versi</button>
          </div>
        </div>
      </Modal>

      <Modal open={colab !== null} onClose={() => setColab(null)} title="Training di Google Colab" subtitle={colab ? `Versi dataset: ${colab.version.name}` : undefined} maxWidth="max-w-3xl">
        {colab && !colab.cell && !colab.error && <div className="flex items-center gap-2 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> Membuat kode akses...</div>}
        {colab?.error && <div className="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-700" role="alert">{colab.error}</div>}
        {colab?.cell && (
          <div className="space-y-4 text-sm text-slate-700">
            <ol className="list-decimal space-y-1.5 pl-5">
              <li>Buka <a href="https://colab.research.google.com/#create=true" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-sky-700 underline">Google Colab, notebook baru <ExternalLink className="h-3.5 w-3.5" /></a> (login akun Google).</li>
              <li>Pilih menu <b>Runtime → Change runtime type → T4 GPU</b>, lalu Save.</li>
              <li>Salin sel di bawah, tempel di notebook, lalu jalankan (Shift + Enter). Biarkan tab Colab tetap terbuka sampai muncul tulisan <b>SELESAI</b> (biasanya 15–40 menit).</li>
              <li>Model hasil training otomatis masuk ke tab <b>Model Deteksi</b> dalam keadaan nonaktif. Bandingkan nilai mAP-nya dengan model bawaan sebelum mengaktifkan.</li>
            </ol>
            <div className="relative">
              <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-xl bg-slate-900 p-4 pr-12 text-xs leading-relaxed text-slate-100">{colab.cell}</pre>
              <button type="button" onClick={() => void copyCell()} className="absolute right-2 top-2 inline-flex items-center gap-1 rounded-lg bg-white/10 px-2 py-1 text-xs text-white hover:bg-white/20"><Copy className="h-3.5 w-3.5" /> {colab.copied ? 'Tersalin' : 'Salin'}</button>
            </div>
            <p className="rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-800">
              Sel ini berisi kode akses rahasia: hanya bisa dipakai sekali dan berlaku sampai {colab.expiresAt ? formatDate(colab.expiresAt) : '24 jam'}. Jangan dibagikan. Kode ini hanya ditampilkan sekarang; bila hilang, buat kode baru.
            </p>
          </div>
        )}
        <div className="mt-6 flex justify-end">
          <button type="button" className="btn-secondary" onClick={() => setColab(null)}>Tutup</button>
        </div>
      </Modal>

      <Modal open={deleteVersion !== null} onClose={() => setDeleteVersion(null)} title="Hapus versi dataset?" subtitle="Gambar di dataset tidak ikut terhapus.">
        <p className="text-sm text-slate-600">Versi <b>{deleteVersion?.name}</b> akan dihapus.</p>
        <div className="mt-6 flex justify-end gap-2">
          <button type="button" className="btn-secondary" onClick={() => setDeleteVersion(null)}>Batal</button>
          <button type="button" className="inline-flex items-center gap-2 rounded-xl bg-rose-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-rose-700" onClick={() => void confirmDeleteVersion()}><Trash2 className="h-4 w-4" /> Hapus</button>
        </div>
      </Modal>
    </main>
  );
}
