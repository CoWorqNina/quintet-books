-- Behaviour tests for 0015_owner_self_approval.sql. Runs after supervisor_approvals_test.sql.

\set nina '\'00000000-0000-0000-0000-00000000000a\''
\set sup '\'00000000-0000-0000-0000-00000000000c\''

-- An Owner approves their own entry
select (create_entries(:nina, '[{"kind":"Free-form","book":"Store","entry_date":"2027-10-06","reason":"test",
  "lines":[{"account_code":"1140","debit":20},{"account_code":"1110","credit":20}]}]'))[1] as o1 \gset
select approve_entries(:nina, array[:o1::bigint]);
select pg_temp.check((select status = 'Approved' and approved_by = created_by from entries where id = :o1), 'owner approves own entry');

-- A Supervisor still can't
select (create_entries(:sup, '[{"kind":"Template","transaction_type":12,"book":"Store","entry_date":"2027-10-06","description":"t","lines":[
  {"account_code":"5130","debit":20,"profit_center":"GGC"},{"account_code":"1140","credit":20}]}]'))[1] as o2 \gset
select pg_temp.expect_error(format('select approve_entries(%L, array[%s::bigint])', :sup, :o2), 'approves their own entry');

select 'ALL OWNER SELF-APPROVAL TESTS PASSED' as result;
