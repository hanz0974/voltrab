-- Kode akses hanya dibaca backend; klien tidak perlu membacanya
-- Sudah diterapkan ke Supabase (versi 20261122121951) pada 22 Nov 2026.
drop policy if exists training_tokens_select_own on public.training_tokens;
drop view if exists public.training_token_status;
grant select on public.training_tokens to authenticated;
