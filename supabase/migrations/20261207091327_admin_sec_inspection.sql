-- Reuse the read-only supervisor projection for verified app administrators.
-- No account, table-policy, mutation privilege, or other role is changed.

do $guard$ begin if not exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='sec_private' and p.proname='dashboard_assignment' and md5(regexp_replace(p.prosrc,'\s','','g'))='4bc6dce82e7eb4ee64a350d85049d151') then raise exception 'Function changed: dashboard_assignment';end if;end $guard$;

CREATE OR REPLACE FUNCTION sec_private.dashboard_assignment(p_assignment uuid)
 RETURNS sec_assignments
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare result public.sec_assignments;
begin
 if sec_private.is_supervisor() or sec_private.is_app_admin() then
  select s.* into result from public.sec_assignments s join public.sec_accounts u
   on u.person_id=s.person_id and u.primary_department=s.department_id
   and (s.department_id<>'DA' or u.setting=s.setting)
  where s.id=p_assignment and s.archived_at is null and u.role='sec' and u.active and not u.is_test;
 else
  select s.* into result from public.sec_assignments s join public.sec_accounts u on u.user_id=sec_private.actor_id()
  where s.id=p_assignment and s.archived_at is null and s.person_id=sec_private.actor_person()
   and s.department_id=u.primary_department and (s.department_id<>'DA' or s.setting=u.setting);
 end if;
 if result.id is null then raise exception 'SEC assignment not permitted' using errcode='42501'; end if;
 return result;
end $function$;

do $guard$ begin if not exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='sec_private' and p.proname='supervisor_dashboard' and md5(regexp_replace(p.prosrc,'\s','','g'))='741e5cd8685fe608ce13e9808ea458b9') then raise exception 'Function changed: supervisor_dashboard';end if;end $guard$;

CREATE OR REPLACE FUNCTION sec_private.supervisor_dashboard(p_assignment uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare a public.sec_assignments; u public.sec_accounts; reports jsonb; weekly jsonb; assignments jsonb; premium_rows jsonb; receipts jsonb; rankings jsonb; history jsonb; content jsonb;
begin
 if not (sec_private.is_supervisor() or sec_private.is_app_admin()) then raise exception 'Supervisor access required' using errcode='42501'; end if;
 if p_assignment is null then
  p_assignment:=(sec_private.supervisor_directory()->0->>'assignment_id')::uuid;
  if p_assignment is null then
   return jsonb_build_object('subject',null,'assignments','[]'::jsonb,'reports','[]'::jsonb,'weekly','[]'::jsonb,
    'premiumRows','[]'::jsonb,'pointHistory','[]'::jsonb,'read','[]'::jsonb,'rankings','{}'::jsonb);
  end if;
 end if;
 a:=sec_private.dashboard_assignment(p_assignment);
 history:=sec_private.dashboard_history(a.id);content:=history->'content';
 select * into strict u from public.sec_accounts c where c.person_id=a.person_id and c.role='sec' and c.active and not c.is_test;
 select coalesce(jsonb_agg(to_jsonb(s) order by s.created_at,s.id),'[]'::jsonb) into assignments
 from public.sec_assignments s where s.archived_at is null and s.person_id=a.person_id and s.department_id=u.primary_department and (s.department_id<>'DA' or s.setting=u.setting);
 select coalesce(jsonb_agg(to_jsonb(r) order by r.published_at,r.id),'[]'::jsonb) into reports
 from public.sec_monthly_reports r where r.assignment_id=a.id;
 select coalesce(jsonb_agg(to_jsonb(w) order by w.published_at,w.id),'[]'::jsonb) into weekly
 from public.sec_weekly_snapshots w where w.assignment_id=a.id;
 -- Project only fields consumed by the shared premium aggregation.
 select coalesce(jsonb_agg(jsonb_build_object('id',r.id,'person_id',r.person_id,'department_id',r.department_id,
  'assignment_id',r.assignment_id,'month',r.month,'revision',r.revision,
  'payload',jsonb_build_object('premium',r.payload->'premium','extras',r.payload->'extras','extrasAvailable',r.payload->'extrasAvailable'))),'[]'::jsonb)
 into premium_rows from public.sec_monthly_reports r where r.person_id=a.person_id and r.department_id=a.department_id and ((history->>'historyScope')<>'assignment' or r.assignment_id=a.id) and exists(select 1 from public.sec_assignments x where x.id=r.assignment_id and x.archived_at is null);
 if content is not null then reports:=content->'reports';weekly:=content->'weekly';premium_rows:=content->'premiumRows';end if;
 select coalesce(jsonb_agg(jsonb_build_object('report_id',r.report_id)),'[]'::jsonb) into receipts
 from public.sec_read_receipts r join public.sec_monthly_reports m on m.id=r.report_id
 where r.user_id=u.user_id and m.id in(select(v->>'id')::uuid from jsonb_array_elements(reports)e(v));
 select coalesce(jsonb_object_agg(to_char(m.month,'YYYY-MM'),case when history->>'historyScope'='assignment' then jsonb_build_object('pool',0,'rank',null,'outsideTopTen',false,'reason','market-scope') else sec_private.own_rank(a.id,m.month) end),'{}'::jsonb) into rankings
 from(select distinct(v->>'month')::date as month from jsonb_array_elements(reports)e(v))m;
 return jsonb_build_object('subject',jsonb_build_object('person_id',a.person_id,'display_name',coalesce(nullif(btrim(u.display_name),''),(select p.name from public.sec_people p where p.id=a.person_id)),
  'primary_department',u.primary_department,'setting',u.setting),'assignments',assignments,'selectedAssignment',a.id,
  'reports',reports,'weekly',weekly,'pointHistory',history->'pointHistory','levelHistory',history->'levelHistory','historyScope',history->>'historyScope','premiumRows',premium_rows,'read',receipts,'rankings',rankings)||case when content is null then '{}'::jsonb else jsonb_build_object('marketLineage',content->'marketLineage') end;
end $function$;

do $guard$ begin if not exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='sec_private' and p.proname='supervisor_directory' and md5(regexp_replace(p.prosrc,'\s','','g'))='286c97872aaa1383d2f08b5915b413c4') then raise exception 'Function changed: supervisor_directory';end if;end $guard$;

CREATE OR REPLACE FUNCTION sec_private.supervisor_directory()
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare result jsonb;
begin
 if not (sec_private.is_supervisor() or sec_private.is_app_admin()) then raise exception 'Supervisor access required' using errcode='42501'; end if;
 select coalesce(jsonb_agg(jsonb_build_object(
  'assignment_id',s.id,'person_id',s.person_id,'name',coalesce(nullif(btrim(u.display_name),''),nullif(btrim(p.name),''),'SEC ohne Namen'),
  'department_id',s.department_id,'setting',s.setting,'market',s.market
 ) order by s.department_id,lower(coalesce(nullif(btrim(u.display_name),''),p.name)),s.market,s.id),'[]'::jsonb)
 into result from public.sec_accounts u join public.sec_people p on p.id=u.person_id
 join public.sec_assignments s on s.person_id=u.person_id and s.department_id=u.primary_department
  and (s.department_id<>'DA' or s.setting=u.setting)
 where u.role='sec' and u.active and not u.is_test and s.archived_at is null;
 return result;
end $function$;

do $guard$ begin if not exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='sec_private' and p.proname='supervisor_group_source' and md5(regexp_replace(p.prosrc,'\s','','g'))='9e96ec89b1565411c48023a1e491c9a2') then raise exception 'Function changed: supervisor_group_source';end if;end $guard$;

CREATE OR REPLACE FUNCTION sec_private.supervisor_group_source(p_department text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare members jsonb;reports jsonb;weekly jsonb;premiums jsonb;points jsonb;
begin
 if not (sec_private.is_supervisor() or sec_private.is_app_admin()) then raise exception 'Supervisor access required' using errcode='42501';end if;
 if p_department is null or p_department<>all(array['HE','DA','IM','LH','ST']) then raise exception 'Invalid division' using errcode='22023';end if;
 select coalesce(jsonb_agg(jsonb_build_object('person_id',u.person_id,'setting',u.setting)),'[]'::jsonb) into members
 from public.sec_accounts u where u.role='sec' and u.active and not u.is_test and u.person_id is not null and u.primary_department=p_department
 and exists(select 1 from public.sec_assignments a where a.person_id=u.person_id and a.department_id=p_department and a.archived_at is null and (p_department<>'DA' or a.setting=u.setting));
 select coalesce(jsonb_agg(to_jsonb(r)),'[]'::jsonb) into reports from public.sec_monthly_reports r
 join public.sec_assignments a on a.id=r.assignment_id
 join public.sec_accounts u on u.person_id=a.person_id and u.primary_department=a.department_id
 where a.department_id=p_department and a.archived_at is null and (p_department<>'DA' or a.setting=u.setting) and u.role='sec' and u.active and not u.is_test;
 select coalesce(jsonb_agg(to_jsonb(w)),'[]'::jsonb) into weekly from public.sec_weekly_snapshots w
 join public.sec_assignments a on a.id=w.assignment_id
 join public.sec_accounts u on u.person_id=a.person_id and u.primary_department=a.department_id
 where a.department_id=p_department and a.archived_at is null and (p_department<>'DA' or a.setting=u.setting) and u.role='sec' and u.active and not u.is_test;
 select coalesce(jsonb_agg(jsonb_build_object('id',r.id,'person_id',r.person_id,'assignment_id',r.assignment_id,
  'department_id',r.department_id,'month',r.month,'revision',r.revision,'payload',r.payload-'metrics'-'qualitative'-'changed')),'[]'::jsonb)
 into premiums from public.sec_monthly_reports r where r.department_id=p_department and exists(select 1 from public.sec_assignments x where x.id=r.assignment_id and x.archived_at is null) and exists(
  select 1 from jsonb_array_elements(members) m where (m->>'person_id')::uuid=r.person_id);
 select coalesce(jsonb_agg(jsonb_build_object('person_id',u.person_id,'history',sec_private.own_point_history(a.id))),'[]'::jsonb) into points
 from public.sec_accounts u join lateral (select s.id from public.sec_assignments s where s.archived_at is null and s.person_id=u.person_id and s.department_id=u.primary_department
  and (s.department_id<>'DA' or s.setting=u.setting) order by s.created_at,s.id limit 1) a on true
 where u.role='sec' and u.active and not u.is_test and u.primary_department=p_department;
 return jsonb_build_object('members',members,'reports',reports,'weekly',weekly,'premiumRows',premiums,'pointHistory',points);
end $function$;
