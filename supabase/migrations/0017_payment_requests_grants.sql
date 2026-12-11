-- 0016 created the payment request tables without granting them to the app server, so
-- Payables and Payment requests failed with "Database error". Like every other ledger table,
-- only the server (service_role) may read or write them. Run after 0016_payment_requests.sql.

revoke all on payment_requests, payment_request_items from public, anon, authenticated;
grant all on payment_requests, payment_request_items to service_role;
grant usage, select on sequence payment_requests_id_seq to service_role;
