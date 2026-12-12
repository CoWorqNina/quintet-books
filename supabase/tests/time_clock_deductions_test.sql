-- 0019: employees.party_id and payroll_deductions, used by the Worker as service_role.
begin;
set local role service_role;
do $$
declare emp bigint;
begin
  insert into employees (full_name, party_id) values ('Test Person', 'recTEST0001') returning id into emp;
  begin
    insert into employees (full_name, party_id) values ('Someone Else', 'recTEST0001');
    raise exception 'two employees linked to one party';
  exception when unique_violation then null;
  end;
  update employees set advance_per_payday = 500 where id = emp;
  begin
    update employees set advance_per_payday = -1 where id = emp;
    raise exception 'negative advance per payday allowed';
  exception when check_violation then null;
  end;
  insert into payroll_deductions (period_from, employee_id, book, account_code, amount) values ('2026-12-01', emp, 'Store', '1242', 500);
  insert into payroll_deductions (period_from, employee_id, book, account_code, amount) values ('2026-12-01', emp, 'Store', '1242', 300)
    on conflict (period_from, employee_id, book, account_code) do update set amount = excluded.amount;
  if (select amount from payroll_deductions where employee_id = emp) <> 300 then raise exception 'upsert failed'; end if;
  begin
    insert into payroll_deductions (period_from, employee_id, book, account_code, amount) values ('2026-12-01', emp, 'Store', '1243', -1);
    raise exception 'negative deduction allowed';
  exception when check_violation then null;
  end;
end $$;
reset role;
set local role authenticated;
do $$
begin
  perform 1 from payroll_deductions;
  raise exception 'authenticated can read payroll_deductions';
exception when insufficient_privilege then null;
end $$;
rollback;
select 'ALL TIME CLOCK DEDUCTION TESTS PASSED' as result;
