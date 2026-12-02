-- A tracker belongs to its campaign month even when its EDI week crosses a boundary.
-- Monthly closing dates keep their existing constraint.
alter table public.sec_imports
  drop constraint sec_imports_check,
  add constraint sec_imports_check check (
    case when phase = 'MONTH_FINALIZATION' then date_trunc('month', as_of)::date = month
    else as_of >= month - 6 and as_of < (month + interval '1 month')::date + 6 end
  );

alter table public.sec_weekly_snapshots
  drop constraint sec_weekly_snapshots_check,
  add constraint sec_weekly_snapshots_check check (
    as_of >= month - 6 and as_of < (month + interval '1 month')::date + 6
  );
