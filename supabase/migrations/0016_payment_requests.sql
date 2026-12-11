-- Requests for payment: Admins, Supervisors, Partners and Owners ask for payables to be paid;
-- an Owner checks the request and pays it (the payment entry is created from the request).
-- A payable can be in only one open request at a time, and once paid it leaves the payables list,
-- so it can't be requested again. Run after 0015_owner_self_approval.sql.

create table payment_requests (
  id bigserial primary key,
  -- Requested: waiting for an Owner. Paying: its payment entry is waiting for approval.
  status text not null default 'Requested' check (status in ('Requested', 'Paying', 'Paid', 'Rejected', 'Cancelled')),
  -- bills: supplier bills, card charges, loan installments… (paid in one #44 transfer); rent: one month of a recurring payment (#12).
  kind text not null check (kind in ('bills', 'rent')),
  pay_to text not null,
  suggested_paid_from text,
  needed_by date,
  note text,
  total numeric(14, 2) not null check (total > 0),
  requested_by uuid not null references app_users (id),
  requested_at timestamptz not null default now(),
  decided_by uuid references app_users (id),
  decided_at timestamptz,
  rejection_reason text,
  entry_ids bigint[] not null default '{}',
  constraint payment_requests_rejection_has_reason check (status <> 'Rejected' or coalesce(btrim(rejection_reason), '') <> '')
);
create index payment_requests_status_idx on payment_requests (status);

create table payment_request_items (
  request_id bigint not null references payment_requests (id) on delete cascade,
  -- The payable, as Payables names it: bill:<line id>, inst:<installment id>, rent:<recurring id>:<YYYY-MM>
  item_key text not null,
  label text,
  pay_to text,
  due_date date,
  amount numeric(14, 2) not null check (amount > 0),
  -- While the request is open (Requested or Paying), its payables can't be requested again.
  active boolean not null default true,
  primary key (request_id, item_key)
);
create unique index payment_request_items_one_open on payment_request_items (item_key) where active;

alter table payment_requests enable row level security;
alter table payment_request_items enable row level security;

-- Status changes keep the items' "open" flag in step, in the same statement.
create or replace function payment_request_items_sync() returns trigger
language plpgsql as $$
begin
  if new.status is distinct from old.status then
    update payment_request_items set active = new.status in ('Requested', 'Paying') where request_id = new.id;
  end if;
  return new;
end $$;

create trigger payment_requests_sync after update on payment_requests
  for each row execute function payment_request_items_sync();

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
