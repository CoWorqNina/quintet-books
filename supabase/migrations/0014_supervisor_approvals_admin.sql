-- Access changes (Nov 2026):
--   * New role Admin: enters any form and daily reports for approval; sees sub-ledgers and payables.
--   * Supervisors may approve expense and payable entries (any store, never their own):
--     #11 Petty Cash Expense, #12 Purchase – Paid, #13 Purchase – On Credit, #14 Supplier Payment,
--     #16 Advance Applied on Delivery, #17 Personal-Fund Purchase, #18 Card/SPayLater/Reimbursement
--     Payment, #30 Small Item, #44 Combined Payment. Everything else still needs an Owner.
-- Run once in the Supabase SQL Editor.

alter type app_role add value if not exists 'Admin';

create or replace function supervisor_approvable(p_type smallint) returns boolean
language sql immutable as $$
  select p_type in (11, 12, 13, 14, 16, 17, 18, 30, 44)
$$;

-- A Supervisor may approve a template entry of those types in a book they're assigned to.
create or replace function supervisor_may_approve(p_user uuid, p_kind entry_kind, p_type smallint, p_book book) returns boolean
language sql stable as $$
  select p_kind = 'Template' and coalesce(supervisor_approvable(p_type), false)
     and exists (select 1 from app_users where id = p_user and active and role = 'Supervisor' and p_book = any (books))
$$;

create or replace function entries_guard() returns trigger
language plpgsql as $$
declare
  p periods;
begin
  if tg_op = 'DELETE' then
    raise exception 'Entries are never deleted; cancel or reverse instead' using errcode = 'P0001';
  end if;

  select * into p from periods where key = new.period_key;
  if p.status = 'Final' then
    raise exception 'Period % is closed; post the correction in the current open month', new.period_key
      using errcode = 'P0001';
  end if;

  if tg_op = 'INSERT' then
    if new.status not in ('Draft', 'Submitted') then
      raise exception 'New entries start as Draft or Submitted' using errcode = 'P0001';
    end if;
    return new;
  end if;

  -- UPDATE
  if old.status in ('Approved', 'Cancelled') then
    raise exception 'Entry % is % and cannot change', old.id, old.status using errcode = 'P0001';
  end if;
  if new.created_by <> old.created_by or new.created_at <> old.created_at or new.kind <> old.kind then
    raise exception 'Creator, creation time and kind cannot change' using errcode = 'P0001';
  end if;
  if old.period_key <> new.period_key
     and exists (select 1 from periods where key = old.period_key and status = 'Final') then
    raise exception 'Period % is closed', old.period_key using errcode = 'P0001';
  end if;

  if new.status <> old.status then
    if not (
      (old.status = 'Draft' and new.status in ('Submitted', 'Cancelled')) or
      (old.status = 'Submitted' and new.status in ('Draft', 'Approved', 'Rejected', 'Cancelled')) or
      (old.status = 'Rejected' and new.status in ('Draft', 'Cancelled'))
    ) then
      raise exception 'Cannot move entry % from % to %', old.id, old.status, new.status using errcode = 'P0001';
    end if;

    if new.status in ('Submitted', 'Approved') then
      perform assert_balanced(new.id);
    end if;

    if new.status = 'Approved' then
      if new.approved_by is null then
        raise exception 'Approval needs an approver' using errcode = 'P0001';
      end if;
      if user_role(new.approved_by) is distinct from 'Owner'
         and not (user_role(new.approved_by) = 'Supervisor' and supervisor_may_approve(new.approved_by, new.kind, new.transaction_type, new.book)) then
        raise exception 'Entry %: only an Owner can approve this entry', new.id using errcode = 'P0001';
      end if;
      new.approved_at := coalesce(new.approved_at, now());
    end if;
  end if;

  new.updated_at := now();
  return new;
end $$;
