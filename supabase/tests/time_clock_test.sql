-- Behaviour tests for 0018_time_clock.sql. Runs after payment_requests_test.sql.

-- The app server (service_role) can read and write every time clock table.
set role service_role;
insert into employees (full_name, status) values ('Test Cook', 'Regular') returning id as e1 \gset
insert into shift_schedule (employee_id, work_date, start_time) values (:e1, '2026-12-14', '07:00');
insert into shift_schedule (employee_id, work_date, start_time) values (:e1, '2026-12-15', null);
insert into time_punches (employee_id, work_date, role_code, time_in) values (:e1, '2026-12-14', 'COOK-AM', '2026-12-14 07:05+08') returning id as p1 \gset
update time_punches set time_out = '2026-12-14 17:00+08' where id = :p1;
insert into clock_devices (name, token_hash, created_by) values ('Counter tablet', 'abc', '00000000-0000-0000-0000-00000000000a');
select pg_temp.check((select count(*) = 14 from job_roles), 'service_role reads the seeded roles');
select pg_temp.check((select count(*) = 1 from time_punches where employee_id = :e1 and time_out is not null), 'service_role records a shift');
reset role;

-- Time out can't be before time in
select pg_temp.expect_error(format('update time_punches set time_out = %L where id = %s', '2026-12-14 06:00+08', :p1), 'time_punches_out_after_in');
-- Store roles carry a profit center; Commissary roles don't
select pg_temp.expect_error($$insert into job_roles (code, name, grp, day_rate, shift_hours, book, account_code) values ('X-1', 'X', 'Store', 500, 8, 'Store', '6100')$$, 'job_roles_store_has_pc');
-- Unknown role code
select pg_temp.expect_error(format('insert into time_punches (employee_id, work_date, role_code, time_in) values (%s, %L, %L, now())', :e1, '2026-12-16', 'NOPE'), 'foreign key');
-- The browser roles can't touch the tables
set role authenticated;
select pg_temp.expect_error('select * from employees', 'permission denied');
reset role;

select 'ALL TIME CLOCK TESTS PASSED' as result;
