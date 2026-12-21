-- Display choice of the SEC app (light or dark). The app asks once after sign-in while no row exists;
-- afterwards the account page changes it. The device keeps a copy so the page opens in the right colours.
-- The app reads and writes its own row with the user session; RLS limits every row to the signed-in account.
create table public.sec_user_prefs(
 user_id uuid primary key references auth.users(id) on delete cascade,
 theme text not null check(theme in ('light','dark')),
 updated_at timestamptz not null default now()
);

alter table public.sec_user_prefs enable row level security;
revoke all on table public.sec_user_prefs from public,anon,authenticated,service_role;
grant select,insert,update on table public.sec_user_prefs to authenticated;
grant select on table public.sec_user_prefs to service_role;

create policy sec_user_prefs_read on public.sec_user_prefs for select to authenticated
 using(user_id=(select sec_private.actor_id()));
create policy sec_user_prefs_insert on public.sec_user_prefs for insert to authenticated
 with check(user_id=(select sec_private.actor_id()));
create policy sec_user_prefs_update on public.sec_user_prefs for update to authenticated
 using(user_id=(select sec_private.actor_id()))
 with check(user_id=(select sec_private.actor_id()));
