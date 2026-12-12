-- Cash advances are paid back a fixed amount each payday. This is that amount per employee;
-- payroll deducts it (never more than what's still owed) unless the admin team sets another
-- amount for a pay period. Empty means no fixed amount: the whole balance is deducted.

alter table employees add column if not exists advance_per_payday numeric(14, 2)
  check (advance_per_payday is null or advance_per_payday >= 0);
