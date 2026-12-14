-- Due dates set by hand on Payables (Owners, Admins and Supervisors), for any payable:
--   bill:<entry line id>      a supplier, card, SPayLater, reimbursement or other bill
--   inst:<installment id>     a loan installment (only when it's planned to be paid; the loan's own
--                             schedule, interest and current/long-term split don't change)
--   rent:<record>:<YYYY-MM>   one month of rent or another recurring payment
--   acct:<book>|<account>     a payable tracked by balance only
-- Approved entry lines are never changed: this overrides the due date they were entered with.

create table if not exists payable_due_dates (
  item_key text primary key check (item_key ~ '^(bill:\d+|inst:\d+|rent:[A-Za-z0-9]+:\d{4}-\d{2}|acct:(Store|Commissary)\|\d+)$'),
  due_date date not null,
  set_by uuid not null references app_users (id),
  set_at timestamptz not null default now()
);

alter table payable_due_dates enable row level security;
revoke all on payable_due_dates from public, anon, authenticated;
grant all on payable_due_dates to service_role;

-- Bills read through party_lines get the hand-set due date (Payables, sub-ledger ageing).
create or replace function party_lines(p_accounts text[], p_to date)
returns table (book book, account_code text, party_id text, party_name text, entry_id bigint,
               entry_date date, description text, debit numeric, credit numeric,
               line_id bigint, settles_line_id bigint, due_date date, memo text, source_document text)
language sql stable as $$
  select e.book, l.account_code, l.party_id, l.party_name, e.id, e.entry_date, e.description, l.debit, l.credit,
         l.id, l.settles_line_id, coalesce(d.due_date, l.due_date), l.memo, e.source_document
  from entry_lines l
  join entries e on e.id = l.entry_id
  left join payable_due_dates d on d.item_key = 'bill:' || l.id
  where e.status = 'Approved' and l.account_code = any (p_accounts) and e.entry_date <= p_to
    and not (e.kind = 'Reversal' and exists (
          select 1 from entries o where o.id = e.reverses_entry_id and o.status = 'Approved' and o.entry_date <= p_to))
    and not exists (select 1 from entries r where r.reverses_entry_id = e.id and r.status = 'Approved' and r.entry_date <= p_to)
  order by e.entry_date, e.id, l.line_no
$$;

grant execute on function party_lines(text[], date) to service_role;
