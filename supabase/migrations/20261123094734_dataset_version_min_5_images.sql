-- Batas minimal gambar untuk membuat versi dataset diturunkan dari 10 menjadi 5.
-- Dataset dasar penelitian selalu ikut di setiap versi, jadi pelatihan tidak hanya bergantung pada gambar pengguna.
CREATE OR REPLACE FUNCTION public.create_dataset_version(p_name text, p_target text DEFAULT 'pribadi'::text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  values (v_uid, p_target, v_name, v_ids, v_split, v_classes, v_images, v_boxes, v_system_id)
  returning id into v_id;
  return v_id;
end;
$function$;
