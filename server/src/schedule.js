// Weekly sync schedule for the Team Dashboard: QuickBooks and the SharePoint
// rentals report are copied once a week, Mondays at 5:00 AM Eastern time
// (daylight saving handled). "Sync now" in the app still runs one any time.

const ZONE = 'America/New_York';
const DAY = 1; // Monday
const HOUR = 5;
export const SCHEDULE_TEXT = 'Mondays at 5:00 AM Eastern';

// Minutes the zone is ahead of UTC at this moment (negative for New York).
function offsetMinutes(date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: ZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - date.getTime()) / 60000);
}

// The next Monday 5:00 AM Eastern after `now`.
export function nextRun(now = new Date()) {
  for (let i = 0; i <= 8; i++) {
    const d = new Date(now.getTime() + i * 864e5);
    const local = new Date(d.getTime() + offsetMinutes(d) * 60000); // wall clock in New York, read with getUTC*
    if (local.getUTCDay() !== DAY) continue;
    const guess = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), HOUR);
    const at = new Date(guess - offsetMinutes(new Date(guess)) * 60000);
    if (at > now) return at;
  }
  return new Date(now.getTime() + 7 * 864e5);
}

// Runs fn at every scheduled time. Returns a function that gives the next run.
export function weekly(name, fn) {
  let next = null, timer = null;
  const arm = () => {
    next = nextRun();
    clearTimeout(timer);
    timer = setTimeout(async () => {
      try { await fn(); } catch (e) { console.warn(`[${name}] scheduled sync failed:`, e.message); }
      arm();
    }, Math.max(1000, next - Date.now()));
    if (timer.unref) timer.unref();
  };
  arm();
  console.log(`[${name}] syncing ${SCHEDULE_TEXT}; next ${next.toISOString()}`);
  return () => next;
}
