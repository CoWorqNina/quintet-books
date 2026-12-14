#!/usr/bin/env bash
# Runs the ledger behaviour tests against a scratch database.
# Needs a local Postgres; set PGHOST/PGPORT/PGUSER as needed.
set -euo pipefail
cd "$(dirname "$0")"
psql -X -q -c 'drop database if exists ledger_test' -c 'create database ledger_test'
psql -X -qAt -d ledger_test -v ON_ERROR_STOP=1 \
  -f local_stub.sql -f ../migrations/0001_ledger.sql -f ../migrations/0002_daily_reports.sql -f ../migrations/0003_registers.sql -f ../migrations/0004_ledger_views.sql -f ../migrations/0005_month_end.sql -f ../migrations/0006_statements.sql -f ../migrations/0007_loans_straight_line.sql -f ../migrations/0008_loan_interest_before_go_live.sql -f ../migrations/0009_open_items.sql -f ../migrations/0010_combined_payment.sql -f ../migrations/0011_partner_role.sql -f ../migrations/0012_line_suppliers.sql -f ../migrations/0013_edit_daily_report.sql -f ../migrations/0014_supervisor_approvals_admin.sql -f ../migrations/0015_owner_self_approval.sql -f ../migrations/0016_payment_requests.sql -f ../migrations/0017_payment_requests_grants.sql -f ../migrations/0018_time_clock.sql -f ../migrations/0019_time_clock_deductions.sql -f ../migrations/0020_advance_per_payday.sql -f ../migrations/0021_payable_due_dates.sql \
  -f ledger_test.sql -f daily_reports_test.sql -f registers_test.sql -f views_test.sql -f month_end_test.sql -f statements_test.sql -f loans_test.sql -f open_items_test.sql -f edits_test.sql -f supervisor_approvals_test.sql -f owner_self_approval_test.sql -f payment_requests_test.sql -f time_clock_test.sql -f time_clock_deductions_test.sql -f payable_due_dates_test.sql 2>&1 | grep -E 'ok:|ERROR|PASSED'
