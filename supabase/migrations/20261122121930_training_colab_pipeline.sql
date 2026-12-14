-- Tahap 4: training lewat Google Colab dengan kode akses sekali pakai
-- Sudah diterapkan ke Supabase (versi 20261122121930) pada 22 Nov 2026.

-- Bobot .pt model untuk dilatih lanjut (hanya model bawaan), disimpan di bucket yolo-models folder system/
alter table public.yolo_models
  add column if not exists training_weights_path text;

-- Kode akses: lokasi unggah hasil training dan model yang dihasilkan
alter table public.training_tokens
  add column if not exists upload_path text,
  add column if not exists model_id uuid references public.yolo_models(id) on delete set null;
create index if not exists training_tokens_model_idx on public.training_tokens (model_id);

-- Catatan: versi ini sempat membuat view training_token_status dan policy training_tokens_select_own,
-- lalu dihapus lagi di migrasi 20261122121951 karena klien tidak perlu membaca kode akses.
create or replace view public.training_token_status
with (security_invoker = true) as
  select id, user_id, version_id, expires_at, used_at, model_id, created_at
    from public.training_tokens;
revoke all on public.training_token_status from anon;
grant select on public.training_token_status to authenticated;
create policy training_tokens_select_own on public.training_tokens
  for select to authenticated
  using (user_id = (select auth.uid()));
revoke select (token_hash, upload_path) on public.training_tokens from authenticated;
