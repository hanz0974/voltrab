-- Tahap 3: validasi kotak label dataset + pembuatan versi dataset oleh user
-- Sudah diterapkan ke Supabase (versi 20261121071212) pada 21 Nov 2026.

-- Kotak disimpan ternormalisasi 0..1 format YOLO: {label, cx, cy, w, h}
create or replace function public.dataset_boxes_valid(p_boxes jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select jsonb_typeof(p_boxes) = 'array'
     and jsonb_array_length(p_boxes) <= 500
     and not exists (
       select 1
         from jsonb_array_elements(p_boxes) b
        where jsonb_typeof(b) <> 'object'
           or (b->>'label') is null
           or (b->>'label') not in ('saklar ganda', 'saklar tunggal', 'stop kontak', 'titik lampu')
           or jsonb_typeof(b->'cx') <> 'number' or jsonb_typeof(b->'cy') <> 'number'
           or jsonb_typeof(b->'w') <> 'number' or jsonb_typeof(b->'h') <> 'number'
           or (b->>'w')::numeric <= 0 or (b->>'h')::numeric <= 0
           or (b->>'cx')::numeric - (b->>'w')::numeric / 2 < -0.001
           or (b->>'cy')::numeric - (b->>'h')::numeric / 2 < -0.001
           or (b->>'cx')::numeric + (b->>'w')::numeric / 2 > 1.001
           or (b->>'cy')::numeric + (b->>'h')::numeric / 2 > 1.001
     );
$$;

alter table public.dataset_items
  add constraint dataset_items_boxes_valid check (public.dataset_boxes_valid(boxes));

-- User boleh menghapus versi miliknya sendiri
create policy dataset_versions_delete_own on public.dataset_versions
  for delete to authenticated
  using (user_id = (select auth.uid()));

-- Bekukan dataset menjadi versi. Pembagian train/val/test tetap (berdasarkan hash id),
-- sehingga gambar yang sama selalu masuk bagian yang sama di versi berikutnya.
create or replace function public.create_dataset_version(p_name text, p_target text default 'pribadi')
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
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
  if p_target not in ('pribadi', 'bawaan') then
    raise exception 'Target versi tidak dikenal.' using errcode = '22023';
  end if;
  if p_target = 'bawaan' and not public.is_admin_actor() then
    raise exception 'Hanya admin yang bisa membuat versi untuk model bawaan.' using errcode = '42501';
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

  -- Gambar koreksi yang ikut: milik sendiri (pribadi) atau kontribusi yang sudah diterima (bawaan)
  create temporary table _contrib on commit drop as
    select i.id, i.boxes
      from public.dataset_items i
     where i.scope = 'user'
       and ((p_target = 'pribadi' and i.user_id = v_uid)
         or (p_target = 'bawaan' and i.share_for_base and i.review_status = 'diterima'));

  select count(*) into v_own_count from _contrib;
  if v_own_count < 10 then
    raise exception 'Minimal 10 gambar dataset untuk membuat versi (sekarang %).', v_own_count using errcode = '23514';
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
  values (v_uid, p_target, v_name, v_ids, v_split, v_classes, v_images, v_boxes, v_system_id)
  returning id into v_id;
  return v_id;
end;
$$;
revoke all on function public.create_dataset_version(text, text) from public, anon;
grant execute on function public.create_dataset_version(text, text) to authenticated;
