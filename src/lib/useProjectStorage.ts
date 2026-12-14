import { useCallback, useEffect, useRef, useState } from 'react';
import { supabase } from './supabase';
import type { ProjectState, Floor, StepId } from '../types';
import { externalizeFloorImages } from './projectImages';

export interface SavedProject {
  id: string;
  name: string;
  project_data: ProjectData;
  updated_at: string;
  created_at: string;
}

export interface ProjectData {
  project: ProjectState;
  floors: Floor[];
  step: StepId;
  completed: StepId[];
}

export interface RabReport {
  id: string;
  project_name: string;
  client: string | null;
  location: string | null;
  project_date: string | null;
  report_data: Record<string, unknown>;
  grand_total: number;
  total_items: number;
  total_qty: number;
  created_at: string;
}

export interface SaveRabParams {
  project: ProjectState;
  floors: Floor[];
  grandTotal: number;
  totalItems: number;
  totalQty: number;
}

export type ProjectSaveStatus = 'idle' | 'saving' | 'saved' | 'error';

/**
 * Ringkasan proyek untuk daftar, dashboard, dan panel samping.
 * Isi lengkap (lantai, ruangan, hasil deteksi, gambar denah) tidak ikut diambil;
 * isi lengkap baru dimuat saat proyek dibuka melalui fetchAndRestoreProject.
 */
export interface ProjectSummary {
  id: string;
  name: string;
  updated_at: string;
  created_at: string;
  client: string | null;
  location: string | null;
  step: StepId | null;
  completed: StepId[] | null;
  grand_total: number;
  total_items: number;
}

// Kolom grand_total dan total_items diisi trigger sync_user_project_summary di basis data.
const PROJECT_SUMMARY_SELECT = [
  'id',
  'name',
  'updated_at',
  'created_at',
  'grand_total',
  'total_items',
  'client:project_data->project->>client',
  'location:project_data->project->>location',
  'step:project_data->>step',
  'completed:project_data->completed',
].join(', ');

function toProjectSummary(row: Record<string, unknown>): ProjectSummary {
  return {
    id: String(row.id),
    name: typeof row.name === 'string' ? row.name : '',
    updated_at: String(row.updated_at ?? ''),
    created_at: String(row.created_at ?? ''),
    client: typeof row.client === 'string' ? row.client : null,
    location: typeof row.location === 'string' ? row.location : null,
    step: typeof row.step === 'string' ? (row.step as StepId) : null,
    completed: Array.isArray(row.completed) ? (row.completed as StepId[]) : null,
    grand_total: Number(row.grand_total ?? 0),
    total_items: Number(row.total_items ?? 0),
  };
}

function mergeLatestProjects(projects: ProjectSummary[]): ProjectSummary[] {
  const latestByName = new Map<string, ProjectSummary>();

  for (const project of projects) {
    const normalizedName = (project.name || 'Project Tanpa Nama').trim().toLowerCase();
    const existing = latestByName.get(normalizedName);

    if (!existing) {
      latestByName.set(normalizedName, project);
      continue;
    }

    const existingUpdated = new Date(existing.updated_at ?? 0).getTime();
    const incomingUpdated = new Date(project.updated_at ?? 0).getTime();

    if (incomingUpdated > existingUpdated) {
      latestByName.set(normalizedName, project);
      continue;
    }

    if (incomingUpdated === existingUpdated) {
      const existingCreated = new Date(existing.created_at ?? 0).getTime();
      const incomingCreated = new Date(project.created_at ?? 0).getTime();

      if (incomingCreated > existingCreated) {
        latestByName.set(normalizedName, project);
      }
    }
  }

  return Array.from(latestByName.values()).sort((a, b) => {
    return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
  });
}

export function useProjectStorage(userId: string | undefined) {
  const [savedProjects, setSavedProjects] = useState<ProjectSummary[]>([]);
  const [currentProjectId, setCurrentProjectId] = useState<string | null>(null);
  const [loadingProjects, setLoadingProjects] = useState(false);
  // Akun yang daftar proyeknya sudah selesai dimuat minimal sekali; sebelum itu dianggap masih memuat.
  const [loadedForUserId, setLoadedForUserId] = useState<string | null>(null);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<ProjectSaveStatus>('idle');
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSave = useRef<{ data: ProjectData; projectId: string | null } | null>(null);
  const currentProjectIdRef = useRef<string | null>(null);
  const projectCreationInFlight = useRef<Promise<string | null> | null>(null);
  // Penyimpanan dijalankan berurutan agar simpanan lama (mis. yang masih mengunggah gambar)
  // tidak menimpa simpanan yang lebih baru.
  const saveChain = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(() => {
    currentProjectIdRef.current = currentProjectId;
  }, [currentProjectId]);

  const loadProjects = useCallback(async () => {
    if (!userId) return;
    setLoadingProjects(true);
    const { data, error } = await supabase
      .from('user_projects')
      .select(PROJECT_SUMMARY_SELECT)
      .eq('user_id', userId)
      .order('updated_at', { ascending: false });

    if (!error && data) {
      const dedupedProjects = mergeLatestProjects(
        (data as unknown as Record<string, unknown>[]).map(toProjectSummary),
      );
      setSavedProjects(dedupedProjects);
      setProjectsError(null);
      // Proyek aktif hanya ditentukan saat proyek dibuka atau dibuat, bukan otomatis
      // dari proyek terbaru, agar isi editor tidak tersimpan ke proyek yang salah.
    } else if (error) {
      setProjectsError('Daftar proyek gagal dimuat. Periksa koneksi lalu muat ulang halaman.');
    }
    setLoadedForUserId(userId);
    setLoadingProjects(false);
  }, [userId]);

  useEffect(() => {
    currentProjectIdRef.current = null;
    projectCreationInFlight.current = null;
    if (userId) {
      setCurrentProjectId(null);
      loadProjects();
    } else {
      setSavedProjects([]);
      setCurrentProjectId(null);
      setLoadedForUserId(null);
    }
  }, [userId, loadProjects]);

  const saveProjectNow = useCallback(async (
    data: ProjectData,
    projectId: string | null,
    options: { forceNew?: boolean } = {},
  ) => {
    if (!userId) return null;

    setSaveStatus('saving');

    const name = data.project.name || 'Project Tanpa Nama';
    // Gambar denah base64 diunggah ke Storage dulu; data proyek hanya menyimpan referensinya.
    const floors = await externalizeFloorImages(data.floors ?? [], userId);
    const payload = (floors === data.floors ? data : { ...data, floors }) as unknown as Record<string, unknown>;
    // forceNew: selalu INSERT baris baru (tombol Proyek Baru), tidak pernah menimpa proyek lain.
    let effectiveProjectId = options.forceNew ? null : projectId ?? currentProjectIdRef.current;

    // Ketikan berikutnya dapat masuk saat INSERT pertama masih berlangsung.
    // Tunggu hasil INSERT tersebut agar penyimpanan selanjutnya menjadi UPDATE.
    if (!options.forceNew && !effectiveProjectId && projectCreationInFlight.current) {
      effectiveProjectId = await projectCreationInFlight.current;
    }

    if (effectiveProjectId) {
      const { data: updated, error } = await supabase
        .from('user_projects')
        .update({ project_data: payload, name, updated_at: new Date().toISOString() })
        .eq('id', effectiveProjectId)
        .eq('user_id', userId)
        .select(PROJECT_SUMMARY_SELECT)
        .maybeSingle();

      if (!error && updated) {
        const saved = toProjectSummary(updated as unknown as Record<string, unknown>);
        setSavedProjects((previous) => mergeLatestProjects([
          saved,
          ...previous.filter((item) => item.id !== saved.id),
        ]));
        setSaveStatus('saved');
        return saved.id;
      }

      setSaveStatus('error');
      return null;
    }

    const creationPromise = (async () => {
      const { data: inserted, error } = await supabase
        .from('user_projects')
        .insert({ user_id: userId, project_data: payload, name })
        .select(PROJECT_SUMMARY_SELECT)
        .maybeSingle();

      if (!error && inserted) {
        const saved = toProjectSummary(inserted as unknown as Record<string, unknown>);
        currentProjectIdRef.current = saved.id;
        setCurrentProjectId(saved.id);
        setSavedProjects((previous) => mergeLatestProjects([saved, ...previous]));
        setSaveStatus('saved');
        return saved.id;
      }

      setSaveStatus('error');
      return null;
    })();

    projectCreationInFlight.current = creationPromise;
    try {
      return await creationPromise;
    } finally {
      if (projectCreationInFlight.current === creationPromise) {
        projectCreationInFlight.current = null;
      }
    }
  }, [userId]);

  const saveProject = useCallback((
    data: ProjectData,
    projectId: string | null,
    options: { forceNew?: boolean } = {},
  ): Promise<string | null> => {
    const run = saveChain.current.then(() => saveProjectNow(data, projectId, options));
    saveChain.current = run.catch(() => null);
    return run;
  }, [saveProjectNow]);

  const debouncedSave = useCallback((data: ProjectData, projectId: string | null) => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    pendingSave.current = { data, projectId };
    setSaveStatus('saving');
    saveTimer.current = setTimeout(async () => {
      const pending = pendingSave.current;
      pendingSave.current = null;
      saveTimer.current = null;
      if (pending) await saveProject(pending.data, pending.projectId);
    }, 400);
  }, [saveProject]);

  const flushPendingSave = useCallback(async () => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const pending = pendingSave.current;
    pendingSave.current = null;
    if (pending) await saveProject(pending.data, pending.projectId);
  }, [saveProject]);

  useEffect(() => {
    const flushWhenLeaving = () => {
      void flushPendingSave();
    };
    const flushWhenHidden = () => {
      if (document.visibilityState === 'hidden') flushWhenLeaving();
    };

    window.addEventListener('pagehide', flushWhenLeaving);
    document.addEventListener('visibilitychange', flushWhenHidden);
    return () => {
      window.removeEventListener('pagehide', flushWhenLeaving);
      document.removeEventListener('visibilitychange', flushWhenHidden);
    };
  }, [flushPendingSave]);

  const deleteProject = useCallback(async (projectId: string): Promise<boolean> => {
    const { error } = await supabase
      .from('user_projects')
      .delete()
      .eq('id', projectId)
      .eq('user_id', userId);

    if (!error) {
      setSavedProjects((prev) => prev.filter((p) => p.id !== projectId));
      if (currentProjectId === projectId) {
        setCurrentProjectId(null);
      }
      return true;
    }
    return false;
  }, [currentProjectId, userId]);

  const selectProject = useCallback((projectId: string) => {
    setCurrentProjectId(projectId);
  }, []);

  const clearCurrentProject = useCallback(() => {
    currentProjectIdRef.current = null;
    setCurrentProjectId(null);
  }, []);

  const fetchAndRestoreProject = useCallback(
    async (projectId: string) => {
      const { data, error } = await supabase
        .from('user_projects')
        .select('id, name, project_data, updated_at, created_at')
        .eq('id', projectId)
        .eq('user_id', userId)
        .maybeSingle();

      if (!error && data) {
        return data as unknown as SavedProject;
      }
      return null;
    },
    [userId],
  );

  const saveRabReport = useCallback(
    async (params: SaveRabParams): Promise<{ success: boolean; error: string | null }> => {
      if (!userId) return { success: false, error: 'User tidak terautentikasi' };

      const reportData = {
        project: params.project,
        floors: await externalizeFloorImages(params.floors, userId),
      };

      const { error } = await supabase.from('rab_reports').insert({
        user_id: userId,
        project_name: params.project.name || 'Project Tanpa Nama',
        client: params.project.client || null,
        location: params.project.location || null,
        project_date: params.project.date || null,
        report_data: reportData,
        grand_total: params.grandTotal,
        total_items: params.totalItems,
        total_qty: params.totalQty,
      });

      if (error) return { success: false, error: error.message };
      return { success: true, error: null };
    },
    [userId],
  );

  return {
    savedProjects,
    currentProjectId,
    loadingProjects: loadingProjects || (Boolean(userId) && loadedForUserId !== userId),
    projectsError,
    saveStatus,
    loadProjects,
    saveProject,
    debouncedSave,
    flushPendingSave,
    deleteProject,
    selectProject,
    clearCurrentProject,
    saveRabReport,
    fetchAndRestoreProject,
  };
}
