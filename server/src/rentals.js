// Equipment rentals for the Team Dashboard, read from SharePoint.
//
// The rental company's weekly "On Rent Report" spreadsheet is dropped into a
// SharePoint folder (by default Amazon HOU3 > General > ALL PROJECT EQUIPMENT
// RENTALS) every Wednesday. The server checks that folder every few minutes
// with Microsoft Graph, reads any spreadsheet that is new or changed, and
// keeps a copy of every report's rows. The dashboard's Rentals tab reads only
// those copies: the latest report is what's on rent now, and comparing it to
// the one before shows what went out and what came back.
//
// This only reads SharePoint. It signs in as the app itself (no person), with
// the Microsoft Graph application permission Sites.Read.All or Sites.Selected.
//
// Settings (Render environment variables). Nothing here runs until
// RENTALS_CLIENT_SECRET is set.
//   RENTALS_CLIENT_SECRET  Client secret of the app registration below
//   RENTALS_CLIENT_ID      App registration to sign in as (default: DASHBOARD_CLIENT_ID)
//   RENTALS_TENANT_ID      Tenant (default: DASHBOARD_TENANT_ID)
//   RENTALS_SITE           SharePoint site, as host:/path
//                          (default 3phaseconveyor1.sharepoint.com:/sites/AmazonHOU3)
//   RENTALS_FOLDER         Folder inside the site's Documents library
//                          (default General/ALL PROJECT EQUIPMENT RENTALS)
//   RENTALS_SYNC_MINUTES   How often to look for a new file (default 10, at least 5)

import { readSheet } from 'read-excel-file/node';
import db from './db.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS rental_reports (
    item_id TEXT PRIMARY KEY,     -- SharePoint drive item id
    name TEXT NOT NULL,
    report_date TEXT NOT NULL,    -- YYYY-MM-DD, from the file name when it has one
    ctag TEXT,                    -- SharePoint content tag; changes when the file's content does
    modified_at TEXT,
    rows TEXT NOT NULL,           -- JSON array of parsed rows
    synced_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS rental_sync (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_sync_at TEXT,
    last_sync_error TEXT,
    last_change_at TEXT
  );
  -- Which dashboard job each job site address on the report belongs to.
  CREATE TABLE IF NOT EXISTS rental_sites (
    site_key TEXT PRIMARY KEY,
    job_code TEXT NOT NULL,
    updated_by TEXT,
    updated_date TEXT NOT NULL
  );
`);

export function rentalsConfig() {
  return {
    tenant: (process.env.RENTALS_TENANT_ID || process.env.DASHBOARD_TENANT_ID || '').trim(),
    clientId: (process.env.RENTALS_CLIENT_ID || process.env.DASHBOARD_CLIENT_ID || '').trim(),
    secret: (process.env.RENTALS_CLIENT_SECRET || '').trim(),
    site: (process.env.RENTALS_SITE || '3phaseconveyor1.sharepoint.com:/sites/AmazonHOU3').trim(),
    folder: (process.env.RENTALS_FOLDER || 'General/ALL PROJECT EQUIPMENT RENTALS').trim().replace(/^\/+|\/+$/g, ''),
    syncMinutes: Math.max(5, Number(process.env.RENTALS_SYNC_MINUTES || 10) || 10),
  };
}

export const rentalsConfigured = () => { const c = rentalsConfig(); return !!(c.tenant && c.clientId && c.secret && c.site && c.folder); };

// ---------- reading the spreadsheet ----------

const clean = (v) => {
  if (v === null || v === undefined) return '';
  const s = (v instanceof Date ? v.toISOString().slice(0, 10) : String(v)).replace(/\s+/g, ' ').trim();
  return s === '-' ? '' : s;
};

const COLS = {
  ic: /^(ic|equipment|unit|asset)\s*(number|no\.?|#)?$/,
  address: /^(job\s*)?address$/,
  city: /^(job\s*)?city$/,
  state: /^(job\s*)?state$/,
  desc: /description/,
  make: /^make$/,
  model: /^model$/,
  branch: /^branch/,
  pickup: /pick\s*up/,
};

// Exported for tests. Takes the sheet as rows of cells and returns the rented units.
export function parseRows(sheet) {
  const hi = sheet.findIndex((r) => (r || []).some((c) => /^ic\s*number$/i.test(clean(c))));
  if (hi < 0) throw new Error('No "IC Number" header row found');
  const head = sheet[hi].map((c) => clean(c).toLowerCase());
  const at = {};
  for (const [k, re] of Object.entries(COLS)) { const i = head.findIndex((h) => re.test(h)); if (i >= 0) at[k] = i; }
  const known = new Set(Object.values(at));
  const out = [];
  for (const r of sheet.slice(hi + 1)) {
    const g = (k) => (at[k] === undefined ? '' : clean(r[at[k]]));
    const ic = g('ic');
    if (!ic) continue;
    // Anything typed in an untitled column (for example a release number) is kept as a note.
    const notes = r.map((c, i) => (known.has(i) ? '' : clean(c))).filter(Boolean).join(' · ');
    out.push({
      ic, address: g('address'), city: g('city'), state: g('state'), desc: g('desc'),
      make: g('make'), model: g('model'), branch: g('branch'), pickup: /^y/i.test(g('pickup')), notes,
    });
  }
  return out;
}

export async function parseWorkbook(buf) {
  return parseRows(await readSheet(buf));
}

// Exported for tests. The report's date: from the name ("... 12-16.xlsx",
// "... 9-30-26.xlsx"), else the day the file was added.
export function reportDate(name, created) {
  const c = created ? new Date(created) : new Date();
  const m = String(name).match(/(?:^|[^\d])(\d{1,2})[-._](\d{1,2})(?:[-._](\d{2}|\d{4}))?(?=[^\d]|$)/);
  if (m) {
    const mo = Number(m[1]), d = Number(m[2]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      let y = m[3] ? Number(m[3].length === 2 ? '20' + m[3] : m[3]) : c.getUTCFullYear();
      // A December report added in January belongs to the year before.
      if (!m[3] && Date.UTC(y, mo - 1, d) > c.getTime() + 14 * 864e5) y -= 1;
      return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }
  return c.toISOString().slice(0, 10);
}

// ---------- Microsoft Graph ----------

let token = { value: null, exp: 0 };

async function graphToken() {
  if (token.value && token.exp > Date.now() + 60 * 1000) return token.value;
  const c = rentalsConfig();
  const r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(c.tenant)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: c.clientId, client_secret: c.secret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials' }),
  });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Microsoft sign-in failed: ${b.error_description ? String(b.error_description).split('\r')[0] : r.status}`);
  token = { value: b.access_token, exp: Date.now() + (Number(b.expires_in) || 3600) * 1000 };
  return token.value;
}

async function graph(pathOrUrl, { raw = false } = {}) {
  const url = pathOrUrl.startsWith('https://') ? pathOrUrl : `https://graph.microsoft.com/v1.0${pathOrUrl}`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${await graphToken()}` } });
  if (!r.ok) {
    const b = await r.json().catch(() => ({}));
    const msg = (b.error && b.error.message) || r.statusText;
    // A token from before a permission change keeps the old (missing) permissions; get a fresh one next time.
    if (r.status === 401 || r.status === 403) token = { value: null, exp: 0 };
    if (r.status === 401) throw new Error(`SharePoint didn't accept the app's sign-in (401): ${msg}. In the app registration, Sites.Read.All (or Sites.Selected) must be an Application permission, not Delegated, with admin consent granted. After fixing it, press Check now again.`);
    if (r.status === 403) throw new Error(`SharePoint said no (403): ${msg}. The app needs the Sites.Read.All or Sites.Selected application permission with admin consent.`);
    if (r.status === 404) throw new Error(`Not found in SharePoint (404): ${msg}. Check RENTALS_SITE and RENTALS_FOLDER.`);
    throw new Error(`SharePoint request failed (${r.status}): ${msg}`);
  }
  return raw ? Buffer.from(await r.arrayBuffer()) : r.json();
}

const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');
let siteId = null;

async function listFolder() {
  const c = rentalsConfig();
  if (!siteId) siteId = (await graph(`/sites/${c.site.split(':').map((s, i) => (i ? encPath(s) : s)).join(':')}?$select=id`)).id;
  const files = [];
  let next = `/sites/${siteId}/drive/root:/${encPath(c.folder)}:/children?$top=200&$select=id,name,cTag,createdDateTime,lastModifiedDateTime,file,parentReference`;
  while (next && files.length < 1000) {
    const b = await graph(next);
    for (const it of b.value || []) {
      if (it.file && /\.xlsx$/i.test(it.name) && !it.name.startsWith('~$')) files.push(it);
    }
    next = b['@odata.nextLink'] || null;
  }
  return files;
}

// ---------- sync ----------

const syncRow = () => db.prepare('SELECT * FROM rental_sync WHERE id = 1').get() || {};
function saveSync(fields) {
  const cur = syncRow();
  const v = { last_sync_at: cur.last_sync_at || null, last_sync_error: cur.last_sync_error || null, last_change_at: cur.last_change_at || null, ...fields };
  db.prepare(`INSERT INTO rental_sync (id, last_sync_at, last_sync_error, last_change_at) VALUES (1, @last_sync_at, @last_sync_error, @last_change_at)
    ON CONFLICT(id) DO UPDATE SET last_sync_at=@last_sync_at, last_sync_error=@last_sync_error, last_change_at=@last_change_at`).run(v);
}

let running = null;

export function syncNow() {
  if (!rentalsConfigured()) return Promise.resolve();
  if (!running) running = runSync().finally(() => { running = null; });
  return running;
}

async function runSync() {
  const now = new Date().toISOString();
  try {
    const files = await listFolder();
    const have = new Map(db.prepare('SELECT item_id, ctag FROM rental_reports').all().map((r) => [r.item_id, r.ctag]));
    let changed = 0;
    const problems = [];
    for (const f of files) {
      if (have.get(f.id) === f.cTag) continue;
      try {
        const buf = await graph(`/drives/${f.parentReference.driveId}/items/${f.id}/content`, { raw: true });
        const rows = await parseWorkbook(buf);
        db.prepare(`INSERT INTO rental_reports (item_id, name, report_date, ctag, modified_at, rows, synced_at)
          VALUES (@id, @name, @date, @ctag, @mod, @rows, @now)
          ON CONFLICT(item_id) DO UPDATE SET name=@name, report_date=@date, ctag=@ctag, modified_at=@mod, rows=@rows, synced_at=@now`)
          .run({ id: f.id, name: f.name, date: reportDate(f.name, f.createdDateTime), ctag: f.cTag, mod: f.lastModifiedDateTime, rows: JSON.stringify(rows), now });
        changed++;
      } catch (e) {
        problems.push(`${f.name}: ${e.message}`);
      }
    }
    // Reports deleted from the folder are dropped here too.
    const ids = new Set(files.map((f) => f.id));
    for (const id of have.keys()) if (!ids.has(id)) { db.prepare('DELETE FROM rental_reports WHERE item_id = ?').run(id); changed++; }
    saveSync({ last_sync_at: now, last_sync_error: problems.length ? `Couldn't read ${problems.join('; ')}` : null, ...(changed ? { last_change_at: now } : {}) });
    if (changed) console.log(`[rentals] ${changed} report(s) updated from SharePoint`);
  } catch (e) {
    console.error('[rentals] sync failed:', e.message);
    saveSync({ last_sync_at: now, last_sync_error: e.message });
  }
}

let loop = null;
export function startSyncLoop() {
  if (loop || !rentalsConfigured()) return;
  const every = rentalsConfig().syncMinutes * 60 * 1000;
  loop = setInterval(() => syncNow(), every);
  if (loop.unref) loop.unref();
  setTimeout(() => syncNow(), 20 * 1000).unref?.();
  console.log(`[rentals] checking SharePoint every ${rentalsConfig().syncMinutes} min`);
}

export function status() {
  const c = rentalsConfig();
  const s = syncRow();
  const latest = db.prepare('SELECT name, report_date FROM rental_reports ORDER BY report_date DESC, modified_at DESC LIMIT 1').get();
  return {
    configured: rentalsConfigured(),
    site: c.site, folder: c.folder, syncMinutes: c.syncMinutes,
    syncing: !!running,
    lastSyncAt: s.last_sync_at || null, lastSyncError: s.last_sync_error || null, lastChangeAt: s.last_change_at || null,
    reports: db.prepare('SELECT COUNT(*) AS n FROM rental_reports').get().n,
    latest: latest ? { name: latest.name, date: latest.report_date } : null,
  };
}

// ---------- job sites ----------

export const siteKey = (r) => [r.address, r.city, r.state].map((s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim()).join('|');

export function siteLinks() {
  return new Map(db.prepare('SELECT site_key, job_code FROM rental_sites').all().map((r) => [r.site_key, r.job_code]));
}

export function saveSiteLinks(map, by) {
  const now = new Date().toISOString();
  db.transaction(() => {
    for (const [k, v] of Object.entries(map)) {
      if (v) db.prepare(`INSERT INTO rental_sites (site_key, job_code, updated_by, updated_date) VALUES (?, ?, ?, ?)
        ON CONFLICT(site_key) DO UPDATE SET job_code=excluded.job_code, updated_by=excluded.updated_by, updated_date=excluded.updated_date`).run(k, v, by, now);
      else db.prepare('DELETE FROM rental_sites WHERE site_key = ?').run(k);
    }
  })();
}

export function unlinkJob(code) {
  db.prepare('DELETE FROM rental_sites WHERE job_code = ?').run(code);
}

function reports() {
  return db.prepare('SELECT name, report_date, rows FROM rental_reports ORDER BY report_date, modified_at').all()
    .map((r) => ({ name: r.name, date: r.report_date, rows: JSON.parse(r.rows) }));
}

// Job sites on the latest report, with how many units each has and its job.
export function sitesList(jobs) {
  const all = reports();
  const latest = all[all.length - 1];
  const links = siteLinks();
  const by = new Map();
  for (const r of latest ? latest.rows : []) {
    const k = siteKey(r);
    if (!by.has(k)) by.set(k, { key: k, address: r.address, city: r.city, state: r.state, units: 0 });
    by.get(k).units++;
  }
  const cityOf = (j) => String(j.city || '').split(',')[0].trim().toUpperCase();
  return [...by.values()].sort((a, b) => b.units - a.units).map((s) => {
    const guess = jobs.filter((j) => cityOf(j) && cityOf(j) === String(s.city).toUpperCase());
    return { ...s, job: links.get(s.key) || null, suggested: !links.has(s.key) && guess.length === 1 ? guess[0].id : null };
  });
}

// ---------- what the Rentals tab shows ----------

// Exported for tests. allowedJobs: [] = everything; otherwise only units at
// job sites matched to one of those jobs.
export function rentalsFor(all, links, allowedJobs = [], jobNames = new Map()) {
  if (!all.length) return null;
  const limit = allowedJobs && allowedJobs.length ? new Set(allowedJobs) : null;
  const jobOf = (r) => links.get(siteKey(r)) || null;
  const keep = (r) => !limit || limit.has(jobOf(r));
  const latest = all[all.length - 1];
  const prev = all.length > 1 ? all[all.length - 2] : null;
  const sets = all.map((rep) => new Set(rep.rows.map((r) => r.ic)));
  // On rent since: the first report in the unbroken run of reports, up to the latest, that lists the unit.
  const since = (ic) => { let i = all.length - 1; while (i > 0 && sets[i - 1].has(ic)) i--; return { date: all[i].date, atStart: i === 0 }; };
  const decorate = (r) => { const j = jobOf(r); return { ...r, site: siteKey(r), job: j, jobName: j ? jobNames.get(j) || null : null }; };
  const items = latest.rows.filter(keep).map((r) => { const s = since(r.ic); return { ...decorate(r), since: s.date, sinceAtStart: s.atStart, isNew: !!prev && !sets[all.length - 2].has(r.ic) }; });
  const returned = prev ? prev.rows.filter((r) => keep(r) && !sets[all.length - 1].has(r.ic)).map(decorate) : [];
  const trend = all.slice(-12).map((rep) => ({ date: rep.date, units: rep.rows.filter(keep).length }));
  return {
    source: 'sharepoint',
    report: { name: latest.name, date: latest.date },
    previous: prev ? { name: prev.name, date: prev.date } : null,
    firstReport: all[0].date,
    scope: limit ? 'jobs' : 'all',
    items, returned, trend,
  };
}

export function rentalsView(allowedJobs, jobNames) {
  const v = rentalsFor(reports(), siteLinks(), allowedJobs, jobNames);
  if (!v) return null;
  const s = syncRow();
  return { ...v, syncedAt: s.last_sync_at || null, changedAt: s.last_change_at || null, requests: requestsFor(v.items.map((r) => r.ic)), requestsReady: requestSettings().to.length > 0 };
}

// ---------- repair and pickup requests ----------
//
// People ask for a repair or a pickup from the Rentals tab. The server writes
// the email (so it always goes to the address the Owner or an Admin set, and
// only lists units this person may see), the desktop app sends it from the
// person's own mailbox, and the server keeps a log so the tab can show what
// was already asked for.

db.exec(`
  CREATE TABLE IF NOT EXISTS rental_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS rental_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,             -- 'pickup' | 'repair'
    ics TEXT NOT NULL,              -- JSON array of IC numbers
    note TEXT NOT NULL DEFAULT '',
    ready_date TEXT,
    requested_by TEXT NOT NULL,
    requested_name TEXT,
    sent_to TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'sending', -- 'sending' | 'sent' | 'failed'
    error TEXT,
    created_at TEXT NOT NULL
  );
`);

const EMAIL_RE = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
const addrList = (v) => String(v || '').split(/[,;\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);

export function requestSettings() {
  const get = (k) => (db.prepare('SELECT value FROM rental_settings WHERE key = ?').get(k) || {}).value || '';
  return { to: addrList(get('request_to')), cc: addrList(get('request_cc')) };
}

// Exported for tests. Returns { settings } or { error }.
export function cleanRequestSettings(b) {
  const to = addrList(b && b.to), cc = addrList(b && b.cc);
  const bad = [...to, ...cc].find((a) => !EMAIL_RE.test(a));
  if (bad) return { error: `"${bad}" doesn't look like an email address.` };
  if (to.length > 5 || cc.length > 5) return { error: 'Use at most 5 addresses in each box.' };
  return { settings: { to, cc } };
}

export function saveRequestSettings(s) {
  const put = db.prepare('INSERT INTO rental_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  db.transaction(() => { put.run('request_to', s.to.join(', ')); put.run('request_cc', s.cc.join(', ')); })();
}

const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const longDate = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const tc = (s) => String(s || '').toLowerCase().replace(/\b([a-z])/g, (c) => c.toUpperCase());

// Exported for tests. Builds the email for the chosen units.
// view: rentalsFor(...) output for this person; who: { email, name }.
export function composeRequest(view, b, who, settings) {
  const kind = b && b.kind === 'repair' ? 'repair' : b && b.kind === 'pickup' ? 'pickup' : null;
  if (!kind) return { error: 'Choose pickup or repair.' };
  if (!settings.to.length) return { error: "Requests aren't set up yet: an admin needs to set where they go, in Settings." };
  if (!view) return { error: 'There is no rental report yet.' };
  const want = [...new Set((Array.isArray(b.ics) ? b.ics : []).map(String))].slice(0, 100);
  if (!want.length) return { error: 'Pick at least one unit.' };
  const byIc = new Map(view.items.map((r) => [r.ic, r]));
  const units = want.map((ic) => byIc.get(ic)).filter(Boolean);
  if (units.length !== want.length) return { error: "Some of those units aren't on the latest report for your jobs. Refresh and try again." };
  const note = String(b.note || '').trim().slice(0, 2000);
  if (kind === 'repair' && !note) return { error: "Say what's wrong, so the rental company knows what to bring." };
  const ready = /^\d{4}-\d{2}-\d{2}$/.test(b.readyDate || '') ? b.readyDate : null;

  const what = kind === 'pickup' ? 'Pickup request' : 'Repair request';
  const sites = [...new Set(units.map((u) => `${tc(u.address)}, ${tc(u.city)} ${u.state}`))];
  const subject = `${what}: ${units.length === 1 ? `${tc(units[0].desc)} (IC ${units[0].ic})` : `${units.length} units`} at ${sites.length === 1 ? sites[0] : `${sites.length} job sites`}`;
  const lines = [
    kind === 'pickup'
      ? `Please pick up the following rental equipment${ready ? `. It is ready for pickup on ${longDate(ready)}` : ''}.`
      : 'The following rental equipment needs a repair or service call.',
  ];
  const rows = units.map((u) => [u.ic, tc(u.desc), [u.make, u.model].filter(Boolean).join(' '), `${tc(u.address)}, ${tc(u.city)} ${u.state}`, u.branch, u.jobName || u.job || '']);
  const head = ['IC number', 'Equipment', 'Make / model', 'Job site', 'Branch', 'Job'];
  const td = 'style="border:1px solid #ccc;padding:4px 8px;text-align:left"';
  const html = `<p>Hello,</p><p>${escHtml(lines[0])}</p>`
    + (note ? `<p><b>${kind === 'repair' ? 'Problem' : 'Notes'}:</b> ${escHtml(note).replace(/\n/g, '<br>')}</p>` : '')
    + `<table style="border-collapse:collapse;font-family:Segoe UI,Arial,sans-serif;font-size:13px"><tr>${head.map((h) => `<th ${td}>${h}</th>`).join('')}</tr>`
    + rows.map((r) => `<tr>${r.map((c) => `<td ${td}>${escHtml(c)}</td>`).join('')}</tr>`).join('') + '</table>'
    + `<p>From the on-rent report dated ${escHtml(longDate(view.report.date))}. Please reply to confirm.</p><p>Thank you,<br>${escHtml(who.name || who.email)}<br>3 Phase Conveyor</p>`;
  const text = [`Hello,`, '', lines[0], ...(note ? ['', `${kind === 'repair' ? 'Problem' : 'Notes'}: ${note}`] : []), '',
    ...rows.map((r) => `- IC ${r[0]}: ${r[1]}${r[2] ? ` (${r[2]})` : ''}, ${r[3]}, branch ${r[4] || '-'}`), '',
    `From the on-rent report dated ${longDate(view.report.date)}. Please reply to confirm.`, '', 'Thank you,', who.name || who.email, '3 Phase Conveyor'].join('\n');
  return { email: { kind, to: settings.to, cc: settings.cc, subject, html, text }, units: units.map((u) => u.ic), note, ready };
}

export function logRequest(c, who) {
  const r = db.prepare(`INSERT INTO rental_requests (kind, ics, note, ready_date, requested_by, requested_name, sent_to, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'sending', ?)`).run(c.email.kind, JSON.stringify(c.units), c.note, c.ready, who.email, who.name || '', [...c.email.to, ...c.email.cc].join(', '), new Date().toISOString());
  return Number(r.lastInsertRowid);
}

// Only the person who asked can mark their own request sent or failed.
export function markRequest(id, email, ok, error) {
  const r = db.prepare("UPDATE rental_requests SET status = ?, error = ? WHERE id = ? AND requested_by = ? AND status = 'sending'")
    .run(ok ? 'sent' : 'failed', ok ? null : String(error || '').slice(0, 500), id, email);
  return r.changes > 0;
}

// Requests sent in the last 60 days for these units, newest first.
export function requestsFor(ics) {
  const since = new Date(Date.now() - 60 * 864e5).toISOString();
  const want = new Set(ics);
  return db.prepare("SELECT * FROM rental_requests WHERE status = 'sent' AND created_at >= ? ORDER BY created_at DESC").all(since)
    .map((r) => ({ id: r.id, kind: r.kind, ics: JSON.parse(r.ics).filter((ic) => want.has(ic)), note: r.note, readyDate: r.ready_date, by: r.requested_name || r.requested_by, at: r.created_at }))
    .filter((r) => r.ics.length);
}
