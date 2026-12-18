// Team Dashboard API, used by the 3Phase Dashboard desktop app.
//
// People sign in to the desktop app with their Microsoft 365 work account.
// The app sends the Microsoft access token here; we check its signature and
// that it was issued by our own tenant for the dashboard app. Access inside
// the dashboard is managed here too:
//   - Owner: fixed by the DASHBOARD_OWNER_EMAIL setting. Sees everything and
//     is the only one who can add or remove Admins.
//   - Admin: sees everything; adds and removes Users and sets what they see.
//   - User: sees only the tabs, jobs and dollar figures an Admin gave them.
//   - Anyone else: signed in, but no access until added.
//
// Settings (Render environment variables). If any is missing, every endpoint
// here answers 503 and nothing else in the server is affected.
//   DASHBOARD_TENANT_ID    Directory (tenant) ID of the Microsoft 365 tenant
//   DASHBOARD_CLIENT_ID    Application (client) ID of the dashboard app registration
//   DASHBOARD_OWNER_EMAIL  Microsoft 365 sign-in address of the Owner
//
// This router does not use the PhaseMaster sign-in (authRequired); Microsoft
// tokens and PhaseMaster tokens are separate.

import express from 'express';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import db from './db.js';
import * as qbo from './qbo.js';
import * as rentals from './rentals.js';
import * as co from './change-orders.js';
import { updateFeed, updateDownload } from './dashboard-updates.js';

const router = express.Router();

export const ALL_TABS = ['overview', 'financials', 'progress', 'change-orders', 'quotes', 'hours', 'schedule', 'rentals', 'costs'];

db.exec(`
  CREATE TABLE IF NOT EXISTS dashboard_members (
    email TEXT PRIMARY KEY,           -- lower case
    name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'User',-- 'Admin' | 'User'
    tabs TEXT NOT NULL DEFAULT '[]',  -- JSON array of tab ids
    show_money INTEGER NOT NULL DEFAULT 0,
    jobs TEXT NOT NULL DEFAULT '[]',  -- JSON array of dashboard job tags; [] = all jobs
    updated_by TEXT,
    created_date TEXT NOT NULL,
    updated_date TEXT NOT NULL
  );
  -- Job tags shown in the app's Jobs menu. The Owner and Admins add and remove them.
  CREATE TABLE IF NOT EXISTS dashboard_jobs (
    code TEXT PRIMARY KEY,            -- short tag, e.g. HOU3 (upper case)
    name TEXT NOT NULL DEFAULT '',
    city TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'On track',
    created_by TEXT,
    created_date TEXT NOT NULL,
    updated_date TEXT NOT NULL
  );
`);

export const JOB_STATUSES = ['On track', 'At risk', 'Closing out'];
const listJobTags = () => db.prepare('SELECT code, name, city, status FROM dashboard_jobs ORDER BY code').all()
  .map((r) => ({ id: r.code, code: r.code, name: r.name, city: r.city, status: r.status }));

// Exported for tests. Returns { job } or { error }.
export function cleanJob(b) {
  const code = String((b && b.code) || '').trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9-]{1,11}$/.test(code)) return { error: 'A job tag is 2 to 12 letters, numbers or dashes, like HOU3.' };
  const name = String(b.name || '').trim().slice(0, 120);
  if (!name) return { error: 'Give the job a name.' };
  return { job: { code, name, city: String(b.city || '').trim().slice(0, 80), status: JOB_STATUSES.includes(b.status) ? b.status : 'On track' } };
}

const cfg = () => ({
  tenant: (process.env.DASHBOARD_TENANT_ID || '').trim(),
  client: (process.env.DASHBOARD_CLIENT_ID || '').trim(),
  owner: norm(process.env.DASHBOARD_OWNER_EMAIL || ''),
});

export function norm(email) {
  return String(email || '').trim().toLowerCase();
}

// ---------- Microsoft token check ----------

let jwks = { keys: new Map(), fetchedAt: 0 };

async function signingKey(kid, tenant) {
  const fresh = Date.now() - jwks.fetchedAt < 6 * 60 * 60 * 1000;
  if (!jwks.keys.has(kid) || !fresh) {
    // Refetch at most once a minute, so a forged kid can't make us hammer Microsoft.
    if (Date.now() - jwks.fetchedAt > 60 * 1000 || !fresh) {
      const r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenant)}/discovery/v2.0/keys`);
      if (!r.ok) throw new Error(`Microsoft key download failed (${r.status})`);
      const body = await r.json();
      const keys = new Map();
      for (const k of body.keys || []) {
        if (k.kty === 'RSA' && k.kid) keys.set(k.kid, crypto.createPublicKey({ key: k, format: 'jwk' }));
      }
      jwks = { keys, fetchedAt: Date.now() };
    }
  }
  const key = jwks.keys.get(kid);
  if (!key) throw new Error('Unknown signing key');
  return key;
}

// Exported for tests: checks claims after the signature has been verified.
export function checkClaims(p, { tenant, client }) {
  const audOk = p.aud === client || p.aud === `api://${client}`;
  const issOk = p.iss === `https://login.microsoftonline.com/${tenant}/v2.0` || p.iss === `https://sts.windows.net/${tenant}/`;
  if (!audOk) return 'Token is not for the dashboard';
  if (!issOk || p.tid !== tenant) return 'Token is not from the company tenant';
  const scopes = String(p.scp || '').split(' ');
  if (!scopes.includes('access_as_user')) return 'Token is missing the dashboard permission';
  return null;
}

async function verifyMicrosoftToken(token, c) {
  const decoded = jwt.decode(token, { complete: true });
  if (!decoded || !decoded.header || decoded.header.alg !== 'RS256') throw new Error('Not a Microsoft token');
  const key = await signingKey(decoded.header.kid, c.tenant);
  const p = jwt.verify(token, key, { algorithms: ['RS256'], clockTolerance: 60 });
  const problem = checkClaims(p, c);
  if (problem) throw new Error(problem);
  const email = norm(p.preferred_username || p.upn || p.email || '');
  if (!email) throw new Error('Token has no sign-in name');
  return { email, name: p.name || email, oid: p.oid };
}

router.use(async (req, res, next) => {
  const c = cfg();
  if (!c.tenant || !c.client || !c.owner) {
    return res.status(503).json({ error: 'The dashboard is not set up on the server yet.' });
  }
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'Sign in required' });
  try {
    req.msUser = await verifyMicrosoftToken(h.slice(7), c);
    req.access = accessFor(req.msUser.email, c.owner);
    next();
  } catch (err) {
    res.status(401).json({ error: 'Sign in required', detail: err.message });
  }
});

// ---------- Access ----------

function rowToMember(r) {
  const parse = (s) => { try { const v = JSON.parse(s || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } };
  return {
    email: r.email,
    name: r.name || '',
    role: r.role === 'Admin' ? 'Admin' : 'User',
    tabs: parse(r.tabs).filter((t) => ALL_TABS.includes(t)),
    showMoney: !!r.show_money,
    jobs: parse(r.jobs).map(String),
  };
}

function getMember(email) {
  const r = db.prepare('SELECT * FROM dashboard_members WHERE email = ?').get(norm(email));
  return r ? rowToMember(r) : null;
}

export function accessFor(email, owner, member = getMember(email)) {
  const base = { tabs: [], showMoney: false, jobs: [], canManageUsers: false, canSetAdmins: false, store: 'server' };
  if (norm(email) === owner) return { ...base, role: 'Owner', tabs: ALL_TABS, showMoney: true, canManageUsers: true, canSetAdmins: true };
  if (!member) return { ...base, role: null };
  if (member.role === 'Admin') return { ...base, role: 'Admin', tabs: ALL_TABS, showMoney: true, canManageUsers: true };
  return { ...base, role: 'User', tabs: member.tabs, showMoney: member.showMoney, jobs: member.jobs };
}

// Exported for tests. Returns an error message, or null if allowed.
export function checkSave(actor, old, m, owner) {
  if (!actor.canManageUsers) return 'Only the owner or an admin can change who sees what.';
  if (!/^[^\s@]+@[^\s@]+$/.test(String(m.email || '').trim())) return "That doesn't look like an email address.";
  if (norm(m.email) === owner || m.role === 'Owner') return "The owner's access can't be changed.";
  if ((m.role === 'Admin' || (old && old.role === 'Admin')) && !actor.canSetAdmins) return 'Only the owner can add, change or remove admins.';
  return null;
}

export function checkRemove(actor, old, email, owner) {
  if (!actor.canManageUsers) return 'Only the owner or an admin can change who sees what.';
  if (norm(email) === owner) return "The owner's access can't be changed.";
  if (old && old.role === 'Admin' && !actor.canSetAdmins) return 'Only the owner can add, change or remove admins.';
  return null;
}

router.get('/me', (req, res) => {
  res.json({ user: req.msUser, access: req.access });
});

router.get('/members', (req, res) => {
  if (!req.access.canManageUsers) return res.status(403).json({ error: 'Only the owner or an admin can change who sees what.' });
  const rows = db.prepare('SELECT * FROM dashboard_members ORDER BY role, email').all();
  res.json(rows.map(rowToMember));
});

router.put('/members/:email', (req, res) => {
  const owner = cfg().owner;
  const email = norm(req.params.email);
  const b = req.body || {};
  const m = {
    email,
    name: String(b.name || '').slice(0, 200),
    role: b.role === 'Admin' ? 'Admin' : b.role === 'Owner' ? 'Owner' : 'User',
    tabs: (Array.isArray(b.tabs) ? b.tabs : []).filter((t) => ALL_TABS.includes(t)),
    showMoney: !!b.showMoney,
    jobs: (Array.isArray(b.jobs) ? b.jobs : []).map(String).slice(0, 500),
  };
  const problem = checkSave(req.access, getMember(email), m, owner);
  if (problem) return res.status(403).json({ error: problem });
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO dashboard_members (email, name, role, tabs, show_money, jobs, updated_by, created_date, updated_date)
    VALUES (@email, @name, @role, @tabs, @show_money, @jobs, @by, @now, @now)
    ON CONFLICT(email) DO UPDATE SET name=@name, role=@role, tabs=@tabs, show_money=@show_money, jobs=@jobs, updated_by=@by, updated_date=@now
  `).run({ email, name: m.name, role: m.role, tabs: JSON.stringify(m.tabs), show_money: m.showMoney ? 1 : 0, jobs: JSON.stringify(m.jobs), by: req.msUser.email, now });
  res.json(getMember(email));
});

router.delete('/members/:email', (req, res) => {
  const owner = cfg().owner;
  const email = norm(req.params.email);
  const problem = checkRemove(req.access, getMember(email), email, owner);
  if (problem) return res.status(403).json({ error: problem });
  db.prepare('DELETE FROM dashboard_members WHERE email = ?').run(email);
  res.json({ ok: true });
});

// Job tags. Everyone on the list sees the jobs they were given (all of them
// when their list is empty); the Owner and Admins add, edit and remove tags.
router.get('/jobs', (req, res) => {
  const a = req.access;
  if (!a.role) return res.status(403).json({ error: "You haven't been given access to the dashboard." });
  const all = listJobTags();
  res.json(a.jobs && a.jobs.length ? all.filter((j) => a.jobs.includes(j.code)) : all);
});

router.put('/jobs/:code', (req, res) => {
  if (!req.access.canManageUsers) return res.status(403).json({ error: 'Only the owner or an admin can add or remove jobs.' });
  const { job, error } = cleanJob({ ...(req.body || {}), code: req.params.code });
  if (error) return res.status(400).json({ error });
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO dashboard_jobs (code, name, city, status, created_by, created_date, updated_date)
    VALUES (@code, @name, @city, @status, @by, @now, @now)
    ON CONFLICT(code) DO UPDATE SET name=@name, city=@city, status=@status, updated_date=@now
  `).run({ ...job, by: req.msUser.email, now });
  res.json(listJobTags());
});

router.delete('/jobs/:code', (req, res) => {
  if (!req.access.canManageUsers) return res.status(403).json({ error: 'Only the owner or an admin can add or remove jobs.' });
  const code = String(req.params.code || '').trim().toUpperCase();
  db.transaction(() => {
    db.prepare('DELETE FROM dashboard_jobs WHERE code = ?').run(code);
    // Take the tag off people's job lists and off QuickBooks matches.
    for (const r of db.prepare('SELECT email, jobs FROM dashboard_members').all()) {
      const m = rowToMember({ ...r, role: 'User', tabs: '[]' });
      if (m.jobs.includes(code)) db.prepare('UPDATE dashboard_members SET jobs = ? WHERE email = ?').run(JSON.stringify(m.jobs.filter((j) => j !== code)), r.email);
    }
    qbo.unlinkJob(code);
    rentals.unlinkJob(code);
  })();
  res.json(listJobTags());
});

// ---------- QuickBooks (Financials tab) ----------

const managersOnly = (req, res) => {
  if (req.access.canManageUsers) return false;
  res.status(403).json({ error: 'Only the owner or an admin can manage the QuickBooks connection.' });
  return true;
};
const notSetUp = (res) => res.status(503).json({ error: 'QuickBooks is not set up on the server yet (QBO_CLIENT_ID and QBO_CLIENT_SECRET).' });

router.get('/qbo/status', (req, res) => {
  if (managersOnly(req, res)) return;
  res.json(qbo.status());
});

// Starts the "Connect to QuickBooks" sign-in. The app opens the returned link
// in the browser; a QuickBooks admin approves it there.
router.post('/qbo/connect', (req, res) => {
  if (managersOnly(req, res)) return;
  if (!qbo.qboConfigured()) return notSetUp(res);
  res.json({ url: qbo.connectUrl(req.msUser.email) });
});

router.post('/qbo/sync', async (req, res) => {
  if (managersOnly(req, res)) return;
  if (!qbo.qboConfigured()) return notSetUp(res);
  await qbo.syncNow();
  res.json(qbo.status());
});

router.post('/qbo/disconnect', async (req, res) => {
  if (managersOnly(req, res)) return;
  try { await qbo.disconnect(); res.json(qbo.status()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// QuickBooks customers/projects with the dashboard job each one is linked to.
router.get('/qbo/projects', (req, res) => {
  if (managersOnly(req, res)) return;
  const snap = qbo.snapshot();
  const links = qbo.links();
  const jobs = listJobTags().map((j) => ({ id: j.code, name: j.name }));
  const projects = (snap ? snap.projects : []).map((p) => ({ ...p, job: links.get(p.id) || null, suggested: links.has(p.id) ? null : suggestJob(p, jobs) }));
  res.json({ projects, jobs });
});

router.put('/qbo/links', (req, res) => {
  if (managersOnly(req, res)) return;
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const known = new Set(listJobTags().map((j) => j.code));
  const clean = {};
  for (const [k, v] of Object.entries(b)) clean[k] = v && known.has(String(v)) ? String(v) : null;
  qbo.saveLinks(clean, req.msUser.email);
  res.json({ ok: true });
});

// Exported for tests: best-guess job for a QuickBooks project, by name.
export function suggestJob(p, jobs) {
  const k = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const names = [k(p.displayName), k(p.name), k(String(p.name).split(':').pop())].filter(Boolean);
  // Also "HOU3 - Electrical" -> job tag HOU3.
  const hit = jobs.find((j) => names.includes(k(j.name))) || jobs.find((j) => k(j.name).length >= 4 && names.some((n) => n.includes(k(j.name))))
    || jobs.find((j) => k(j.id).length >= 3 && names.some((n) => n === k(j.id) || n.startsWith(k(j.id) + ' ')));
  return hit ? String(hit.id) : null;
}

// ---------- Equipment rentals from SharePoint (Rentals tab) ----------

const rentalManagers = (req, res) => {
  if (req.access.canManageUsers) return false;
  res.status(403).json({ error: 'Only the owner or an admin can manage the SharePoint rentals sync.' });
  return true;
};

router.get('/rentals/status', (req, res) => {
  if (rentalManagers(req, res)) return;
  res.json(rentals.status());
});

router.post('/rentals/sync', async (req, res) => {
  if (rentalManagers(req, res)) return;
  if (!rentals.rentalsConfigured()) return res.status(503).json({ error: 'The SharePoint rentals sync is not set up on the server yet (RENTALS_CLIENT_SECRET).' });
  await rentals.syncNow();
  res.json(rentals.status());
});

// Job site addresses on the latest report, with the dashboard job each belongs to.
router.get('/rentals/sites', (req, res) => {
  if (rentalManagers(req, res)) return;
  const jobs = listJobTags().map((j) => ({ id: j.code, name: j.name, city: j.city }));
  res.json({ sites: rentals.sitesList(jobs), jobs });
});

router.put('/rentals/sites', (req, res) => {
  if (rentalManagers(req, res)) return;
  const b = req.body && typeof req.body === 'object' ? req.body : {};
  const known = new Set(listJobTags().map((j) => j.code));
  const clean = {};
  for (const [k, v] of Object.entries(b).slice(0, 500)) clean[String(k).slice(0, 300)] = v && known.has(String(v)) ? String(v) : null;
  rentals.saveSiteLinks(clean, req.msUser.email);
  res.json({ ok: true });
});

// Where repair and pickup requests go (Owner and Admins).
router.get('/rentals/request-settings', (req, res) => {
  if (rentalManagers(req, res)) return;
  res.json(rentals.requestSettings());
});

router.put('/rentals/request-settings', (req, res) => {
  if (rentalManagers(req, res)) return;
  const { settings, error } = rentals.cleanRequestSettings(req.body || {});
  if (error) return res.status(400).json({ error });
  rentals.saveRequestSettings(settings);
  res.json(rentals.requestSettings());
});

// A repair or pickup request. The server writes the email; the desktop app
// sends it from the person's own mailbox and then reports back.
// Body: { kind: 'pickup'|'repair', ics: [...], note, readyDate, preview: true|false }
router.post('/rentals/requests', (req, res) => {
  const a = req.access;
  if (!a.tabs.includes('rentals')) return res.status(403).json({ error: "You don't have access to rentals." });
  const jobNames = new Map(listJobTags().map((j) => [j.code, j.name]));
  const c = rentals.composeRequest(rentals.rentalsView(a.jobs, jobNames), req.body || {}, req.msUser, rentals.requestSettings());
  if (c.error) return res.status(400).json({ error: c.error });
  if (req.body && req.body.preview) return res.json({ email: c.email });
  res.json({ id: rentals.logRequest(c, req.msUser), email: c.email });
});

router.post('/rentals/requests/:id/result', (req, res) => {
  const b = req.body || {};
  if (!rentals.markRequest(Number(req.params.id), req.msUser.email, !!b.ok, b.error)) return res.status(404).json({ error: 'No such request waiting to be sent.' });
  res.json({ ok: true });
});

// What's on rent, for the jobs this person may see.
router.get('/rentals', (req, res) => {
  const a = req.access;
  if (!a.tabs.includes('rentals')) return res.status(403).json({ error: "You don't have access to rentals." });
  if (!rentals.rentalsConfigured()) return res.json({ source: 'none', reason: 'not-set-up' });
  const jobNames = new Map(listJobTags().map((j) => [j.code, j.name]));
  const v = rentals.rentalsView(a.jobs, jobNames);
  if (!v) return res.json({ source: 'none', reason: 'first-sync', error: rentals.status().lastSyncError });
  res.json(v);
});

// ---------- Change orders (Change orders tab) ----------

const coTab = (req, res) => {
  if (req.access.tabs.includes('change-orders')) return false;
  res.status(403).json({ error: "You don't have access to change orders." });
  return true;
};
const jobOk = (a, code) => !a.jobs.length || a.jobs.map(String).includes(String(code));

router.get('/change-orders', (req, res) => {
  if (coTab(req, res)) return;
  const a = req.access;
  res.json({ orders: co.list(a.jobs, a.showMoney), statuses: co.STATUSES, canManage: !!a.canManageUsers });
});

// Costs, equipment, letter text and each job's letter details.
router.get('/change-orders/settings', (req, res) => {
  if (!req.access.tabs.includes('costs') && coTab(req, res)) return;
  res.json(co.settings());
});

// Costs tab: the Owner, Admins, and users who were given the Costs tab.
router.put('/change-orders/settings', (req, res) => {
  if (!req.access.tabs.includes('costs')) return res.status(403).json({ error: "You don't have access to edit costs." });
  const { settings } = co.cleanSettings(req.body || {});
  co.saveSettings(settings, req.msUser.email);
  res.json(co.settings());
});

// Prices the form. With preview, only answers the priced order. Otherwise
// numbers it, logs it and sends back the PDF (base64).
router.post('/change-orders', async (req, res) => {
  if (coTab(req, res)) return;
  const a = req.access;
  const b = req.body || {};
  const jobs = new Map(listJobTags().map((j) => [j.code, { name: j.name, city: j.city }]));
  const { order, error } = co.priceOrder(b, co.settings(), jobs);
  if (error) return res.status(400).json({ error });
  if (!jobOk(a, order.job)) return res.status(403).json({ error: "You don't have access to that job." });
  if (b.preview) return res.json({ order });
  const id = co.create(order, req.msUser);
  const saved = co.get(id);
  try {
    const pdf = await co.renderPdf(saved.order);
    res.json({ id, number: saved.order.number, fileName: co.fileName(saved.order), pdf: pdf.toString('base64') });
  } catch (err) {
    res.status(500).json({ error: `Change order ${saved.order.number} was saved, but the PDF failed: ${err.message}` });
  }
});

router.get('/change-orders/:id/pdf', async (req, res) => {
  if (coTab(req, res)) return;
  const saved = co.get(req.params.id);
  if (!saved || !jobOk(req.access, saved.row.job_code)) return res.status(404).json({ error: 'No such change order.' });
  const pdf = await co.renderPdf(saved.order);
  res.json({ id: saved.row.id, number: saved.order.number, fileName: co.fileName(saved.order), pdf: pdf.toString('base64') });
});

router.put('/change-orders/:id/status', (req, res) => {
  if (coTab(req, res)) return;
  const saved = co.get(req.params.id);
  if (!saved || !jobOk(req.access, saved.row.job_code)) return res.status(404).json({ error: 'No such change order.' });
  if (!req.access.canManageUsers && saved.row.created_by !== req.msUser.email) return res.status(403).json({ error: 'Only the person who wrote it, or an admin, can change its status.' });
  if (!co.setStatus(saved.row.id, String((req.body || {}).status || ''), req.msUser.email)) return res.status(400).json({ error: 'Pick Draft, Submitted, Approved or Rejected.' });
  res.json({ ok: true });
});

router.delete('/change-orders/:id', (req, res) => {
  if (!req.access.canManageUsers) return res.status(403).json({ error: 'Only the owner or an admin can delete a change order.' });
  if (!co.remove(req.params.id)) return res.status(404).json({ error: 'No such change order.' });
  res.json({ ok: true });
});

// Desktop app updates: only for people on the access list.
const onList = (req, res) => {
  if (req.access.role) return false;
  res.status(403).json({ error: "You haven't been given access to the dashboard." });
  return true;
};
router.get('/updates/download/:assetId', (req, res) => { if (!onList(req, res)) updateDownload(req, res); });
router.get('/updates/:target/:arch/:current', (req, res) => { if (!onList(req, res)) updateFeed(req, res); });

// The Financials numbers this person may see.
router.get('/financials', (req, res) => {
  const a = req.access;
  if (!a.tabs.includes('financials') || !a.showMoney) return res.status(403).json({ error: "You don't have access to financials." });
  if (!qbo.qboConfigured()) return res.json({ source: 'none', reason: 'not-set-up' });
  const snap = qbo.snapshot();
  if (!snap) return res.json({ source: 'none', reason: qbo.status().connected ? 'first-sync' : 'not-connected' });
  const jobNames = new Map(listJobTags().map((j) => [j.code, j.name]));
  res.json(qbo.financialsFor(snap, qbo.links(), a.jobs, jobNames));
});

export default router;
