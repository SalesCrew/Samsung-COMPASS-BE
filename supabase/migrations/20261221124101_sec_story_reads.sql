-- Story read stamps of the SEC app: which monthly and annual stories ("Wrapped") a user has watched to the end.
-- Kept apart from sec_read_receipts (publication receipts), so a corrected closing does not reopen its story.
-- The app writes its own rows with the user session; RLS limits every row to the signed-in account.
create table public.sec_story_reads(
 user_id uuid not null references auth.users(id) on delete cascade,
 story text not null check(story ~ '^(monat|jahr):[0-9]{4}-(0[1-9]|1[0-2])$'),
 read_at timestamptz not null default now(),
 primary key(user_id,story)
);

alter table public.sec_story_reads enable row level security;
revoke all on table public.sec_story_reads from public,anon,authenticated,service_role;
grant select,insert,update on table public.sec_story_reads to authenticated;
grant select on table public.sec_story_reads to service_role;

create policy sec_story_reads_read on public.sec_story_reads for select to authenticated
 using(user_id=(select sec_private.actor_id()));
create policy sec_story_reads_insert on public.sec_story_reads for insert to authenticated
 with check(user_id=(select sec_private.actor_id()));
create policy sec_story_reads_update on public.sec_story_reads for update to authenticated
 using(user_id=(select sec_private.actor_id()))
 with check(user_id=(select sec_private.actor_id()));

-- Launch state: every monthly story up to October 2026 counts as watched, so the November 2026 closing is the one
-- that opens on its own at the first visit. Annual stories through November 2026 count as watched as well.
insert into public.sec_story_reads(user_id,story,read_at)
select a.user_id,s.story,now()
from public.sec_accounts a
cross join(
 select 'monat:'||to_char(m,'YYYY-MM') as story from generate_series(date '2025-01-01',date '2026-10-01',interval '1 month') m
 union all
 select 'jahr:'||to_char(m,'YYYY-MM') from generate_series(date '2025-01-01',date '2026-11-01',interval '1 month') m
) s
where a.role='sec'
on conflict do nothing;
