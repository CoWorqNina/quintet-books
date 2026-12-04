// Due dates for charges on owners' credit cards and SPayLater (accounts under 2190 / 2160).
// Each card account carries its statement (cut-off) day and payment due day.

const pad = (n: number) => String(n).padStart(2, "0");
const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m is 1-12
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(Math.min(d, daysIn(y, m)))}`;

/** The first date on or after `from` whose day of the month is `day` (the month's last day if shorter). */
function onOrAfter(from: string, day: number): string {
  let [y, m] = from.split("-").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = ymd(y, m, day);
    if (d >= from) return d;
    m += 1;
    if (m > 12) (m = 1), (y += 1);
  }
  throw new Error("unreachable");
}

function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/**
 * When a charge made on `chargeDate` must be paid. With a statement day: the charge is billed on
 * the first statement on or after it, and due on the first due day after that statement. Without
 * one, statements are taken to close about 20 days before the due day. No due day: null.
 */
export function cardDueDate(chargeDate: string, card: { statementDay?: number | null; dueDay?: number | null } | undefined): string | null {
  const due = card?.dueDay;
  if (!due || due < 1 || due > 31 || !/^\d{4}-\d{2}-\d{2}$/.test(chargeDate)) return null;
  const stmt = card?.statementDay;
  if (stmt && stmt >= 1 && stmt <= 31) return onOrAfter(addDays(onOrAfter(chargeDate, stmt), 1), due);
  return onOrAfter(addDays(chargeDate, 20), due);
}
