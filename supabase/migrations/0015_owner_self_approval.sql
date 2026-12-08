-- Owners may approve their own entries (there are two, and they asked to). Everyone else still
-- needs someone else to approve: a Supervisor never approves an entry they made.
-- Run after 0014_supervisor_approvals_admin.sql.

alter table entries drop constraint if exists entries_no_self_approval;

create or replace function entries_self_approval_guard() returns trigger
language plpgsql as $$
begin
  if new.status = 'Approved' and old.status is distinct from 'Approved'
     and new.approved_by = new.created_by and user_role(new.approved_by) is distinct from 'Owner' then
    raise exception 'Entry %: nobody but an Owner approves their own entry', new.id using errcode = 'P0001';
  end if;
  return new;
end $$;

drop trigger if exists entries_self_approval on entries;
create trigger entries_self_approval before update on entries
  for each row execute function entries_self_approval_guard();

revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on all functions in schema public to service_role;
