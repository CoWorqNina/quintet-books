-- 0021: hand-set due dates override a bill's due date in party_lines; service_role only.
begin;
do $$
declare u uuid; e bigint; l bigint;
begin
  select id into u from app_users limit 1;
  if u is null then
    insert into app_users (id, email, full_name, role) values (gen_random_uuid(), 'due@test', 'Due Test', 'Owner') returning id into u;
  end if;
  select p.line_id, p.entry_id into l, e from party_lines(array(select distinct account_code from entry_lines), '9999-12-31') p limit 1;
  if l is null then
    raise notice 'no approved lines in the fixture; checking the table only';
  else
    insert into payable_due_dates (item_key, due_date, set_by) values ('bill:' || l, '2031-01-31', u);
    if not exists (select 1 from party_lines(array[(select account_code from entry_lines where id = l)], '9999-12-31') p where p.line_id = l and p.due_date = '2031-01-31') then
      raise exception 'override not applied in party_lines';
    end if;
  end if;
  insert into payable_due_dates (item_key, due_date, set_by) values ('inst:5', '2031-02-01', u), ('rent:recAbc123:2026-12', '2031-02-02', u), ('acct:Store|2120', '2031-02-03', u);
  begin
    insert into payable_due_dates (item_key, due_date, set_by) values ('nonsense', '2031-01-01', u);
    raise exception 'bad key allowed';
  exception when check_violation then null;
  end;
end $$;
set local role authenticated;
do $$
begin
  perform 1 from payable_due_dates;
  raise exception 'authenticated can read payable_due_dates';
exception when insufficient_privilege then null;
end $$;
rollback;
select 'ALL PAYABLE DUE DATE TESTS PASSED' as result;
