-- Behaviour tests for 0016_payment_requests.sql. Runs after owner_self_approval_test.sql.

\set nina '\'00000000-0000-0000-0000-00000000000a\''

insert into payment_requests (kind, pay_to, total, requested_by) values ('bills', 'Supplier', 100, :nina) returning id as r1 \gset
insert into payment_request_items (request_id, item_key, amount) values (:r1, 'bill:1', 100);

-- The same payable can't be in two open requests
insert into payment_requests (kind, pay_to, total, requested_by) values ('bills', 'Supplier', 100, :nina) returning id as r2 \gset
select pg_temp.expect_error(format('insert into payment_request_items (request_id, item_key, amount) values (%s, %L, 50)', :r2, 'bill:1'), 'payment_request_items_one_open');

-- Once the first request is rejected (or paid), its payables are free again
update payment_requests set status = 'Rejected', rejection_reason = 'wrong amount' where id = :r1;
select pg_temp.check((select not active from payment_request_items where request_id = :r1), 'rejected request frees its payables');
insert into payment_request_items (request_id, item_key, amount) values (:r2, 'bill:1', 50);
select pg_temp.check((select active from payment_request_items where request_id = :r2), 'payable requested again after rejection');

select pg_temp.expect_error(format('update payment_requests set status = %L where id = %s', 'Rejected', :r2), 'rejection_has_reason');

-- The app server (service_role, not a superuser) can read and write the tables
set role service_role;
insert into payment_requests (kind, pay_to, total, requested_by) values ('bills', 'Supplier', 10, :nina) returning id as r3 \gset
insert into payment_request_items (request_id, item_key, amount) values (:r3, 'bill:99', 10);
select pg_temp.check((select count(*) = 1 from payment_request_items pi join payment_requests p on p.id = pi.request_id where pi.item_key = 'bill:99'), 'service_role reads and writes payment requests');
reset role;

select 'ALL PAYMENT REQUEST TESTS PASSED' as result;
