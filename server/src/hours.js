// Man hours for the Team Dashboard, from QuickBooks timesheets.
//
// The office enters each person's weekly hours per project in QuickBooks
// (weekly timesheets) for payroll. Each of those lines is a QuickBooks
// "TimeActivity". The hourly QuickBooks sync (qbo.js) copies them into the
// snapshot; this file turns them into hours per week, project, trade and
// person for the Man hours tab. QuickBooks stays the place hours are entered
// and corrected; nothing here writes back.
//
// Trade: QuickBooks has no "trade" field, so the Owner or an Admin picks in
// Settings where it comes from: the service item, class, payroll item or
// location (department) on each timesheet line, or the person (each person is
// given a trade in Settings). Each value can be renamed to a trade there, so
// "Electrical labor" and "Electrician" can both count as Electrical.

import db from './db.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS hours_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    trade_source TEXT NOT NULL DEFAULT 'auto',
    updated_by TEXT,
    updated_date TEXT
  );
  -- Trade for one value of a source, e.g. 'person:E12' -> 'Electrical',
  -- 'item:7' -> 'Mechanical'.
  CREATE TABLE IF NOT EXISTS hours_trades (
    key TEXT PRIMARY KEY,
    trade TEXT NOT NULL,
    updated_by TEXT,
    updated_date TEXT NOT NULL
  );
`);

export const SOURCES = ['item', 'class', 'payrollItem', 'department', 'person'];
export const SOURCE_LABELS = { item: 'Service item', class: 'Class', payrollItem: 'Payroll item', department: 'Location', person: 'Person' };
const NOT_SET = 'Trade not set';
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const valueOf = (t, source) => (source === 'person' ? t.person : t[source]) || null;
const shortName = (n) => String(n || '').split(':').pop().trim();

export function getSettings() {
  const r = db.prepare('SELECT trade_source FROM hours_settings WHERE id = 1').get();
  const trades = new Map(db.prepare('SELECT key, trade FROM hours_trades').all().map((x) => [x.key, x.trade]));
  return { source: r && (SOURCES.includes(r.trade_source) || r.trade_source === 'auto') ? r.trade_source : 'auto', trades };
}

export function saveSettings({ source, trades }, by) {
  const now = new Date().toISOString();
  const src = SOURCES.includes(source) || source === 'auto' ? source : 'auto';
  const put = db.prepare(`INSERT INTO hours_trades (key, trade, updated_by, updated_date) VALUES (?, ?, ?, ?)
                          ON CONFLICT(key) DO UPDATE SET trade=excluded.trade, updated_by=excluded.updated_by, updated_date=excluded.updated_date`);
  const del = db.prepare('DELETE FROM hours_trades WHERE key = ?');
  db.transaction(() => {
    db.prepare(`INSERT INTO hours_settings (id, trade_source, updated_by, updated_date) VALUES (1, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET trade_source=excluded.trade_source, updated_by=excluded.updated_by, updated_date=excluded.updated_date`).run(src, by, now);
    for (const [k, v] of Object.entries(trades || {})) {
      const [s, id] = String(k).split(/:(.*)/s);
      if (!SOURCES.includes(s) || !id || id.length > 40) continue;
      const t = String(v || '').trim().slice(0, 40);
      if (t) put.run(k, t, by, now); else del.run(k);
    }
  })();
}

// When the source is 'auto': the first of service item, payroll item, class
// and location that is filled in on nearly every line and has at least two
// different values; otherwise trades are set per person.
export function autoSource(time) {
  if (!time.length) return 'person';
  for (const s of ['item', 'payrollItem', 'class', 'department']) {
    const withValue = time.filter((t) => t[s]);
    if (withValue.length >= time.length * 0.8 && new Set(withValue.map((t) => t[s].id)).size >= 2) return s;
  }
  return 'person';
}

// The first day of the week a date falls in, as YYYY-MM-DD.
export function weekOf(date, startDay = 'Monday') {
  const d = new Date(String(date).slice(0, 10) + 'T00:00:00Z');
  if (Number.isNaN(+d)) return null;
  const start = Math.max(0, DAYS.indexOf(startDay));
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() - start + 7) % 7));
  return d.toISOString().slice(0, 10);
}

export function tradeFor(t, source, trades) {
  const v = valueOf(t, source);
  if (!v) return NOT_SET;
  const set = trades.get(`${source}:${v.id}`);
  if (set) return set;
  return source === 'person' ? NOT_SET : shortName(v.name) || NOT_SET;
}

// Every value of every source seen on the timesheets, for the Settings table.
export function settingsView(snap) {
  const { source, trades } = getSettings();
  const time = (snap && snap.time) || [];
  const values = {};
  for (const s of SOURCES) {
    const m = new Map();
    for (const t of time) {
      const v = valueOf(t, s);
      if (!v) continue;
      if (!m.has(v.id)) m.set(v.id, { key: `${s}:${v.id}`, id: v.id, name: v.name, lines: 0, hours: 0, trade: trades.get(`${s}:${v.id}`) || '' });
      const x = m.get(v.id); x.lines++; x.hours += t.hours;
    }
    values[s] = [...m.values()].map((x) => ({ ...x, hours: Math.round(x.hours * 10) / 10 })).sort((a, b) => b.hours - a.hours);
  }
  const named = new Set([...trades.values()]);
  return {
    source,
    resolved: source === 'auto' ? autoSource(time) : source,
    labels: SOURCE_LABELS,
    lines: time.length,
    values,
    tradeNames: [...new Set(['Mechanical', 'Electrical', ...named])],
  };
}

// The Man hours one person may see.
//   jobs: [] = every job; otherwise only time on QuickBooks customers/projects
//   linked (directly or through a parent customer) to these job tags.
export function hoursFor(snap, linkMap, jobs, jobNames = new Map()) {
  const all = !jobs || jobs.length === 0;
  const allowed = new Set((jobs || []).map(String));
  const { source: chosen, trades } = getSettings();
  const time = snap.time || [];
  const source = chosen === 'auto' ? autoSource(time) : chosen;
  const projById = new Map((snap.projects || []).map((p) => [p.id, p]));
  // The job a QuickBooks customer belongs to: its own match, else its nearest matched parent.
  const jobOf = (id) => {
    for (let p = projById.get(id), n = 0; id && n < 20; n++) {
      if (linkMap.has(id)) return linkMap.get(id);
      if (!p || !p.parentId) break;
      id = p.parentId; p = projById.get(id);
    }
    return null;
  };
  const rootOf = (p) => { let r = p; for (let n = 0; r && r.parentId && projById.has(r.parentId) && n < 20; n++) r = projById.get(r.parentId); return r || p; };

  const projIdx = new Map(), projects = [];
  const tradeIdx = new Map(), tradeList = [];
  const personIdx = new Map(), people = [];
  const cells = new Map();
  const tradeTotals = new Map();
  for (const t of time) {
    const job = t.customerId ? jobOf(t.customerId) : null;
    if (!all && !(job && allowed.has(job))) continue;
    const wk = weekOf(t.date, snap.weekStart);
    if (!wk) continue;
    const pid = t.customerId || '';
    if (!projIdx.has(pid)) {
      const p = projById.get(pid);
      const root = p ? rootOf(p) : null;
      projIdx.set(pid, projects.length);
      projects.push({
        qboId: pid || null,
        name: p ? p.name : pid ? `QuickBooks customer ${pid}` : 'No customer or project',
        shortName: p ? p.displayName || shortName(p.name) : pid ? `Customer ${pid}` : 'No customer or project',
        customerName: root ? root.displayName || shortName(root.name) : '',
        job, jobName: job ? jobNames.get(job) || null : null,
      });
    }
    const trade = tradeFor(t, source, trades);
    if (!tradeIdx.has(trade)) { tradeIdx.set(trade, tradeList.length); tradeList.push(trade); }
    tradeTotals.set(trade, (tradeTotals.get(trade) || 0) + t.hours);
    const per = t.person ? t.person.id : '';
    if (!personIdx.has(per)) { personIdx.set(per, people.length); people.push({ id: per || null, name: t.person ? t.person.name : 'No name on timesheet' }); }
    const key = [wk, projIdx.get(pid), tradeIdx.get(trade), personIdx.get(per)].join('|');
    cells.set(key, (cells.get(key) || 0) + t.hours);
  }

  const weekSet = new Set();
  const rows = [...cells].map(([k, h]) => {
    const [w, p, tr, e] = k.split('|');
    weekSet.add(w);
    return { w, p: +p, t: +tr, e: +e, h: Math.round(h * 100) / 100 };
  });
  // Every week from the first one with hours through this week, so empty weeks show as zero.
  const weeks = [];
  const first = [...weekSet].sort()[0], thisWeek = weekOf(snap.asOf, snap.weekStart);
  if (first) for (let d = new Date(first + 'T00:00:00Z'), n = 0; d.toISOString().slice(0, 10) <= thisWeek && n < 260; d.setUTCDate(d.getUTCDate() + 7), n++) weeks.push(d.toISOString().slice(0, 10));
  const wIdx = new Map(weeks.map((w, i) => [w, i]));
  // Trades in order of hours, "Trade not set" last.
  const order = tradeList.map((n, i) => i).sort((a, b) => (tradeList[a] === NOT_SET) - (tradeList[b] === NOT_SET) || tradeTotals.get(tradeList[b]) - tradeTotals.get(tradeList[a]));
  const remap = new Map(order.map((old, i) => [old, i]));

  return {
    source: 'quickbooks',
    companyName: snap.companyName,
    asOf: snap.asOf,
    syncedAt: snap.syncedAt,
    since: snap.since,
    scope: all ? 'company' : 'jobs',
    weekStart: snap.weekStart || 'Monday',
    thisWeek,
    tradeSource: source,
    tradeSourceLabel: SOURCE_LABELS[source],
    error: snap.timeError || null,
    weeks,
    trades: order.map((i) => tradeList[i]),
    projects,
    people,
    // One row per week, project, trade and person: { w: week index, p: project, t: trade, e: person, h: hours }.
    rows: rows.filter((r) => wIdx.has(r.w)).map((r) => ({ ...r, w: wIdx.get(r.w), t: remap.get(r.t) })),
  };
}
