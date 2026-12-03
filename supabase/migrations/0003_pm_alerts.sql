-- PM alerts inbox.
-- One row per recipient each time a note is "sent to the PM" (owner → assigned
-- PMs, or PM → owners). Fields are DENORMALIZED (project_name, location_label,
-- sender_name) so the header bell can render the list with a single-table read
-- and no cross-table RLS concerns. Rows are written ONLY by the service-role
-- edge function (send-pm-alert); authenticated users can read / mark-read /
-- delete only their OWN rows.
--
-- Safe to re-run: `if not exists` on the table/index, `drop policy if exists`
-- before each policy, and the realtime publication add is guarded. Apply in the
-- Supabase SQL editor (same as 0001/0002).

create table if not exists public.pm_alerts (
  id uuid primary key default gen_random_uuid(),
  recipient_id uuid not null references auth.users(id) on delete cascade,
  sender_id uuid references auth.users(id) on delete set null,
  sender_name text,
  project_id uuid not null references public.projects(id) on delete cascade,
  project_name text,
  phase_id uuid references public.phases(id) on delete set null,
  benchmark_id uuid references public.benchmarks(id) on delete set null,
  location_label text,
  progress_update_id uuid references public.progress_updates(id) on delete cascade,
  message text not null,
  created_at timestamptz not null default now(),
  read_at timestamptz
);

-- Inbox query is "my alerts, newest first".
create index if not exists pm_alerts_recipient_idx
  on public.pm_alerts (recipient_id, created_at desc);

alter table public.pm_alerts enable row level security;

-- Each user sees and manages only their own alerts. There is deliberately NO
-- insert policy: inserts come from the edge function via the service-role key,
-- which bypasses RLS. A normal signed-in user can never create alerts.
drop policy if exists "own alerts read" on public.pm_alerts;
create policy "own alerts read" on public.pm_alerts
  for select to authenticated using (auth.uid() = recipient_id);

drop policy if exists "own alerts update" on public.pm_alerts;
create policy "own alerts update" on public.pm_alerts
  for update to authenticated
  using (auth.uid() = recipient_id)
  with check (auth.uid() = recipient_id);

drop policy if exists "own alerts delete" on public.pm_alerts;
create policy "own alerts delete" on public.pm_alerts
  for delete to authenticated using (auth.uid() = recipient_id);

-- Enable realtime so the bell's unread count updates live. Guarded so re-runs
-- don't error if the table is already in the publication.
do $$
begin
  alter publication supabase_realtime add table public.pm_alerts;
exception
  when duplicate_object then null;
end $$;
