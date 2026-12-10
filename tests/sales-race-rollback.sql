-- Sales race publication, idempotency, hiding and access. Every synthetic identity and race is rolled back.
begin;
create temporary table race_actor(n integer,user_id uuid,session_id uuid,person_id uuid);
insert into race_actor select n,gen_random_uuid(),gen_random_uuid(),gen_random_uuid() from generate_series(1,3) n;
insert into auth.users(id,email,email_confirmed_at) select user_id,'race-'||user_id||'@example.invalid',now() from race_actor;
insert into auth.sessions(id,user_id) select session_id,user_id from race_actor;
insert into public.sec_people(id,external_id,name) select person_id,'race-'||person_id,'Synthetic race subject' from race_actor where n=3;
insert into public.sec_accounts(user_id,email,display_name,role,department_ids,primary_department,person_id,must_change_password,is_test,active)
 select user_id,'race-'||user_id||'@example.invalid','Synthetic race verifier',case n when 1 then 'app_admin' when 2 then 'department_admin' else 'sec' end,
 case n when 1 then '{}'::text[] when 2 then array['HE'] else array['IM'] end,case when n=3 then 'IM' else null end,case when n=3 then person_id else null end,false,true,true from race_actor;
grant select on race_actor to authenticated;
create temporary table race_payload(department text,payload jsonb);
insert into race_payload values('HE',jsonb_build_object('department','HE','name','Synthetic Race','raceKey','synthetic race','startsOn','2006-12-01','endsOn','2006-12-31',
 'dataFrom','2006-12-01','asOf','2006-12-07','sourceUpdatedAt','2006-12-08T13:10:02','progress',0.23,'filename','HE Tracker_Synthetic.xlsx','sourceHash',repeat('a',64),
 'categories',jsonb_build_array(jsonb_build_object('key','tv','label','TV','unit','Stk.','weight',1)),
 'markets',jsonb_build_array(jsonb_build_object('store','Synthetic Market','index',1,'results',jsonb_build_array(jsonb_build_object('key','tv','target',10,'sellout',1,'actual',1,'achievement',0.1)),'overall',0.1,'cutoff',0.1))));
grant select on race_payload to authenticated;

-- App admin: publish, same file again, invalid market row, hide, republish.
select set_config('request.jwt.claims',jsonb_build_object('sub',user_id,'role','authenticated','session_id',session_id,'aal','aal1')::text,true) from race_actor where n=1;
set local role authenticated;
do $$declare race public.sec_sales_races;again public.sec_sales_races;p jsonb:=(select payload from race_payload);begin
 race:=public.sec_publish_sales_race(p);again:=public.sec_publish_sales_race(p);
 if race.id<>again.id or race.status<>'published' then raise exception 'Same file must not create a second stand';end if;
 begin perform public.sec_publish_sales_race(jsonb_set(p,'{markets,0,sec}','"Anna Beispiel"'));raise exception 'Person data accepted';exception when raise_exception then if sqlerrm='Person data accepted' then raise; end if; end;
 begin perform public.sec_publish_sales_race(jsonb_set(jsonb_set(p,'{asOf}','"2999-01-01"'),'{sourceHash}',to_jsonb(repeat('b',64))));raise exception 'Future stand accepted';exception when raise_exception or check_violation then if sqlerrm='Future stand accepted' then raise; end if; end;
 if public.sec_hide_sales_race('HE','synthetic race')<>1 then raise exception 'Hide must affect the published stand';end if;
 if (select status from public.sec_sales_races where id=race.id)<>'hidden' then raise exception 'Race not hidden';end if;
 again:=public.sec_publish_sales_race(p);
 if again.id<>race.id or again.status<>'published' or again.hidden_at is not null then raise exception 'Same file must show the race again';end if;
 if (select count(*) from public.sec_audit_events where resource_type='sales_race' and actor_id=(select user_id from race_actor where n=1))<3 then raise exception 'Audit missing';end if;
end $$;
reset role;

-- HE department admin: may read HE, may not publish IM.
select set_config('request.jwt.claims',jsonb_build_object('sub',user_id,'role','authenticated','session_id',session_id,'aal','aal1')::text,true) from race_actor where n=2;
set local role authenticated;
do $$declare p jsonb:=(select payload from race_payload);begin
 if (select count(*) from public.sec_sales_races where race_key='synthetic race')<>1 then raise exception 'HE admin must read HE races';end if;
 begin perform public.sec_publish_sales_race(jsonb_set(jsonb_set(p,'{department}','"IM"'),'{sourceHash}',to_jsonb(repeat('c',64))));raise exception 'Foreign department accepted';
 exception when insufficient_privilege then null; end;
end $$;
reset role;

-- SEC: no direct read of other markets and no publication.
select set_config('request.jwt.claims',jsonb_build_object('sub',user_id,'role','authenticated','session_id',session_id,'aal','aal1')::text,true) from race_actor where n=3;
set local role authenticated;
do $$declare p jsonb:=(select payload from race_payload);begin
 if exists(select 1 from public.sec_sales_races) then raise exception 'SEC must not read race rows directly';end if;
 begin perform public.sec_publish_sales_race(jsonb_set(jsonb_set(p,'{department}','"IM"'),'{sourceHash}',to_jsonb(repeat('d',64))));raise exception 'SEC publication accepted';
 exception when insufficient_privilege then null; end;
 begin perform public.sec_hide_sales_race('IM','synthetic race');raise exception 'SEC hide accepted';exception when insufficient_privilege then null; end;
end $$;
reset role;
set local role anon;
do $$begin
 begin perform public.sec_publish_sales_race('{}'::jsonb);raise exception 'Anonymous publication accepted';exception when insufficient_privilege then null; end;
end $$;
reset role;
select 'sales race rollback checks passed' as result;
rollback;
