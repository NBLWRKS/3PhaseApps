// QuickBooks Online connection for the Team Dashboard.
//
// The server connects to the company's QuickBooks Online once (a QuickBooks
// admin approves it in the browser), keeps the refresh token encrypted in the
// database, and copies the numbers the dashboard needs into a snapshot every
// hour, timesheet hours for the Man hours tab included (see hours.js). The
// dashboard only ever reads that snapshot, so people using the app never talk
// to QuickBooks and never see a QuickBooks credential.
//
// This code only reads from QuickBooks. (Intuit has no read-only permission
// for accounting data, so the connection itself is the standard accounting
// permission; nothing here creates, changes or deletes anything.)
//
// Settings (Render environment variables). Nothing here runs until the first
// two are set.
//   QBO_CLIENT_ID, QBO_CLIENT_SECRET  Keys of the Intuit developer app
//   QBO_ENVIRONMENT    'sandbox' (default) or 'production'
//   QBO_REDIRECT_URI   Defaults to PUBLIC_URL + /api/qbo/callback; must match
//                      the redirect URI saved in the Intuit app exactly
//   QBO_TOKEN_KEY      Secret used to encrypt the stored refresh token. If not
//                      set, one is derived from JWT_SECRET.
//   QBO_SYNC_MINUTES   How often to copy fresh numbers (default 60)
//   QBO_HISTORY_START  First date counted and shown (default 2026-01-01). Invoices and
//                      bills dated before it are left out too, and so are the
//                      bill, expense and vendor credit lines behind the
//                      Financials spending breakdown.

import crypto from 'crypto';
import db from './db.js';

db.exec(`
  CREATE TABLE IF NOT EXISTS qbo_connection (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    realm_id TEXT NOT NULL,
    refresh_token_enc TEXT NOT NULL,
    company_name TEXT,
    connected_by TEXT,
    connected_at TEXT NOT NULL,
    last_sync_at TEXT,
    last_sync_error TEXT
  );
  CREATE TABLE IF NOT EXISTS qbo_snapshot (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    data TEXT NOT NULL,
    synced_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS qbo_links (
    qbo_id TEXT PRIMARY KEY,   -- QuickBooks customer/project id
    job_id TEXT NOT NULL,      -- expense_projects.id
    updated_by TEXT,
    updated_date TEXT NOT NULL
  );
`);

const MINOR_VERSION = 75;

export function qboConfig() {
  const env = (process.env.QBO_ENVIRONMENT || 'sandbox').trim().toLowerCase() === 'production' ? 'production' : 'sandbox';
  const pub = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  return {
    clientId: (process.env.QBO_CLIENT_ID || '').trim(),
    clientSecret: (process.env.QBO_CLIENT_SECRET || '').trim(),
    env,
    redirectUri: (process.env.QBO_REDIRECT_URI || (pub ? `${pub}/api/qbo/callback` : '')).trim(),
    authUrl: process.env.QBO_AUTH_URL || 'https://appcenter.intuit.com/connect/oauth2',
    tokenUrl: process.env.QBO_TOKEN_URL || 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer',
    revokeUrl: process.env.QBO_REVOKE_URL || 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke',
    apiBase: process.env.QBO_API_BASE || (env === 'production' ? 'https://quickbooks.api.intuit.com' : 'https://sandbox-quickbooks.api.intuit.com'),
    syncMinutes: Math.max(15, Number(process.env.QBO_SYNC_MINUTES || 60) || 60),
    historyStart: /^\d{4}-\d{2}-\d{2}$/.test(process.env.QBO_HISTORY_START || '') ? process.env.QBO_HISTORY_START : '2026-01-01',
  };
}

export const qboConfigured = () => { const c = qboConfig(); return !!(c.clientId && c.clientSecret && c.redirectUri); };

// ---------- refresh token encryption (AES-256-GCM) ----------

function tokenKey() {
  const k = process.env.QBO_TOKEN_KEY || '';
  const base = k || `${process.env.JWT_SECRET || 'change-me-in-production'}:qbo-token`;
  return crypto.createHash('sha256').update(base).digest();
}

export function seal(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', tokenKey(), iv);
  const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), enc.toString('base64')].join('.');
}

export function unseal(s) {
  const [v, iv, tag, enc] = String(s || '').split('.');
  if (v !== 'v1') throw new Error('Unknown token format');
  const d = crypto.createDecipheriv('aes-256-gcm', tokenKey(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(enc, 'base64')), d.final()]).toString('utf8');
}

// ---------- connection ----------

const conn = () => db.prepare('SELECT * FROM qbo_connection WHERE id = 1').get() || null;
let access = { token: null, exp: 0, realm: null };

// Sign-in attempts waiting for Intuit to send the person back (state -> who/when).
const pending = new Map();

export function connectUrl(byEmail) {
  const c = qboConfig();
  for (const [k, v] of pending) if (v.exp < Date.now()) pending.delete(k);
  const state = crypto.randomBytes(24).toString('base64url');
  pending.set(state, { by: byEmail, exp: Date.now() + 10 * 60 * 1000 });
  const u = new URL(c.authUrl);
  u.searchParams.set('client_id', c.clientId);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', 'com.intuit.quickbooks.accounting');
  u.searchParams.set('redirect_uri', c.redirectUri);
  u.searchParams.set('state', state);
  return u.toString();
}

async function tokenRequest(form) {
  const c = qboConfig();
  const r = await fetch(c.tokenUrl, {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${c.clientId}:${c.clientSecret}`).toString('base64'),
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams(form).toString(),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || !body.access_token) {
    const tid = r.headers.get('intuit_tid');
    console.warn(`[qbo] token request failed (${r.status}) intuit_tid=${tid || 'none'}`);
    const e = new Error(body.error_description || body.error || `Intuit answered ${r.status}`);
    e.code = body.error;
    throw e;
  }
  return body;
}

function storeTokens(body, realm) {
  access = { token: body.access_token, exp: Date.now() + (Number(body.expires_in || 3600) - 120) * 1000, realm };
  db.prepare('UPDATE qbo_connection SET refresh_token_enc = ? WHERE id = 1').run(seal(body.refresh_token));
}

// Finishes the browser sign-in. Returns null on success or a message to show.
export async function finishConnect({ state, code, realmId, error }) {
  const p = pending.get(state);
  pending.delete(state);
  if (!p || p.exp < Date.now()) return 'This link has expired. Start again from Settings in the dashboard app.';
  if (error) return error === 'access_denied' ? 'The connection was cancelled in QuickBooks.' : `QuickBooks refused the connection (${error}).`;
  if (!code || !realmId || !/^\d+$/.test(realmId)) return 'QuickBooks did not send back a company. Try again.';
  const body = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: qboConfig().redirectUri });
  db.prepare(`INSERT INTO qbo_connection (id, realm_id, refresh_token_enc, connected_by, connected_at)
              VALUES (1, @realm, @rt, @by, @now)
              ON CONFLICT(id) DO UPDATE SET realm_id=@realm, refresh_token_enc=@rt, connected_by=@by, connected_at=@now, last_sync_error=NULL`)
    .run({ realm: realmId, rt: seal(body.refresh_token), by: p.by, now: new Date().toISOString() });
  storeTokens(body, realmId);
  syncSoon(1000);
  return null;
}

async function accessToken() {
  const c = conn();
  if (!c) throw new Error('QuickBooks is not connected.');
  if (access.token && access.realm === c.realm_id && access.exp > Date.now()) return { token: access.token, realm: c.realm_id };
  try {
    const body = await tokenRequest({ grant_type: 'refresh_token', refresh_token: unseal(c.refresh_token_enc) });
    storeTokens(body, c.realm_id);
    return { token: body.access_token, realm: c.realm_id };
  } catch (e) {
    if (e.code === 'invalid_grant') throw new Error('The QuickBooks connection has expired or was removed. A QuickBooks admin needs to connect it again from Settings.');
    throw e;
  }
}

export async function disconnect() {
  const c = conn();
  if (!c) return;
  const cfg = qboConfig();
  try {
    await fetch(cfg.revokeUrl, {
      method: 'POST',
      headers: { Authorization: 'Basic ' + Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString('base64'), 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ token: unseal(c.refresh_token_enc) }),
    });
  } catch (e) {
    console.warn('[qbo] revoke failed:', e.message);
  }
  access = { token: null, exp: 0, realm: null };
  db.prepare('DELETE FROM qbo_connection WHERE id = 1').run();
  db.prepare('DELETE FROM qbo_snapshot WHERE id = 1').run();
}

// ---------- API reads ----------

async function apiGet(path, params = {}, retried = false) {
  const cfg = qboConfig();
  const { token, realm } = await accessToken();
  const u = new URL(`${cfg.apiBase}/v3/company/${realm}/${path}`);
  for (const [k, v] of Object.entries({ ...params, minorversion: MINOR_VERSION })) u.searchParams.set(k, v);
  const r = await fetch(u, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  if (r.status === 401 && !retried) {
    // Access token no longer accepted: get a new one and try once more.
    access.token = null;
    return apiGet(path, params, true);
  }
  const body = await r.json().catch(() => ({}));
  const tid = r.headers.get('intuit_tid');
  if (!r.ok) {
    const f = body.Fault && body.Fault.Error && body.Fault.Error[0];
    // intuit_tid identifies the request for Intuit support; keep it with the error.
    console.warn(`[qbo] ${path.split('?')[0]} failed (${r.status}) intuit_tid=${tid || 'none'}`);
    throw new Error(`QuickBooks ${path.split('?')[0]}: ${f ? f.Detail || f.Message : r.status}${tid ? ` (intuit_tid ${tid})` : ''}`);
  }
  return body;
}

async function queryAll(entity, where = '') {
  const out = [];
  for (let start = 1; start < 100000; start += 1000) {
    const q = `select * from ${entity}${where ? ' where ' + where : ''} startposition ${start} maxresults 1000`;
    const body = await apiGet('query', { query: q });
    const rows = (body.QueryResponse && body.QueryResponse[entity]) || [];
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
}

// ---------- report parsing ----------

const num = (v) => { const n = Number(String(v ?? '').replace(/,/g, '')); return Number.isFinite(n) ? n : 0; };
const GROUPS = { Income: 'income', COGS: 'cogs', Expenses: 'expenses', OtherIncome: 'otherIncome', OtherExpenses: 'otherExpenses', GrossProfit: 'grossProfit', NetIncome: 'netIncome' };

// Turns a ProfitAndLoss report into { columnKey: { income, cogs, expenses, ... } }.
// The column key is the QuickBooks id for a Customers report ('total' for the
// total column) or the column title otherwise.
//
// With { accounts: true }, each column also gets accounts: [{ id, name, group,
// amt }], the cost and expense accounts the money went to (sub-accounts named
// "Parent › Child"). Only accounts with an amount in that column are kept.
export function parsePL(report, { accounts = false } = {}) {
  // With sub-customers, QuickBooks gives a parent two columns: its own
  // transactions, and "Total <parent>" (parent plus everything under it).
  // The total is kept apart as "<id>#total" so nothing is counted twice.
  const seen = new Set();
  const cols = ((report && report.Columns && report.Columns.Column) || []).map((c, i) => {
    const meta = (c.MetaData || []).find((m) => m.Name === 'ColKey');
    const title = String(c.ColTitle || '');
    let key = meta && meta.Value !== undefined && meta.Value !== '' ? String(meta.Value) : title;
    if (/^total$/i.test(title) || key === 'total') key = 'total';
    else if (seen.has(key) || /^total\s+/i.test(title)) key = key.replace(/#total$/, '') + '#total';
    seen.add(key);
    return { i, key, title };
  }).slice(1);
  const out = {};
  for (const c of cols) out[c.key] = { title: c.title, income: 0, cogs: 0, expenses: 0, otherIncome: 0, otherExpenses: 0, grossProfit: 0, netIncome: 0, ...(accounts ? { accounts: [] } : {}) };
  const COST = new Set(['cogs', 'expenses', 'otherExpenses']);
  // Adds one account line (a Data row) to every column that has an amount.
  const addAccount = (cd, path, grp) => {
    // A parent account's own postings come as a line named like the parent.
    const own = String((cd[0] && cd[0].value) || '').trim();
    const name = [...path, path[path.length - 1] === own ? '' : own].filter(Boolean).join(' › ');
    const id = cd[0] && cd[0].id ? String(cd[0].id) : name;
    for (const c of cols) {
      const amt = num(cd[c.i] && cd[c.i].value);
      if (amt) out[c.key].accounts.push({ id, name: name || 'Uncategorized', group: grp, amt });
    }
  };
  const walk = (rows, grp, path) => {
    for (const row of (rows && rows.Row) || []) {
      const g = GROUPS[row.group];
      if (g && row.Summary && row.Summary.ColData) {
        for (const c of cols) out[c.key][g] = num(row.Summary.ColData[c.i] && row.Summary.ColData[c.i].value);
        // Walk a cost section for its accounts (the section header is the group name, not part of the path).
        if (accounts && COST.has(g) && row.Rows) walk(row.Rows, g, []);
      } else if (row.Rows) {
        const head = row.Header && row.Header.ColData && row.Header.ColData[0] ? String(row.Header.ColData[0].value || '').trim() : '';
        walk(row.Rows, grp, grp && head ? [...path, head] : path);
      } else if (grp && accounts && row.ColData && (!row.type || row.type === 'Data')) {
        addAccount(row.ColData, path, grp);
      }
    }
  };
  walk(report && report.Rows, null, []);
  for (const k of Object.keys(out)) out[k].cost = out[k].cogs + out[k].expenses;
  return out;
}

const pl = (start, end, basis, by) => apiGet('reports/ProfitAndLoss', {
  start_date: start, end_date: end, accounting_method: basis, ...(by ? { summarize_column_by: by } : {}),
});

const ymd = (d) => d.toISOString().slice(0, 10);
const round = (n) => Math.round(n * 100) / 100;

// Pulls everything the dashboard shows and returns one snapshot object.
export async function buildSnapshot(today = new Date()) {
  const cfg = qboConfig();
  const realm = conn().realm_id;
  const info = await apiGet(`companyinfo/${realm}`);
  const companyName = (info.CompanyInfo && info.CompanyInfo.CompanyName) || '';
  let basis = 'Accrual', weekStart = 'Monday';
  try {
    const pref = await apiGet('preferences');
    basis = (pref.Preferences && pref.Preferences.ReportPrefs && pref.Preferences.ReportPrefs.ReportBasis) || 'Accrual';
    weekStart = (pref.Preferences && pref.Preferences.TimeTrackingPrefs && pref.Preferences.TimeTrackingPrefs.WorkWeekStartDate) || 'Monday';
  } catch { /* fall back to accrual, weeks from Monday */ }

  const customers = await queryAll('Customer');
  const projects = customers.map((c) => ({
    id: String(c.Id),
    name: c.FullyQualifiedName || c.DisplayName || `Customer ${c.Id}`,
    displayName: c.DisplayName || '',
    parentId: c.ParentRef ? String(c.ParentRef.value) : null,
    isProject: !!c.IsProject,
    isJob: !!c.Job,
  }));

  const year = today.getUTCFullYear(), month = today.getUTCMonth();
  const months = [];
  for (let m = 0; m <= month; m++) {
    const s = new Date(Date.UTC(year, m, 1)), e = m === month ? today : new Date(Date.UTC(year, m + 1, 0));
    const p = parsePL((await pl(ymd(s), ymd(e), basis, 'Customers')));
    months.push({ label: s.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }), partial: m === month, byCustomer: p });
  }
  const life = parsePL(await pl(cfg.historyStart, ymd(today), basis, 'Customers'), { accounts: true });

  const invoices = (await queryAll('Invoice', "Balance > '0'")).map((x) => ({
    id: String(x.Id), doc: x.DocNumber || '', customerId: x.CustomerRef ? String(x.CustomerRef.value) : null,
    customer: x.CustomerRef ? x.CustomerRef.name || '' : '', date: x.TxnDate || null, due: x.DueDate || x.TxnDate || null,
    total: num(x.TotalAmt), balance: num(x.Balance),
  }));
  const billProject = (b) => {
    for (const l of b.Line || []) {
      const d = l.AccountBasedExpenseLineDetail || l.ItemBasedExpenseLineDetail;
      if (d && d.CustomerRef) return String(d.CustomerRef.value);
    }
    return null;
  };
  const bills = (await queryAll('Bill', "Balance > '0'")).map((x) => ({
    id: String(x.Id), doc: x.DocNumber || '', vendor: x.VendorRef ? x.VendorRef.name || '' : '',
    customerId: billProject(x), date: x.TxnDate || null, due: x.DueDate || x.TxnDate || null, balance: num(x.Balance),
  }));
  const banks = await queryAll('Account', "AccountType = 'Bank'");
  const cash = banks.filter((a) => a.Active !== false).reduce((s, a) => s + num(a.CurrentBalance), 0);

  // Timesheet hours (Man hours tab). A failure here leaves the financial
  // numbers alone; the Man hours tab shows the error instead.
  let time = [], timeError = null;
  try {
    time = (await queryAll('TimeActivity', `TxnDate >= '${cfg.historyStart}'`)).map(timeRow).filter((t) => t.hours > 0);
  } catch (e) {
    timeError = String(e.message || e).slice(0, 300);
  }

  // Cost lines charged to a customer or project, for the spending breakdown.
  // A failure here leaves everything else alone; the app shows the error.
  let expenses = [], expensesError = null;
  try {
    expenses = await expenseLines(cfg.historyStart);
  } catch (e) {
    expensesError = String(e.message || e).slice(0, 300);
  }

  const fromStart = (x) => !x.date || x.date >= cfg.historyStart;
  return { expenses, expensesError, companyName, basis, year, since: cfg.historyStart, asOf: ymd(today), projects, months, life, invoices: invoices.filter(fromStart), bills: bills.filter(fromStart), cash: round(cash), weekStart, time, timeError };
}

// Every bill, expense (check, card or cash purchase) and vendor credit line
// since `since` that is charged to a customer or project. Item lines take the
// item's expense account, so each line lands in the same account the P&L uses.
const TXN_TYPES = [['Purchase', 'Expense'], ['Bill', 'Bill'], ['VendorCredit', 'Vendor credit']];
export async function expenseLines(since, fetch = queryAll) {
  const items = new Map((await fetch('Item')).map((i) => [String(i.Id), i]));
  const out = [];
  for (const [entity, label] of TXN_TYPES) {
    for (const t of await fetch(entity, `TxnDate >= '${since}'`)) out.push(...txnLines(t, label, items));
  }
  return out;
}

export function txnLines(t, label, items = new Map()) {
  // A purchase marked Credit is a refund, and a vendor credit lowers cost.
  const sign = label === 'Vendor credit' || t.Credit === true ? -1 : 1;
  const vendor = (t.EntityRef && t.EntityRef.name) || (t.VendorRef && t.VendorRef.name) || '';
  const out = [];
  for (const l of t.Line || []) {
    const a = l.AccountBasedExpenseLineDetail, it = l.ItemBasedExpenseLineDetail, d = a || it;
    if (!d || !d.CustomerRef || !d.CustomerRef.value) continue;
    const item = it && it.ItemRef ? items.get(String(it.ItemRef.value)) : null;
    const acct = a ? a.AccountRef : item && (item.ExpenseAccountRef || item.AssetAccountRef);
    out.push({
      qboId: String(d.CustomerRef.value),
      date: t.TxnDate || null,
      type: label,
      doc: t.DocNumber || '',
      vendor,
      accountId: acct && acct.value ? String(acct.value) : null,
      account: (acct && acct.name) || '',
      item: it && it.ItemRef ? it.ItemRef.name || (item && item.Name) || '' : '',
      memo: String(l.Description || '').slice(0, 200),
      amt: round(sign * num(l.Amount)),
    });
  }
  return out;
}

// One QuickBooks timesheet entry (TimeActivity), cut down to what the Man
// hours tab needs. Pay and billing rates are left out on purpose.
const ref = (r) => (r && r.value !== undefined && r.value !== null && r.value !== '' ? { id: String(r.value), name: r.name || '' } : null);
export function timeRow(t) {
  let hours = num(t.Hours) + num(t.Minutes) / 60;
  if (!hours && t.StartTime && t.EndTime) {
    const ms = new Date(t.EndTime) - new Date(t.StartTime);
    if (Number.isFinite(ms) && ms > 0) hours = ms / 36e5 - num(t.BreakHours) - num(t.BreakMinutes) / 60;
  }
  const emp = ref(t.EmployeeRef), ven = ref(t.VendorRef);
  const isVendor = t.NameOf === 'Vendor' ? !!ven : !emp && !!ven;
  const who = isVendor ? ven : emp;
  const project = ref(t.ProjectRef) || ref(t.CustomerRef);
  return {
    date: t.TxnDate || null,
    person: who ? { id: (isVendor ? 'V' : 'E') + who.id, name: who.name || `${isVendor ? 'Vendor' : 'Employee'} ${who.id}` } : null,
    customerId: project ? project.id : null,
    item: ref(t.ItemRef),
    class: ref(t.ClassRef),
    payrollItem: ref(t.PayrollItemRef),
    department: ref(t.DepartmentRef),
    hours: Math.max(0, Math.round(hours * 100) / 100),
  };
}

// ---------- sync loop ----------

let running = null;
export function syncNow() {
  if (running) return running;
  running = (async () => {
    try {
      if (!qboConfigured() || !conn()) return;
      const snap = await buildSnapshot();
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO qbo_snapshot (id, data, synced_at) VALUES (1, @d, @t)
                  ON CONFLICT(id) DO UPDATE SET data=@d, synced_at=@t`).run({ d: JSON.stringify(snap), t: now });
      db.prepare('UPDATE qbo_connection SET company_name = ?, last_sync_at = ?, last_sync_error = NULL WHERE id = 1').run(snap.companyName, now);
    } catch (e) {
      console.warn('[qbo] sync failed:', e.message);
      db.prepare('UPDATE qbo_connection SET last_sync_error = ? WHERE id = 1').run(String(e.message).slice(0, 500));
    } finally {
      running = null;
    }
  })();
  return running;
}

let soon = null;
function syncSoon(ms) {
  clearTimeout(soon);
  soon = setTimeout(() => syncNow(), ms);
  if (soon.unref) soon.unref();
}

let loop = null;
export function startSyncLoop() {
  if (loop || !qboConfigured()) return;
  const every = qboConfig().syncMinutes * 60 * 1000;
  loop = setInterval(() => syncNow(), every);
  if (loop.unref) loop.unref();
  syncSoon(30 * 1000);
  console.log(`[qbo] syncing every ${qboConfig().syncMinutes} min (${qboConfig().env})`);
}

// ---------- what the dashboard reads ----------

export function status() {
  const c = conn();
  const cfg = qboConfig();
  return {
    configured: qboConfigured(),
    environment: cfg.env,
    connected: !!c,
    companyName: c ? c.company_name || null : null,
    connectedBy: c ? c.connected_by : null,
    connectedAt: c ? c.connected_at : null,
    lastSyncAt: c ? c.last_sync_at : null,
    lastSyncError: c ? c.last_sync_error : null,
    syncing: !!running,
    syncMinutes: cfg.syncMinutes,
  };
}

export function snapshot() {
  const r = db.prepare('SELECT data, synced_at FROM qbo_snapshot WHERE id = 1').get();
  if (!r) return null;
  try { return { ...JSON.parse(r.data), syncedAt: r.synced_at }; } catch { return null; }
}

export function links() {
  const m = new Map();
  for (const r of db.prepare('SELECT qbo_id, job_id FROM qbo_links').all()) m.set(r.qbo_id, r.job_id);
  return m;
}

// A job tag was removed: drop the QuickBooks matches that pointed to it.
export function unlinkJob(jobId) {
  db.prepare('DELETE FROM qbo_links WHERE job_id = ?').run(String(jobId));
}

export function saveLinks(map, by) {
  const now = new Date().toISOString();
  const del = db.prepare('DELETE FROM qbo_links WHERE qbo_id = ?');
  const put = db.prepare(`INSERT INTO qbo_links (qbo_id, job_id, updated_by, updated_date) VALUES (?, ?, ?, ?)
                          ON CONFLICT(qbo_id) DO UPDATE SET job_id=excluded.job_id, updated_by=excluded.updated_by, updated_date=excluded.updated_date`);
  db.transaction(() => {
    for (const [qboId, jobId] of Object.entries(map)) {
      if (!/^\d+$/.test(qboId)) continue;
      if (jobId) put.run(qboId, String(jobId), by, now); else del.run(qboId);
    }
  })();
}

const AGING = [['Current', -Infinity, 0], ['1–30 days', 1, 30], ['31–60 days', 31, 60], ['61–90 days', 61, 90], ['Over 90', 91, Infinity]];

// Builds the Financials data one person may see.
//   jobs: [] = every job (and company-wide totals); otherwise only QuickBooks
//   projects linked to these job ids, and no company-wide figures.
export function financialsFor(snap, linkMap, jobs, jobNames = new Map()) {
  const all = !jobs || jobs.length === 0;
  const allowedJob = new Set((jobs || []).map(String));
  // A QuickBooks project is shown if it is linked to an allowed job, or (for
  // everyone-access) if it is a project/sub-customer or has activity.
  const visible = (id) => {
    const j = linkMap.get(id);
    return all ? true : !!(j && allowedJob.has(j));
  };
  const projById = new Map(snap.projects.map((p) => [p.id, p]));
  const rootOf = (p) => { let r = p; for (let n = 0; r && r.parentId && projById.has(r.parentId) && n < 20; n++) r = projById.get(r.parentId); return r || p; };
  const shortName = (p) => p.displayName || String(p.name).split(':').pop();
  const anyActivity = (id) => (snap.life[id] && (snap.life[id].income || snap.life[id].cost)) || snap.invoices.some((i) => i.customerId === id) || snap.bills.some((b) => b.customerId === id);

  const jobsOut = [];
  for (const p of snap.projects) {
    if (!visible(p.id)) continue;
    const linked = linkMap.get(p.id) || null;
    if (all && !linked && !p.isProject && !p.isJob && !anyActivity(p.id)) continue;
    const l = snap.life[p.id] || {};
    const monthly = snap.months.map((m) => m.byCustomer[p.id] || {});
    jobsOut.push({
      qboId: p.id,
      job: linked,
      jobName: linked ? jobNames.get(linked) || null : null,
      name: p.name,
      shortName: shortName(p),
      kind: p.isProject ? 'project' : p.isJob ? 'sub-customer' : 'customer',
      // Every figure on this row is this customer's or project's own, never a
      // roll-up, so adding a customer and its projects together is safe.
      parentId: p.parentId,
      customerId: rootOf(p).id,
      customerName: shortName(rootOf(p)),
      life: { income: round(l.income || 0), cost: round(l.cost || 0), net: round((l.income || 0) - (l.cost || 0)) },
      ytd: {
        income: round(monthly.reduce((s, m) => s + (m.income || 0), 0)),
        cost: round(monthly.reduce((s, m) => s + (m.cost || 0), 0)),
      },
      monthly: { income: monthly.map((m) => round(m.income || 0)), cost: monthly.map((m) => round(m.cost || 0)) },
      openInvoices: round(snap.invoices.filter((i) => i.customerId === p.id).reduce((s, i) => s + i.balance, 0)),
      // Cost to date by account, from the same P&L as life.cost.
      categories: (l.accounts || []).map((a) => ({ id: a.id, name: a.name, amt: round(a.amt) })),
    });
  }
  jobsOut.sort((a, b) => b.life.income - a.life.income);
  const ids = new Set(jobsOut.map((j) => j.qboId));

  const months = snap.months.map((m) => m.label);
  const sum = (key) => snap.months.map((m) => round(all ? (m.byCustomer.total || {})[key] || 0 : [...ids].reduce((s, id) => s + ((m.byCustomer[id] || {})[key] || 0), 0)));

  const asOf = new Date(snap.asOf + 'T00:00:00Z');
  const daysLate = (due) => due ? Math.floor((asOf - new Date(due + 'T00:00:00Z')) / 864e5) : 0;
  const inv = snap.invoices.filter((i) => all || ids.has(i.customerId));
  const aging = AGING.map(([b, lo, hi]) => ({ b, v: round(inv.filter((i) => { const d = daysLate(i.due); return d >= lo && d <= hi; }).reduce((s, i) => s + i.balance, 0)) }));
  const ap = snap.bills.filter((b) => all || ids.has(b.customerId)).map((b) => ({
    vendor: b.vendor, inv: b.doc, due: b.due, amt: b.balance, qboId: b.customerId,
    proj: b.customerId ? (linkMap.get(b.customerId) || (projById.get(b.customerId) || {}).name || '') : '',
  }));

  return {
    source: 'quickbooks',
    companyName: snap.companyName,
    basis: snap.basis,
    asOf: snap.asOf,
    syncedAt: snap.syncedAt,
    scope: all ? 'company' : 'jobs',
    since: snap.since || qboConfig().historyStart,
    months,
    partialLast: snap.months.length ? !!snap.months[snap.months.length - 1].partial : false,
    revenue: sum('income'),
    cost: sum('cost'),
    cash: all ? snap.cash : null,
    ar: aging,
    // Open invoices one by one, so the app can break receivables down per project.
    invoices: inv.map((i) => ({ doc: i.doc, qboId: i.customerId, date: i.date, due: i.due, amt: round(i.balance) })),
    ap,
    jobs: jobsOut,
    // Bill, expense and vendor credit lines behind the categories.
    expenses: (snap.expenses || []).filter((x) => ids.has(x.qboId)),
    expensesError: snap.expensesError || null,
  };
}
