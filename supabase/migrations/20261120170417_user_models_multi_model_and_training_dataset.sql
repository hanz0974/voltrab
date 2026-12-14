-- Tahap 1 fitur Model Deteksi: model per user, dataset training, versi, token Colab.
-- Kompatibel dengan backend lama: kolom is_active tidak diubah, model aktif tetap sama.
-- Sudah diterapkan ke Supabase (versi 20261120170417) pada 21 Nov 2026.

do $$
begin
  if (select count(*) from public.yolo_models where is_active) <> 1 then
    raise exception 'Migrasi dibatalkan: harus tepat satu model aktif sebelum migrasi.';
  end if;
end $$;

-- 1. Kolom baru yolo_models
alter table public.yolo_models
  add column if not exists owner_id uuid references auth.users(id) on delete cascade,
  add column if not exists is_system boolean not null default false,
  add column if not exists is_enabled boolean not null default false,
  add column if not exists status text not null default 'pending',
  add column if not exists status_message text,
  add column if not exists class_names jsonb,
  add column if not exists input_size integer,
  add column if not exists source text not null default 'upload',
  add column if not exists trained_from uuid references public.yolo_models(id) on delete set null,
  add column if not exists metrics jsonb;

-- Default lama is_active = true berbahaya (hanya boleh satu model aktif); model baru selalu mulai nonaktif
alter table public.yolo_models alter column is_active set default false;

-- 2. Migrasi data tanpa mengubah updated_at (cache backend memakai updated_at)
alter table public.yolo_models disable trigger trg_yolo_models_updated_at;

update public.yolo_models
   set is_system = true, is_enabled = true, status = 'ready', source = 'system', owner_id = null
 where is_active;

update public.yolo_models
   set owner_id = uploaded_by, is_system = false, is_enabled = false, status = 'pending', source = 'upload'
 where not coalesce(is_active, false);

alter table public.yolo_models enable trigger trg_yolo_models_updated_at;

-- 3. Aturan data
alter table public.yolo_models
  add constraint yolo_models_status_check check (status in ('pending', 'ready', 'failed')),
  add constraint yolo_models_source_check check (source in ('upload', 'training', 'system')),
  add constraint yolo_models_owner_check check ((is_system and owner_id is null) or (not is_system and owner_id is not null)),
  add constraint yolo_models_input_size_check check (input_size is null or (input_size between 320 and 1280 and input_size % 32 = 0));

create unique index if not exists yolo_models_one_system on public.yolo_models (is_system) where is_system;
create index if not exists yolo_models_owner_idx on public.yolo_models (owner_id);
create index if not exists yolo_models_trained_from_idx on public.yolo_models (trained_from);

-- 4. Penjaga: user tidak bisa mengubah kolom sistem
create or replace function public.yolo_models_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if current_user = 'authenticated' then
    if tg_op = 'INSERT' then
      new.is_system := false;
      new.owner_id := coalesce(new.owner_id, v_uid);
      new.status := 'pending';
      new.status_message := null;
      new.class_names := null;
      new.input_size := null;
      new.source := 'upload';
      new.trained_from := null;
      new.metrics := null;
      new.is_enabled := false;
      if not public.is_admin_actor() then
        new.is_active := false;
        if new.owner_id is distinct from v_uid or new.file_path is null or new.file_path not like 'users/' || v_uid::text || '/%' then
          raise exception 'File model harus berada di folder milik sendiri.' using errcode = '42501';
        end if;
      end if;
    elsif not public.is_admin_actor() then
      if new.owner_id is distinct from old.owner_id
         or new.is_system is distinct from old.is_system
         or new.status is distinct from old.status
         or new.status_message is distinct from old.status_message
         or new.class_names is distinct from old.class_names
         or new.input_size is distinct from old.input_size
         or new.source is distinct from old.source
         or new.trained_from is distinct from old.trained_from
         or new.metrics is distinct from old.metrics
         or new.is_active is distinct from old.is_active
         or new.file_path is distinct from old.file_path then
        raise exception 'Kolom ini hanya boleh diubah oleh sistem.' using errcode = '42501';
      end if;
    end if;
  end if;

  if new.is_enabled and not new.is_system and new.status <> 'ready' then
    raise exception 'Model belum lolos validasi.' using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_yolo_models_guard on public.yolo_models;
create trigger trg_yolo_models_guard
  before insert or update on public.yolo_models
  for each row execute function public.yolo_models_guard();

-- Batas 3 model aktif dicek SETELAH perintah, agar mengaktifkan banyak baris sekaligus tetap tertangkap
create or replace function public.yolo_models_enabled_limit()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_enabled integer;
begin
  if new.is_enabled and not new.is_system then
    select count(*) into v_enabled
      from public.yolo_models
     where owner_id = new.owner_id and is_enabled and not is_system;
    if v_enabled > 3 then
      raise exception 'Maksimal 3 model aktif per user.' using errcode = '23514';
    end if;
  end if;
  return null;
end;
$$;

drop trigger if exists trg_yolo_models_enabled_limit on public.yolo_models;
create trigger trg_yolo_models_enabled_limit
  after insert or update on public.yolo_models
  for each row execute function public.yolo_models_enabled_limit();

-- 5. RLS yolo_models: baca model bawaan + milik sendiri (admin tetap bisa semua selama masa peralihan)
drop policy if exists yolo_models_select on public.yolo_models;
create policy yolo_models_select_visible on public.yolo_models
  for select to authenticated
  using (is_system or owner_id = (select auth.uid()) or (select public.is_admin_actor()));
create policy yolo_models_insert_own on public.yolo_models
  for insert to authenticated
  with check (owner_id = (select auth.uid()) and not is_system);
create policy yolo_models_update_own on public.yolo_models
  for update to authenticated
  using (owner_id = (select auth.uid()) and not is_system)
  with check (owner_id = (select auth.uid()) and not is_system);
create policy yolo_models_delete_own on public.yolo_models
  for delete to authenticated
  using (owner_id = (select auth.uid()) and not is_system);

-- 6. Storage yolo-models: user hanya di folder users/<id>/
drop policy if exists yolo_models_storage_read on storage.objects;
create policy yolo_models_storage_read_own on storage.objects
  for select to authenticated
  using (bucket_id = 'yolo-models' and ((select public.is_admin_actor())
         or ((storage.foldername(name))[1] = 'users' and (storage.foldername(name))[2] = (select auth.uid())::text)));
create policy yolo_models_storage_upload_own on storage.objects
  for insert to authenticated
  with check (bucket_id = 'yolo-models' and (storage.foldername(name))[1] = 'users' and (storage.foldername(name))[2] = (select auth.uid())::text);
create policy yolo_models_storage_delete_own on storage.objects
  for delete to authenticated
  using (bucket_id = 'yolo-models' and (storage.foldername(name))[1] = 'users' and (storage.foldername(name))[2] = (select auth.uid())::text);

-- 7. Bucket gambar dataset (private)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('training-images', 'training-images', false, 20971520, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

create policy training_images_read on storage.objects
  for select to authenticated
  using (bucket_id = 'training-images' and ((storage.foldername(name))[1] = (select auth.uid())::text or (select public.is_admin_actor())));
create policy training_images_upload_own on storage.objects
  for insert to authenticated
  with check (bucket_id = 'training-images' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy training_images_delete_own on storage.objects
  for delete to authenticated
  using (bucket_id = 'training-images' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- 8. Pemetaan kelas model -> 4 kelas standar
create table if not exists public.model_class_map (
  model_id uuid not null references public.yolo_models(id) on delete cascade,
  class_name text not null,
  standard_label text check (standard_label in ('saklar ganda', 'saklar tunggal', 'stop kontak', 'titik lampu')),
  updated_at timestamptz not null default now(),
  primary key (model_id, class_name)
);
alter table public.model_class_map enable row level security;
create policy model_class_map_select on public.model_class_map
  for select to authenticated
  using (exists (select 1 from public.yolo_models m where m.id = model_id and (m.is_system or m.owner_id = (select auth.uid()))));
create policy model_class_map_write_own on public.model_class_map
  for all to authenticated
  using (exists (select 1 from public.yolo_models m where m.id = model_id and not m.is_system and m.owner_id = (select auth.uid())))
  with check (exists (select 1 from public.yolo_models m where m.id = model_id and not m.is_system and m.owner_id = (select auth.uid())));

-- 9. Item dataset (dataset asli + koreksi user)
create table if not exists public.dataset_items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  scope text not null default 'user' check (scope in ('base', 'user')),
  base_split text check (base_split in ('train', 'valid', 'test')),
  image_path text not null,
  width integer not null check (width > 0),
  height integer not null check (height > 0),
  boxes jsonb not null default '[]'::jsonb check (jsonb_typeof(boxes) = 'array'),
  share_for_base boolean not null default false,
  review_status text check (review_status in ('menunggu', 'diterima', 'ditolak')),
  reviewed_by uuid references auth.users(id) on delete set null,
  reviewed_at timestamptz,
  project_name text,
  floor_name text,
  room_name text,
  created_at timestamptz not null default now(),
  constraint dataset_items_scope_owner_check check (
    (scope = 'base' and user_id is null and base_split is not null)
    or (scope = 'user' and user_id is not null and base_split is null))
);
create index if not exists dataset_items_user_idx on public.dataset_items (user_id);
create index if not exists dataset_items_review_idx on public.dataset_items (scope, review_status);
create index if not exists dataset_items_reviewed_by_idx on public.dataset_items (reviewed_by);
alter table public.dataset_items enable row level security;
create policy dataset_items_select on public.dataset_items
  for select to authenticated
  using (user_id = (select auth.uid()) or ((select public.is_admin_actor()) and (scope = 'base' or share_for_base)));
create policy dataset_items_insert_own on public.dataset_items
  for insert to authenticated
  with check (user_id = (select auth.uid()) and scope = 'user');
create policy dataset_items_update_own on public.dataset_items
  for update to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()) and scope = 'user');
create policy dataset_items_delete_own on public.dataset_items
  for delete to authenticated
  using (user_id = (select auth.uid()));

create or replace function public.dataset_items_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if current_user = 'authenticated' then
    if tg_op = 'INSERT' then
      new.scope := 'user';
      new.base_split := null;
      new.reviewed_by := null;
      new.reviewed_at := null;
      new.review_status := case when new.share_for_base then 'menunggu' else null end;
      if new.image_path not like (select auth.uid())::text || '/%' then
        raise exception 'Gambar dataset harus berada di folder milik sendiri.' using errcode = '42501';
      end if;
    else
      if new.user_id is distinct from old.user_id or new.scope is distinct from old.scope
         or new.base_split is distinct from old.base_split or new.image_path is distinct from old.image_path
         or new.width is distinct from old.width or new.height is distinct from old.height
         or new.review_status is distinct from old.review_status or new.reviewed_by is distinct from old.reviewed_by
         or new.reviewed_at is distinct from old.reviewed_at then
        raise exception 'Kolom ini hanya boleh diubah oleh sistem.' using errcode = '42501';
      end if;
      if new.share_for_base is distinct from old.share_for_base or new.boxes is distinct from old.boxes then
        new.review_status := case when new.share_for_base then 'menunggu' else null end;
        new.reviewed_by := null;
        new.reviewed_at := null;
      end if;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_dataset_items_guard on public.dataset_items;
create trigger trg_dataset_items_guard
  before insert or update on public.dataset_items
  for each row execute function public.dataset_items_guard();

-- Tinjauan koreksi oleh admin
create or replace function public.review_dataset_item(p_item_id uuid, p_accept boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_admin_actor() then
    raise exception 'Akses ditolak: hanya admin.' using errcode = '42501';
  end if;
  update public.dataset_items
     set review_status = case when p_accept then 'diterima' else 'ditolak' end,
         reviewed_by = (select auth.uid()),
         reviewed_at = now()
   where id = p_item_id and scope = 'user' and share_for_base;
  if not found then
    raise exception 'Item tidak ditemukan atau tidak diizinkan untuk model bawaan.' using errcode = 'P0002';
  end if;
end;
$$;
revoke all on function public.review_dataset_item(uuid, boolean) from public, anon;
grant execute on function public.review_dataset_item(uuid, boolean) to authenticated;

-- 10. Versi dataset (dibuat backend, tidak bisa diubah user)
create table if not exists public.dataset_versions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  target text not null check (target in ('bawaan', 'pribadi')),
  name text not null,
  item_ids uuid[] not null,
  split jsonb not null,
  class_names jsonb not null,
  image_count integer not null,
  box_count integer not null,
  base_model_id uuid references public.yolo_models(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists dataset_versions_user_idx on public.dataset_versions (user_id);
create index if not exists dataset_versions_base_model_idx on public.dataset_versions (base_model_id);
alter table public.dataset_versions enable row level security;
create policy dataset_versions_select_own on public.dataset_versions
  for select to authenticated
  using (user_id = (select auth.uid()));

-- 11. Kode akses Colab (hanya backend dengan service role)
create table if not exists public.training_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  version_id uuid not null references public.dataset_versions(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists training_tokens_user_idx on public.training_tokens (user_id);
create index if not exists training_tokens_version_idx on public.training_tokens (version_id);
alter table public.training_tokens enable row level security;
