-- Gambar denah ruangan disimpan di Storage, bukan base64 di dalam user_projects.project_data
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('project-images', 'project-images', false, 10485760, array['image/jpeg','image/png','image/webp','image/gif','image/bmp'])
on conflict (id) do nothing;

create policy project_images_read_own on storage.objects for select to authenticated
  using (bucket_id = 'project-images' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy project_images_upload_own on storage.objects for insert to authenticated
  with check (bucket_id = 'project-images' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy project_images_delete_own on storage.objects for delete to authenticated
  using (bucket_id = 'project-images' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- Cadangan isi proyek yang masih memuat gambar base64, sebelum dipindah otomatis ke Storage
create table if not exists public.user_projects_image_backup (
  project_id uuid primary key,
  user_id uuid,
  name text,
  project_data jsonb not null,
  backed_up_at timestamptz not null default now()
);
alter table public.user_projects_image_backup enable row level security;
revoke all on public.user_projects_image_backup from anon, authenticated;

insert into public.user_projects_image_backup (project_id, user_id, name, project_data)
select id, user_id, name, project_data from public.user_projects
where project_data::text like '%"data:image%'
on conflict (project_id) do nothing;
