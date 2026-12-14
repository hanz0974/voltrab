-- Satu model aktif per pengguna: mengaktifkan satu model milik pengguna otomatis menonaktifkan model lain
-- miliknya. Model bawaan (is_system) tidak disentuh; backend memakai model bawaan hanya bila pengguna
-- tidak mengaktifkan model miliknya.
CREATE OR REPLACE FUNCTION public.yolo_models_enabled_limit()
 RETURNS trigger LANGUAGE plpgsql SET search_path TO ''
AS $function$
begin
  if new.is_enabled and not new.is_system
     and (tg_op = 'INSERT' or old.is_enabled is distinct from new.is_enabled) then
    update public.yolo_models set is_enabled = false
     where owner_id = new.owner_id and id <> new.id and is_enabled and not is_system;
  end if;
  return null;
end;
$function$;

-- Rapikan data lama: sisakan satu model aktif (yang terakhir diubah) per pengguna
with ranked as (
  select id, row_number() over (partition by owner_id order by updated_at desc nulls last, created_at desc) as rn
    from public.yolo_models where is_enabled and not is_system and owner_id is not null)
update public.yolo_models m set is_enabled = false from ranked r where m.id = r.id and r.rn > 1;
