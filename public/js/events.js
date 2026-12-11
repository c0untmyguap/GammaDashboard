// Market calendar for the watch-only calendar signal. Option expirations and the jobs report follow fixed rules; FOMC
// decision days are a fixed list (federalreserve.gov publishes them a year ahead: check and extend it each December).
// CPI release days have no rule, so add them to CPI when known (YYYY-MM-DD).
export const FOMC = new Set(['2026-01-28', '2026-03-18', '2026-04-29', '2026-06-17', '2026-07-29', '2026-09-16', '2026-10-28', '2026-12-09']);
export const CPI = new Set([]);

const ymd = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
function nthWeekday(y, m, dow, n) { // m 1-12, dow 0 = Sunday
  const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  return 1 + ((dow - first + 7) % 7) + 7 * (n - 1);
}
// Calendar facts for one session date (YYYY-MM-DD).
export function eventsOn(date) {
  const [y, m, d] = date.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const opex = nthWeekday(y, m, 5, 3); // monthly expiration: third Friday
  const out = { date, dow, opexDay: d === opex, opexWeek: d >= opex - 4 && d <= opex, quad: d === opex && m % 3 === 0, fomc: FOMC.has(date), cpi: CPI.has(date), nfp: d === nthWeekday(y, m, 5, 1) && !(m === 1 && d <= 3), monthEnd: false };
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  out.monthEnd = d >= last - 2 || (dow === 5 && d >= last - 4);
  const prev = new Date(Date.UTC(y, m - 1, d - 1)), pd = ymd(prev.getUTCFullYear(), prev.getUTCMonth() + 1, prev.getUTCDate());
  out.fomcAfter = FOMC.has(pd) || (dow === 1 && FOMC.has(ymd(y, m, d - 3)));
  return out;
}
