-- Time clock ↔ the People list, and payroll deductions.
--
-- employees.party_id links a time clock employee to their Employee record in the People list
-- (Airtable record ID, the same party_id the ledger puts on food charges, cash advances and
-- shortages in 1241-1244). Payroll reads those balances and deducts them on the payroll
-- accrual (#22).
--
-- payroll_deductions keeps what the admin team chose to deduct for a pay period when it isn't
-- the full balance (e.g. a cash advance paid off over several paydays).

alter table employees add column if not exists party_id text unique;

create table if not exists payroll_deductions (
  period_from date not null,
  employee_id bigint not null references employees (id),
  book book not null,
  account_code text not null,
  amount numeric(14, 2) not null check (amount >= 0),
  updated_by uuid references app_users (id),
  updated_at timestamptz not null default now(),
  primary key (period_from, employee_id, book, account_code)
);

alter table payroll_deductions enable row level security;
revoke all on payroll_deductions from public, anon, authenticated;
grant all on payroll_deductions to service_role;
