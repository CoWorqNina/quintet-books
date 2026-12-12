-- Time clock: employees time in and out on a shared tablet (name + 4-digit code, the role they
-- work that day, a photo). The admin team lays out a weekly schedule; late arrivals, early
-- departures and approved overtime turn each day's rate into pay for the pay period
-- (1st–15th paid on the 20th, 16th–end paid on the 5th). Employees can sign in to see only
-- their own time and pay. Run after 0017_payment_requests_grants.sql.

-- Employee logins: may see their own time and pay, nothing else (enforced by the app server).
alter type app_role add value if not exists 'Employee';

-- What someone works as on a given day, and what it pays: a day rate for a full shift.
-- Wages are charged to the role's book, salary account and profit center.
create table job_roles (
  code text primary key check (code ~ '^[A-Z0-9-]{2,20}$'),
  name text not null check (btrim(name) <> ''),
  grp text not null,
  day_rate numeric(10, 2) not null check (day_rate > 0),
  shift_hours numeric(4, 2) not null check (shift_hours > 0 and shift_hours <= 16),
  book book not null,
  account_code text not null,
  profit_center profit_center check (profit_center is null or profit_center <> 'Shared'),
  -- Trainee roles are for probationary employees only (and regular employees never see them).
  trainee boolean not null default false,
  -- Restricted roles show only for employees who were given them (employees.extra_roles).
  restricted boolean not null default false,
  active boolean not null default true,
  sort int not null default 0,
  constraint job_roles_store_has_pc check ((book = 'Store') = (profit_center is not null))
);

insert into job_roles (code, name, grp, day_rate, shift_hours, book, account_code, profit_center, trainee, restricted, sort) values
  ('CASH-AM',  'Cashier AM',                'Store',        600, 10, 'Store',      '6100', 'GGC',      false, false, 10),
  ('CASH-PM',  'Cashier PM',                'Store',        600, 10, 'Store',      '6100', 'GGC',      false, false, 20),
  ('CASH-AST', 'Cashier Assistant',         'Store',        700, 12, 'Store',      '6100', 'GGC',      false, false, 30),
  ('KA-1',     'Kitchen Assistant 1',       'Store',        700, 12, 'Store',      '6100', 'GGC',      false, false, 40),
  ('KA-2',     'Kitchen Assistant 2',       'Store',        700, 12, 'Store',      '6100', 'GGC',      false, false, 50),
  ('KA-3',     'Kitchen Assistant 3',       'Store',        700, 12, 'Store',      '6100', 'GGC',      false, false, 60),
  ('COOK-AM',  'Cook AM',                   'Store',        700, 10, 'Store',      '6100', 'GGC',      false, false, 70),
  ('COOK-PM',  'Cook PM',                   'Store',        700, 10, 'Store',      '6100', 'GGC',      false, false, 80),
  ('BAR',      'Barista',                   'Store',        700, 12, 'Store',      '6100', 'The Nest', false, false, 90),
  ('COM-AST',  'Commissary Assistant',      'Commissary',   600, 12, 'Commissary', '6110', null,       false, false, 100),
  ('COM-COOK', 'Commissary Cook',           'Commissary',   600, 10, 'Commissary', '6110', null,       false, false, 110),
  ('ADMIN',    'Admin',                     'Office',       400, 9,  'Store',      '6105', 'GGC',      false, true,  120),
  ('T-KA',     'Trainee Kitchen Assistant', 'Probationary', 600, 12, 'Store',      '6100', 'GGC',      true,  false, 130),
  ('T-BAR',    'Trainee Barista',           'Probationary', 600, 12, 'Store',      '6100', 'The Nest', true,  false, 140);

create table employees (
  id bigint generated always as identity primary key,
  full_name text not null check (btrim(full_name) <> ''),
  status text not null default 'Regular' check (status in ('Regular', 'Probationary')),
  -- Restricted roles this person may pick (e.g. ADMIN).
  extra_roles text[] not null default '{}',
  -- The 4-digit tablet code, salted and hashed by the app server; never stored as typed.
  pin_hash text,
  failed_pins int not null default 0,
  locked_until timestamptz,
  -- Their employee login (email and password), if they have one.
  user_id uuid unique references app_users (id),
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- The weekly schedule: one start time per person per day. start_time null = day off;
-- no row = not scheduled.
create table shift_schedule (
  employee_id bigint not null references employees (id) on delete cascade,
  work_date date not null,
  start_time time,
  updated_by uuid references app_users (id),
  updated_at timestamptz not null default now(),
  primary key (employee_id, work_date)
);

-- One row per shift: time in (with role and photo) and, later, time out.
create table time_punches (
  id bigint generated always as identity primary key,
  employee_id bigint not null references employees (id),
  work_date date not null,
  role_code text not null references job_roles (code),
  time_in timestamptz not null,
  time_out timestamptz,
  photo_in text,
  photo_out text,
  -- Overtime hours approved by a Supervisor or Owner.
  ot_hours numeric(5, 2) not null default 0 check (ot_hours >= 0 and ot_hours <= 16),
  ot_approved_by uuid references app_users (id),
  device_id uuid,
  edited_by uuid references app_users (id),
  edited_at timestamptz,
  created_at timestamptz not null default now(),
  constraint time_punches_out_after_in check (time_out is null or time_out > time_in)
);
create index time_punches_date_idx on time_punches (work_date);
create index time_punches_open_idx on time_punches (employee_id) where time_out is null;

-- Tablets set up as the time clock. The tablet keeps a random pass; only its hash is stored.
create table clock_devices (
  id uuid primary key default gen_random_uuid(),
  name text not null check (btrim(name) <> ''),
  token_hash text not null unique,
  created_by uuid not null references app_users (id),
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  revoked_at timestamptz
);

alter table job_roles enable row level security;
alter table employees enable row level security;
alter table shift_schedule enable row level security;
alter table time_punches enable row level security;
alter table clock_devices enable row level security;

-- Like every other table, only the app server (service_role) reads or writes these.
revoke all on job_roles, employees, shift_schedule, time_punches, clock_devices from public, anon, authenticated;
grant all on job_roles, employees, shift_schedule, time_punches, clock_devices to service_role;
