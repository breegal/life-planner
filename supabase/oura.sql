-- Oura link storage for the Soft Life planner.
-- Row level security is on with NO policies, so nobody can read these tokens from the website.
-- Only the "oura" Edge Function (service role) can touch this table.
create table if not exists public.oura_link (
  id int primary key default 1 check (id = 1),
  access_token text,
  refresh_token text,
  expires_at timestamptz,
  state text,
  state_at timestamptz,
  linked_at timestamptz
);
alter table public.oura_link enable row level security;
revoke all on public.oura_link from anon, authenticated;
