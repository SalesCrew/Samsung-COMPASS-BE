-- Sales races: extra Samsung targets per market (HE, IM) shown as their own block below the weekly trackers.
-- Stored per market, never as weekly snapshots, so a race file can never replace a tracker stand.
-- Market-level only: store name and numbers. The SEC/HOURS columns of the source file are not stored.
-- SECs and supervisors read through the backend, which returns only the row of the viewed market.
create table public.sec_sales_races(
 id uuid primary key default gen_random_uuid(),
 department_id text not null references public.sec_departments(id),
 name text not null,
 race_key text not null,
 starts_on date not null,
 ends_on date not null,
 data_from date,
 as_of date not null,
 source_updated_at timestamp,
 progress numeric,
 categories jsonb not null,
 markets jsonb not null,
 filename text not null,
 source_hash text not null,
 status text not null default 'published',
 published_by uuid not null,
 published_at timestamptz not null default now(),
 hidden_by uuid,
 hidden_at timestamptz,
 constraint sec_sales_races_department check(department_id in ('HE','IM')),
 constraint sec_sales_races_period check(ends_on>=starts_on and as_of>=starts_on and as_of<=ends_on and (data_from is null or data_from<=as_of)),
 constraint sec_sales_races_status check(status in ('published','hidden') and (status='hidden')=(hidden_at is not null)),
 constraint sec_sales_races_progress check(progress is null or progress between 0 and 1),
 constraint sec_sales_races_shape check(jsonb_typeof(categories)='array' and jsonb_array_length(categories) between 1 and 20
  and jsonb_typeof(markets)='array' and jsonb_array_length(markets) between 1 and 500),
 constraint sec_sales_races_text check(length(btrim(name)) between 1 and 200 and length(race_key) between 1 and 200
  and length(filename) between 1 and 300 and source_hash ~ '^[0-9a-f]{64}$'),
 constraint sec_sales_races_source unique(department_id,source_hash)
);
create index sec_sales_races_current on public.sec_sales_races(department_id,ends_on,as_of desc,published_at desc);
alter table public.sec_sales_races enable row level security;
revoke all on table public.sec_sales_races from public,anon,authenticated,service_role;
grant select on table public.sec_sales_races to authenticated,service_role;
create policy sec_sales_races_read on public.sec_sales_races for select to authenticated
 using(department_id=any((select sec_private.department_scope())::text[]));

create function sec_private.publish_sales_race(p_race jsonb) returns public.sec_sales_races
 language plpgsql security definer set search_path='' as $$
declare result public.sec_sales_races; dept text:=p_race->>'department'; item jsonb;
begin
 if dept is null or dept not in ('HE','IM') or not dept=any(sec_private.department_scope())
 then raise exception 'Department not permitted' using errcode='42501'; end if;
 if jsonb_typeof(p_race->'categories') is distinct from 'array' or jsonb_typeof(p_race->'markets') is distinct from 'array'
  or coalesce(btrim(p_race->>'name'),'')='' or coalesce(btrim(p_race->>'raceKey'),'')=''
 then raise exception 'Invalid sales race'; end if;
 if (p_race->>'asOf')::date > (now() at time zone 'Europe/Vienna')::date then raise exception 'Future stands cannot be published'; end if;
 for item in select value from jsonb_array_elements(p_race->'categories') loop
  if jsonb_typeof(item) is distinct from 'object' or coalesce(item->>'key','')='' or coalesce(item->>'label','')=''
   or (item ? 'weight' and jsonb_typeof(item->'weight') not in ('number','null'))
  then raise exception 'Invalid sales race category'; end if;
 end loop;
 for item in select value from jsonb_array_elements(p_race->'markets') loop
  -- Market rows carry figures only: no person names, IDs or staffing labels.
  if jsonb_typeof(item) is distinct from 'object' or coalesce(btrim(item->>'store'),'')=''
   or jsonb_typeof(item->'results') is distinct from 'array'
   or exists(select 1 from jsonb_object_keys(item) k where k not in ('store','index','results','overall','cutoff'))
  then raise exception 'Invalid sales race market'; end if;
 end loop;
 perform pg_advisory_xact_lock(hashtext('sec_sales_race:'||dept||':'||(p_race->>'raceKey')));
 select * into result from public.sec_sales_races where department_id=dept and source_hash=p_race->>'sourceHash' for update;
 if result.id is not null then
  -- The same file again: show it again if it was hidden, otherwise nothing changes.
  if result.status='hidden' then
   update public.sec_sales_races set status='published',hidden_at=null,hidden_by=null,published_at=now(),published_by=sec_private.actor_id()
    where id=result.id returning * into result;
   perform sec_private.audit(dept,'sales_race.republished','sales_race',result.id,jsonb_build_object('name',result.name,'as_of',result.as_of));
  end if;
  return result;
 end if;
 insert into public.sec_sales_races(department_id,name,race_key,starts_on,ends_on,data_from,as_of,source_updated_at,progress,categories,markets,filename,source_hash,published_by)
 values(dept,btrim(p_race->>'name'),p_race->>'raceKey',(p_race->>'startsOn')::date,(p_race->>'endsOn')::date,(p_race->>'dataFrom')::date,(p_race->>'asOf')::date,
  (p_race->>'sourceUpdatedAt')::timestamp,(p_race->>'progress')::numeric,p_race->'categories',p_race->'markets',p_race->>'filename',p_race->>'sourceHash',sec_private.actor_id())
 returning * into result;
 perform sec_private.audit(dept,'sales_race.published','sales_race',result.id,
  jsonb_build_object('name',result.name,'as_of',result.as_of,'markets',jsonb_array_length(result.markets)));
 return result;
end $$;

create function sec_private.hide_sales_race(p_department text,p_race_key text) returns integer
 language plpgsql security definer set search_path='' as $$
declare n integer;
begin
 if p_department is null or not p_department=any(sec_private.department_scope()) then raise exception 'Department not permitted' using errcode='42501'; end if;
 perform pg_advisory_xact_lock(hashtext('sec_sales_race:'||p_department||':'||p_race_key));
 update public.sec_sales_races set status='hidden',hidden_at=now(),hidden_by=sec_private.actor_id()
  where department_id=p_department and race_key=p_race_key and status='published';
 get diagnostics n=row_count;
 if n>0 then perform sec_private.audit(p_department,'sales_race.hidden','sales_race',null,jsonb_build_object('race_key',p_race_key,'rows',n)); end if;
 return n;
end $$;

create function public.sec_publish_sales_race(p_race jsonb) returns public.sec_sales_races
 language sql security invoker set search_path='' as $$ select sec_private.publish_sales_race(p_race) $$;
create function public.sec_hide_sales_race(p_department text,p_race_key text) returns integer
 language sql security invoker set search_path='' as $$ select sec_private.hide_sales_race(p_department,p_race_key) $$;

revoke all on function sec_private.publish_sales_race(jsonb),sec_private.hide_sales_race(text,text),
 public.sec_publish_sales_race(jsonb),public.sec_hide_sales_race(text,text) from public,anon,service_role;
grant execute on function sec_private.publish_sales_race(jsonb),sec_private.hide_sales_race(text,text),
 public.sec_publish_sales_race(jsonb),public.sec_hide_sales_race(text,text) to authenticated;
