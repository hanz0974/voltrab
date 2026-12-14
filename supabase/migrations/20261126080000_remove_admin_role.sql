-- Peran administrator dihapus dari VoltRAB: semua akun adalah pengguna (estimator) biasa.
-- Fitur Tinjau kontribusi (berbagi gambar dataset untuk model bawaan) ikut dihapus.
-- Model bawaan (Model C) dan dataset dasar dikelola pengembang langsung lewat backend/service role.

-- 1) Kebijakan RLS yang memberi hak khusus admin
drop policy if exists app_settings_insert on public.app_settings;
drop policy if exists app_settings_update on public.app_settings;
drop policy if exists delete_all_detection_feedback_reports_admin on public.detection_feedback_reports;
drop policy if exists select_all_detection_feedback_reports_admin on public.detection_feedback_reports;
drop policy if exists update_all_detection_feedback_reports_admin on public.detection_feedback_reports;
drop policy if exists yolo_models_delete_admin on public.yolo_models;
drop policy if exists yolo_models_insert_admin on public.yolo_models;
drop policy if exists yolo_models_update_admin on public.yolo_models;
drop policy if exists yolo_models_storage_delete on storage.objects;
drop policy if exists yolo_models_storage_upload on storage.objects;

drop policy if exists dataset_items_select on public.dataset_items;
create policy dataset_items_select on public.dataset_items
  for select to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists yolo_models_select_visible on public.yolo_models;
create policy yolo_models_select_visible on public.yolo_models
  for select to authenticated
  using (is_system or owner_id = (select auth.uid()));

drop policy if exists training_images_read on storage.objects;
create policy training_images_read on storage.objects
  for select to authenticated
  using (bucket_id = 'training-images' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists yolo_models_storage_read_own on storage.objects;
create policy yolo_models_storage_read_own on storage.objects
  for select to authenticated
  using (bucket_id = 'yolo-models'
         and (storage.foldername(name))[1] = 'users'
         and (storage.foldername(name))[2] = (select auth.uid())::text);

-- 2) Trigger penjaga tanpa cabang admin dan tanpa status tinjauan
create or replace function public.dataset_items_guard()
 returns trigger
 language plpgsql
 set search_path to ''
as $function$
begin
  if current_user = 'authenticated' then
    if tg_op = 'INSERT' then
      new.scope := 'user';
      new.base_split := null;
      if new.image_path not like (select auth.uid())::text || '/%' then
        raise exception 'Gambar dataset harus berada di folder milik sendiri.' using errcode = '42501';
      end if;
    else
      if new.user_id is distinct from old.user_id or new.scope is distinct from old.scope
         or new.base_split is distinct from old.base_split or new.image_path is distinct from old.image_path
         or new.width is distinct from old.width or new.height is distinct from old.height then
        raise exception 'Kolom ini hanya boleh diubah oleh sistem.' using errcode = '42501';
      end if;
    end if;
  end if;
  return new;
end;
$function$;

create or replace function public.yolo_models_guard()
 returns trigger
 language plpgsql
 set search_path to ''
as $function$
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
      new.is_active := false;
      if new.owner_id is distinct from v_uid or new.file_path is null or new.file_path not like 'users/' || v_uid::text || '/%' then
        raise exception 'File model harus berada di folder milik sendiri.' using errcode = '42501';
      end if;
    else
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
$function$;

-- 3) Versi dataset hanya untuk model pribadi
drop function if exists public.create_dataset_version(text, text);
create function public.create_dataset_version(p_name text)
 returns uuid
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare
  v_uid uuid := (select auth.uid());
  v_name text := btrim(coalesce(p_name, ''));
  v_system_id uuid;
  v_classes jsonb;
  v_own_count integer;
  v_version_count integer;
  v_split jsonb;
  v_ids uuid[];
  v_images integer;
  v_boxes integer;
  v_id uuid;
begin
  if v_uid is null then
    raise exception 'Silakan login ulang.' using errcode = '42501';
  end if;
  if length(v_name) < 1 or length(v_name) > 80 then
    raise exception 'Nama versi harus 1-80 karakter.' using errcode = '22023';
  end if;

  select count(*) into v_version_count from public.dataset_versions where user_id = v_uid;
  if v_version_count >= 50 then
    raise exception 'Maksimal 50 versi dataset. Hapus versi lama dulu.' using errcode = '23514';
  end if;

  select id, class_names into v_system_id, v_classes from public.yolo_models where is_system;
  if v_system_id is null or v_classes is null then
    raise exception 'Model bawaan belum tersedia.' using errcode = 'P0002';
  end if;

  -- Gambar koreksi yang ikut: semua gambar dataset milik pengguna sendiri
  create temporary table _contrib on commit drop as
    select i.id, i.boxes
      from public.dataset_items i
     where i.scope = 'user' and i.user_id = v_uid;

  select count(*) into v_own_count from _contrib;
  -- Minimal 5 gambar: dataset dasar penelitian selalu ikut, jadi pelatihan tidak hanya bergantung pada gambar pengguna
  if v_own_count < 5 then
    raise exception 'Minimal 5 gambar dataset untuk membuat versi (sekarang %).', v_own_count using errcode = '23514';
  end if;

  with ranked as (
    select id, row_number() over (order by md5(id::text)) as rn, count(*) over () as n
      from _contrib
  ), contrib_split as (
    select id,
           case
             when rn <= greatest(1, round(n * 0.1)) then 'val'
             when rn <= greatest(1, round(n * 0.1)) + greatest(1, round(n * 0.1)) then 'test'
             else 'train'
           end as part
      from ranked
  ), base_split as (
    select id, case base_split when 'valid' then 'val' else base_split end as part
      from public.dataset_items
     where scope = 'base'
  ), all_split as (
    select * from contrib_split union all select * from base_split
  )
  select jsonb_build_object(
           'train', coalesce(jsonb_agg(id) filter (where part = 'train'), '[]'::jsonb),
           'val', coalesce(jsonb_agg(id) filter (where part = 'val'), '[]'::jsonb),
           'test', coalesce(jsonb_agg(id) filter (where part = 'test'), '[]'::jsonb)),
         array_agg(id)
    into v_split, v_ids
    from all_split;

  select count(*), coalesce(sum(jsonb_array_length(boxes)), 0)
    into v_images, v_boxes
    from public.dataset_items
   where id = any(v_ids);

  insert into public.dataset_versions (user_id, target, name, item_ids, split, class_names, image_count, box_count, base_model_id)
  values (v_uid, 'pribadi', v_name, v_ids, v_split, v_classes, v_images, v_boxes, v_system_id)
  returning id into v_id;
  return v_id;
end;
$function$;
revoke all on function public.create_dataset_version(text) from public, anon;
grant execute on function public.create_dataset_version(text) to authenticated, service_role;

-- 4) Fungsi khusus admin
drop function if exists public.review_dataset_item(uuid, boolean);
drop function if exists public.add_admin_user_by_email(text);
drop function if exists public.list_admin_users();
drop function if exists public.remove_admin_user(uuid);
drop function if exists public.set_active_yolo_model(uuid);
drop function if exists public.set_biaya_umum_keuntungan_koef(numeric);
drop function if exists public.delete_detection_feedback_report(uuid);
drop function if exists public.is_admin_actor();

-- 5) Kolom fitur Tinjau kontribusi dan catatan admin
alter table public.dataset_items
  drop column if exists share_for_base,
  drop column if exists review_status,
  drop column if exists reviewed_by,
  drop column if exists reviewed_at;
alter table public.detection_feedback_reports drop column if exists admin_note;
alter table public.dataset_versions drop constraint if exists dataset_versions_target_check;
alter table public.dataset_versions add constraint dataset_versions_target_check check (target = 'pribadi');

-- 6) Hapus penanda peran admin pada akun
update auth.users
   set raw_app_meta_data = raw_app_meta_data - 'app_role'
 where raw_app_meta_data ? 'app_role';
