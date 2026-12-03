-- Prospect tab: one shared record for the whole team (same pattern as supplier_rates).
-- Safe to run more than once.
create table if not exists public.prospect_data (
  id text primary key,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table public.prospect_data enable row level security;

drop policy if exists "Signed-in users can read prospect data" on public.prospect_data;
create policy "Signed-in users can read prospect data"
  on public.prospect_data for select to authenticated using (true);

drop policy if exists "Signed-in users can add prospect data" on public.prospect_data;
create policy "Signed-in users can add prospect data"
  on public.prospect_data for insert to authenticated with check (true);

drop policy if exists "Signed-in users can update prospect data" on public.prospect_data;
create policy "Signed-in users can update prospect data"
  on public.prospect_data for update to authenticated using (true) with check (true);
