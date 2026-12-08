-- Behaviour tests for 0014_supervisor_approvals_admin.sql. Runs after edits_test.sql.

\set nina '\'00000000-0000-0000-0000-00000000000a\''
\set kai '\'00000000-0000-0000-0000-00000000000b\''
\set sup '\'00000000-0000-0000-0000-00000000000c\''

create function pg_temp.mk(p_user uuid, p_type int, p_book text, p_pc text) returns bigint
language sql as $$
  select (create_entries(p_user, format('[{"kind":"Template","transaction_type":%s,"book":"%s","entry_date":"2027-10-05","description":"t","lines":[
    {"account_code":"5130","debit":50,"profit_center":"%s"},{"account_code":"1140","credit":50}]}]', p_type, p_book, p_pc)::jsonb))[1]
$$;

-- A purchase by an Owner, for The Nest (not the Supervisor's own store): the Supervisor approves it
select pg_temp.mk(:nina, 12, 'Store', 'The Nest') as p1 \gset
select approve_entries(:sup, array[:p1::bigint]);
select pg_temp.check((select status from entries where id = :p1) = 'Approved', 'supervisor approves a purchase for any store');

-- Paying bills too (#14 supplier payment, #18 card payment, #44 combined payment)
select pg_temp.mk(:nina, 18, 'Store', 'GGC') as p2 \gset
select approve_entries(:sup, array[:p2::bigint]);
select pg_temp.check((select status from entries where id = :p2) = 'Approved', 'supervisor approves a card payment');

-- Not other kinds of entry (sales, payroll, loans…)
select pg_temp.mk(:nina, 1, 'Store', 'GGC') as p3 \gset
select pg_temp.expect_error(format('select approve_entries(%L, array[%s::bigint])', :sup, :p3), 'only an Owner can approve');
select pg_temp.mk(:nina, 22, 'Store', 'GGC') as p4 \gset
select pg_temp.expect_error(format('select approve_entries(%L, array[%s::bigint])', :sup, :p4), 'only an Owner can approve');

-- Never their own entry
select pg_temp.mk(:sup, 12, 'Store', 'GGC') as p5 \gset
select pg_temp.expect_error(format('select approve_entries(%L, array[%s::bigint])', :sup, :p5), 'approves their own entry');

-- Not in a book they aren't assigned to (this Supervisor has the Store book only)
select pg_temp.mk(:nina, 12, 'Commissary', 'GGC') as p6 \gset
select pg_temp.expect_error(format('select approve_entries(%L, array[%s::bigint])', :sup, :p6), 'only an Owner can approve');

-- A combined payment (#44) across both books posts two linked entries, approved together.
-- This Supervisor has the Store book only, so the Commissary half needs an Owner.
select (create_entries(:nina, '[
  {"kind":"Template","transaction_type":44,"book":"Store","profit_center":"GGC","entry_date":"2027-10-05","description":"combined","lines":[
    {"account_code":"2180","debit":30},{"account_code":"1140","credit":30}]},
  {"kind":"Template","transaction_type":44,"book":"Commissary","profit_center":"GGC","entry_date":"2027-10-05","description":"paid by the Store","lines":[
    {"account_code":"2100","debit":30},{"account_code":"1280","credit":30}]}]'::jsonb))[1] as c1 \gset
select pg_temp.check((select count(distinct group_id) = 1 and count(*) = 2 from entries where group_id = (select group_id from entries where id = :c1)), 'combined payment entries are linked');
select pg_temp.expect_error(format('select approve_entries(%L, array[%s::bigint])', :sup, :c1), 'only an Owner can approve');
select approve_entries(:kai, array[:c1::bigint]);
select pg_temp.check((select count(*) from entries where group_id = (select group_id from entries where id = :c1) and status = 'Approved') = 2, 'both books approved together');

-- Owners still approve everything
select approve_entries(:kai, array[:p3::bigint, :p5::bigint]);
select pg_temp.check((select count(*) from entries where id in (:p3, :p5) and status = 'Approved') = 2, 'owners approve as before');

select 'ALL SUPERVISOR APPROVAL TESTS PASSED' as result;
