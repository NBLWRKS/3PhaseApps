// Change orders for the Team Dashboard.
//
// Someone fills in the "New change order" form in the desktop app: the job,
// who it's for, the scope, the crew (workers x hours a day x days, per
// trade), travel, equipment, material and outside costs. The server prices
// it from the cost settings below, gives it the next number for that job,
// keeps it in the change order log and draws the PDF as a quote letter in
// the company's change order format (like "FedEx Aldine - EI Change Order -
// Arc Flash Study"): letterhead, title, date, Attention, Re, scope, the
// Quoted Adder Price, terms A to C, D the price details, E what the price
// includes, F what it does not include, and the sign-off.
//
// Default costs (the user's cost sheets and instructions, 2026-12-18):
//   - labor: $65 per man hour mechanical, $75 electrical, supervisor $130
//   - travel (remob/demob): $1,500 per person
//   - per diem: $1,172.12 per person per week
//   - equipment weekly: scissor lift $850, forklift $900, crane $1,500;
//     rental drop off / pick up $600 a trip
//   - admin fee 15%, sales tax 8.25% (on outside costs marked taxable)
// People with the Costs tab (the Owner, Admins, and users given it) can
// change them.

import PDFDocument from 'pdfkit';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import db from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOGO = path.join(__dirname, '..', 'assets', 'logo-letter.jpg');

db.exec(`
  CREATE TABLE IF NOT EXISTS co_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    data TEXT NOT NULL,
    updated_by TEXT,
    updated_date TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS change_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_code TEXT NOT NULL,
    seq INTEGER NOT NULL,
    number TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'Draft',
    total REAL NOT NULL,
    man_hours REAL NOT NULL,
    data TEXT NOT NULL,          -- JSON: the cleaned form and the priced lines
    created_by TEXT NOT NULL,
    created_by_name TEXT,
    created_date TEXT NOT NULL,
    updated_by TEXT,
    updated_date TEXT NOT NULL,
    UNIQUE (job_code, seq)
  );
`);

export const STATUSES = ['Draft', 'Submitted', 'Approved', 'Rejected'];
export const TRADES = ['Mechanical', 'Electrical'];

export const DEFAULT_TERMS = [
  'Price is firm and work approved by PM.',
  'As pertaining to liquidated damages, 3 Phase Conveyor LLC. assumes no liability for delays in the work of others, or delays stemming from errors in the fabrication of material supplied by others.',
  'As pertaining to meeting deadlines, 3 Phase Conveyor LLC. assumes no liability if the material handling supplier or electrical contractor fails to meet their deadlines. If 3 Phase Conveyors must work overtime or bring in additional resources to meet deadlines, additional charges will be charged to the customer at rates below after Customer approval. Initial 30% invoice upon issue of PO and late payment are subject to late fee charges. Payment Net 15 days.',
];

export const DEFAULT_SETTINGS = {
  rates: { Mechanical: 65, Electrical: 75 },
  supervisorRate: 130,
  travelPerPerson: 1500,
  perDiemWeekly: 1172.12,
  equipment: [
    { id: 'scissor', name: 'Scissor lift', weekly: 850 },
    { id: 'forklift', name: 'Forklift', weekly: 900 },
    { id: 'crane', name: 'Crane', weekly: 1500 },
  ],
  tripRate: 600,
  adminFeePercent: 15,
  salesTaxPercent: 8.25,
  company: {
    name: '3 Phase Conveyor LLC.',
    address1: '123 E WM J Bryan Parkway',
    address2: 'Bryan TX 77803',
    contactName: 'Vino Silva',
    contactTitle: 'VP',
    contactPhone: '817.583.2421',
  },
  terms: DEFAULT_TERMS,
  extraWork: 'Additional extra work will be charged at {rate}/hr. per man plus OT or Holiday rates if applicable. Supervisor rate extension will be charged at {supervisor}/hr. plus OT & Holiday rates if applicable. Night Shift work will be charged at time & a half. Weekend Night Shift Work will be charged at double time.',
  jobs: {}, // { HOU3: { letterName, city, address, attention, projectNumber } }
};

const num = (v, max = 1e7) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : 0;
};
const txt = (v, max) => String(v == null ? '' : v).replace(/\r\n/g, '\n').trim().slice(0, max);
const round2 = (n) => Math.round(n * 100) / 100;
const lines = (v, maxItems = 20, max = 600) => (Array.isArray(v) ? v : String(v || '').split('\n'))
  .map((x) => txt(x, max).replace(/^[•\-*]\s*/, '')).filter(Boolean).slice(0, maxItems);

// ---------- settings ----------

export function settings() {
  const r = db.prepare('SELECT data FROM co_settings WHERE id = 1').get();
  let saved = {};
  try { saved = r ? JSON.parse(r.data) : {}; } catch { saved = {}; }
  return cleanSettings({ ...DEFAULT_SETTINGS, ...saved }).settings;
}

// Exported for tests. Returns { settings }.
export function cleanSettings(b) {
  const s = b && typeof b === 'object' ? b : {};
  const d = DEFAULT_SETTINGS;
  const pick = (k, max) => round2(num(s[k] != null ? s[k] : d[k], max));
  const rates = {};
  for (const t of TRADES) rates[t] = round2(num(s.rates && s.rates[t] != null ? s.rates[t] : d.rates[t], 10000));
  const equipment = [];
  const seen = new Set();
  for (const e of Array.isArray(s.equipment) ? s.equipment.slice(0, 20) : []) {
    const name = txt(e && e.name, 60);
    if (!name) continue;
    let id = txt(e.id, 40).toLowerCase().replace(/[^a-z0-9-]/g, '') || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'eq';
    while (seen.has(id)) id += '-2';
    seen.add(id);
    equipment.push({ id, name, weekly: round2(num(e.weekly, 1e6)) });
  }
  const c = s.company && typeof s.company === 'object' ? s.company : {};
  const company = {};
  for (const k of Object.keys(d.company)) company[k] = txt(c[k] != null ? c[k] : d.company[k], 120);
  const jobs = {};
  for (const [code, j] of Object.entries(s.jobs && typeof s.jobs === 'object' ? s.jobs : {}).slice(0, 500)) {
    const k = txt(code, 12).toUpperCase();
    if (!k || !j || typeof j !== 'object') continue;
    const v = { letterName: txt(j.letterName, 120), city: txt(j.city, 80), address: txt(j.address, 200), attention: txt(j.attention, 120), projectNumber: txt(j.projectNumber, 60) };
    if (Object.values(v).some(Boolean)) jobs[k] = v;
  }
  const terms = lines(s.terms != null ? s.terms : d.terms, 10, 1500);
  return {
    settings: {
      rates,
      supervisorRate: pick('supervisorRate', 10000),
      travelPerPerson: pick('travelPerPerson', 1e6),
      perDiemWeekly: pick('perDiemWeekly', 1e6),
      equipment,
      tripRate: pick('tripRate', 1e6),
      adminFeePercent: pick('adminFeePercent', 100),
      salesTaxPercent: pick('salesTaxPercent', 100),
      company,
      terms,
      extraWork: txt(s.extraWork != null ? s.extraWork : d.extraWork, 1500),
      jobs,
    },
  };
}

export function saveSettings(s, by) {
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO co_settings (id, data, updated_by, updated_date) VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_by = excluded.updated_by, updated_date = excluded.updated_date`)
    .run(JSON.stringify(s), by, now);
}

// ---------- pricing ----------

function fmtN(n) {
  return Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
}
const plural = (n, one, many = one + 's') => `${fmtN(n)} ${n === 1 ? one : many}`;
export function money(n) {
  return '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
const isSupervisor = (role) => /^\s*supervisor\b/i.test(role || '');

// Cleans the form and prices it. Pure: exported for tests.
// jobs: Map of job tag -> { name, city }. Returns { order } or { error }.
export function priceOrder(b, s, jobs = new Map()) {
  const f = b && typeof b === 'object' ? b : {};
  const job = txt(f.job, 12).toUpperCase();
  if (!job) return { error: 'Pick the job this change order is for.' };
  if (jobs.size && !jobs.has(job)) return { error: "That job isn't on the jobs list." };
  const title = txt(f.title, 160);
  if (!title) return { error: 'Give the change order a short title.' };
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(f.date || '')) ? f.date : new Date().toISOString().slice(0, 10);

  const labor = [];
  for (const l of Array.isArray(f.labor) ? f.labor.slice(0, 30) : []) {
    const trade = TRADES.includes(l && l.trade) ? l.trade : null;
    const workers = Math.round(num(l && l.workers, 500));
    const hoursPerDay = num(l && l.hoursPerDay, 24);
    const days = num(l && l.days, 365);
    if (!trade || !workers || !hoursPerDay || !days) continue;
    const role = txt(l.role, 60);
    const manHours = round2(workers * hoursPerDay * days);
    const rate = isSupervisor(role) && s.supervisorRate ? s.supervisorRate : (s.rates[trade] || 0);
    labor.push({
      trade, role, workers, hoursPerDay, days, manHours, rate, amount: round2(manHours * rate),
      label: role ? `${trade} ${role.toLowerCase()}` : `${trade} labor`,
      detail: `${plural(workers, 'worker')} x ${fmtN(hoursPerDay)} hrs/day x ${plural(days, 'day')} = ${fmtN(manHours)} man hours at ${money(rate)}/hr.`,
    });
  }
  const crew = labor.reduce((a, l) => a + l.workers, 0);
  const maxDays = labor.reduce((a, l) => Math.max(a, l.days), 0);

  // Travel and per diem, per traveling person.
  const travel = !!f.travel;
  const travelers = travel ? Math.round(num(f.travelers != null && f.travelers !== '' ? f.travelers : crew, 500)) : 0;
  const perDiemWeeks = travel ? num(f.perDiemWeeks != null && f.perDiemWeeks !== '' ? f.perDiemWeeks : Math.ceil(maxDays / 7), 104) : 0;
  const travelAmount = round2(travelers * s.travelPerPerson);
  const perDiemAmount = round2(travelers * perDiemWeeks * s.perDiemWeekly);

  const byId = new Map(s.equipment.map((e) => [e.id, e]));
  const equipment = [];
  for (const e of Array.isArray(f.equipment) ? f.equipment.slice(0, 20) : []) {
    const kind = byId.get(String(e && e.id));
    const qty = Math.round(num(e && e.qty, 100));
    const weeks = num(e && e.weeks, 104);
    if (!kind || !qty || !weeks) continue;
    equipment.push({ id: kind.id, name: kind.name, qty, weeks, rate: kind.weekly, amount: round2(qty * weeks * kind.weekly),
      detail: `${qty} x ${plural(weeks, 'week')} at ${money(kind.weekly)}/week` });
  }
  const trips = Math.round(num(f.trips, 100));
  if (trips && s.tripRate) {
    equipment.push({ id: 'trips', name: 'Rental drop off / pick up', qty: trips, weeks: null, rate: s.tripRate, amount: round2(trips * s.tripRate),
      detail: `${plural(trips, 'trip')} at ${money(s.tripRate)}` });
  }

  const material = round2(num(f.material, 1e8));
  const materialNote = txt(f.materialNote, 300);

  // Outside costs: subcontractors, studies, services. Taxable ones get sales tax.
  const other = [];
  for (const o of Array.isArray(f.other) ? f.other.slice(0, 20) : []) {
    const desc = txt(o && o.desc, 300);
    const amount = round2(num(o && o.amount, 1e8));
    if (!desc || !amount) continue;
    other.push({ desc, amount, taxable: !!o.taxable });
  }
  const taxBase = round2(other.filter((o) => o.taxable).reduce((a, o) => a + o.amount, 0));
  const salesTax = round2(taxBase * s.salesTaxPercent / 100);

  if (!labor.length && !other.length && !material && !equipment.length) {
    return { error: 'Add the crew (workers, hours a day and days) or an outside cost.' };
  }

  const laborTotal = round2(labor.reduce((a, l) => a + l.amount, 0));
  const equipmentTotal = round2(equipment.reduce((a, e) => a + e.amount, 0));
  const otherTotal = round2(other.reduce((a, o) => a + o.amount, 0));
  const subtotal = round2(laborTotal + travelAmount + perDiemAmount + equipmentTotal + material + otherTotal + salesTax);
  const adminFee = f.adminFee ? round2(subtotal * s.adminFeePercent / 100) : 0;
  const total = round2(subtotal + adminFee);
  const manHours = round2(labor.reduce((a, l) => a + l.manHours, 0));

  const trades = [...new Set(labor.map((l) => l.trade))];
  const tradeCode = ['EI', 'MI', 'EI/MI', 'none'].includes(f.tradeCode) ? (f.tradeCode === 'none' ? '' : f.tradeCode) : trades.length === 1 ? (trades[0] === 'Electrical' ? 'EI' : 'MI') : trades.length ? 'EI/MI' : '';

  const jd = s.jobs[job] || {};
  const jobInfo = jobs.get(job) || {};
  const order = {
    job, jobName: jobInfo.name || job, date, title, tradeCode,
    letterName: txt(f.letterName, 120) || jd.letterName || jobInfo.name || job,
    city: txt(f.city, 80) || jd.city || jobInfo.city || '',
    address: txt(f.address, 200) || jd.address || '',
    attention: txt(f.attention, 120) || jd.attention || '',
    projectNumber: txt(f.projectNumber, 60) || jd.projectNumber || '',
    scope: txt(f.scope, 3000),
    poRequired: f.poRequired !== false,
    labor, crew, travel, travelers, perDiemWeeks,
    travelRate: s.travelPerPerson, perDiemRate: s.perDiemWeekly,
    equipment, material, materialNote, other,
    salesTaxPercent: s.salesTaxPercent, adminFeePercent: f.adminFee ? s.adminFeePercent : 0,
    totals: { labor: laborTotal, travel: travelAmount, perDiem: perDiemAmount, equipment: equipmentTotal, material, other: otherTotal, salesTax, subtotal, adminFee, total, manHours },
  };
  order.includes = lines(f.includes).length ? lines(f.includes) : defaultIncludes(order, s);
  order.excludes = lines(f.excludes).length ? lines(f.excludes) : defaultExcludes(order);
  order.terms = s.terms;
  order.letterTitle = letterTitle(order);
  order.company = s.company;
  return { order };
}

export function extraWorkText(s, trades = []) {
  const rate = trades.length === 1 ? s.rates[trades[0]] : Math.max(...TRADES.map((t) => s.rates[t] || 0));
  return s.extraWork.replace(/\{rate\}/g, money(rate)).replace(/\{supervisor\}/g, money(s.supervisorRate));
}

const cap = (x) => x.charAt(0).toUpperCase() + x.slice(1);

export function defaultIncludes(o, s) {
  const out = [];
  for (const l of o.labor) out.push(`${cap(l.label)}: ${l.detail.replace(/ at \$.*$/, '')}.`);
  if (o.travel && o.travelers) out.push(`Travel (remobilization / demobilization) for ${plural(o.travelers, 'person', 'people')}.`);
  if (o.travel && o.travelers && o.perDiemWeeks) out.push(`Per diem for ${plural(o.travelers, 'person', 'people')}, ${plural(o.perDiemWeeks, 'week')}.`);
  for (const e of o.equipment) out.push(`${e.name}: ${e.detail.replace(/ at \$.*$/, '')}.`);
  if (o.material) out.push(`Material${o.materialNote ? `: ${o.materialNote}` : ''}.`);
  for (const x of o.other) out.push(/[.!?]$/.test(x.desc) ? x.desc : `${x.desc}.`);
  if (o.other.some((x) => x.taxable) && o.salesTaxPercent) out.push('Sales tax on the taxable items above.');
  const xw = extraWorkText(s, [...new Set(o.labor.map((l) => l.trade))]);
  if (xw) out.push(xw);
  return out;
}

export function defaultExcludes(o) {
  const out = [];
  if (!o.travel) out.push('Per diem.', 'Travel, remobilization or demobilization.');
  if (!o.labor.length) out.push('Electrician standby, manpower, or mobilization.');
  if (!o.material) out.push('Buying of any materials.');
  if (!o.equipment.length) out.push('Equipment rental (lifts, forklifts, cranes).');
  return out;
}

// ---------- log ----------

function rowOut(r, showMoney) {
  let d = {};
  try { d = JSON.parse(r.data); } catch { d = {}; }
  return {
    id: r.id, job: r.job_code, number: r.number, title: r.title, status: r.status,
    total: showMoney ? r.total : null, manHours: r.man_hours,
    date: d.date || r.created_date.slice(0, 10),
    by: r.created_by_name || r.created_by, byEmail: r.created_by, createdAt: r.created_date, updatedAt: r.updated_date,
  };
}

export function list(allowedJobs = [], showMoney = true) {
  const lim = allowedJobs.length ? new Set(allowedJobs.map(String)) : null;
  return db.prepare('SELECT * FROM change_orders ORDER BY created_date DESC, id DESC').all()
    .filter((r) => !lim || lim.has(r.job_code)).map((r) => rowOut(r, showMoney));
}

export function get(id) {
  const r = db.prepare('SELECT * FROM change_orders WHERE id = ?').get(Number(id));
  if (!r) return null;
  let order = {};
  try { order = JSON.parse(r.data); } catch { order = {}; }
  return { row: r, order: { ...order, number: r.number, status: r.status, by: r.created_by_name || r.created_by } };
}

export function create(order, who) {
  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    const seq = (db.prepare('SELECT MAX(seq) AS m FROM change_orders WHERE job_code = ?').get(order.job).m || 0) + 1;
    const number = `${order.job}-CO-${String(seq).padStart(3, '0')}`;
    const info = db.prepare(`INSERT INTO change_orders (job_code, seq, number, title, status, total, man_hours, data, created_by, created_by_name, created_date, updated_by, updated_date)
      VALUES (?, ?, ?, ?, 'Draft', ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(order.job, seq, number, order.title, order.totals.total, order.totals.manHours, JSON.stringify({ ...order, recordedBy: who.name || who.email }), who.email, who.name || who.email, now, who.email, now);
    return Number(info.lastInsertRowid);
  });
  return tx();
}

export function setStatus(id, status, by) {
  if (!STATUSES.includes(status)) return false;
  return db.prepare('UPDATE change_orders SET status = ?, updated_by = ?, updated_date = ? WHERE id = ?')
    .run(status, by, new Date().toISOString(), Number(id)).changes > 0;
}

export function remove(id) {
  return db.prepare('DELETE FROM change_orders WHERE id = ?').run(Number(id)).changes > 0;
}

// "FedEx Aldine - Houston, TX – EI Change Order – Coordination / Arc Flash Study"
export function letterTitle(o) {
  const head = [o.letterName, o.city].filter(Boolean).join(' - ');
  return [head, `${o.tradeCode ? o.tradeCode + ' ' : ''}Change Order`, o.title].filter(Boolean).join(' – ');
}

export function fileName(o) {
  const safe = `${o.number ? o.number + ' ' : ''}${letterTitle(o)}`.replace(/–/g, '-').replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  return `${safe}.pdf`;
}

// ---------- PDF: the quote letter ----------

function longDate(iso) {
  const [y, m, d] = String(iso).split('-').map(Number);
  if (!y) return '';
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

// Draws the change order letter. Returns a Buffer.
export function renderPdf(o) {
  return new Promise((resolve, reject) => {
    const company = o.company || DEFAULT_SETTINGS.company;
    const doc = new PDFDocument({ size: 'LETTER', margins: { top: 165, bottom: 60, left: 50, right: 50 }, bufferPages: true,
      info: { Title: letterTitle(o), Author: company.name, Subject: `Change order ${o.number || ''}`.trim() } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try { draw(doc, o, company); } catch (e) { reject(e); return; }
    doc.end();
  });
}

const SERIF = 'Times-Roman';
const BOLD = 'Times-Bold';

// Company name and address top left, logo centered, on every page.
function letterhead(doc, company) {
  const keepY = doc.y;
  doc.font(BOLD).fontSize(14).fillColor('#000').text(company.name, 36, 30, { lineBreak: false });
  doc.font(SERIF).fontSize(9.5);
  [company.address1, company.address2].filter(Boolean).forEach((l, i) => doc.text(l, 36, 48 + i * 11, { lineBreak: false }));
  if (fs.existsSync(LOGO)) doc.image(LOGO, (doc.page.width - 180) / 2, 78, { width: 180 });
  doc.x = doc.page.margins.left;
  doc.y = Math.max(keepY, doc.page.margins.top);
}

function draw(doc, o, company) {
  const L = 50, W = doc.page.width - 100;
  letterhead(doc, company);
  doc.on('pageAdded', () => { doc.y = doc.page.margins.top; letterhead(doc, company); doc.y = doc.page.margins.top; });

  const para = (t, opts = {}) => {
    const x = opts.x ?? L;
    doc.font(opts.bold ? BOLD : SERIF).fontSize(11).fillColor('#000').text(t, x, doc.y, { width: W - (x - L), align: opts.align || 'left', lineGap: 1.5 });
  };
  const gap = (h = 8) => { doc.y += h; };

  para(letterTitle(o), { bold: true, align: 'center' });
  gap(14);
  para(longDate(o.date), { bold: true });
  if (o.attention) para(`Attention: ${o.attention}`);
  const re = [o.letterName, o.address].filter(Boolean).join(' – ');
  if (re) para(`Re: ${re}`);
  if (o.projectNumber || o.number) para([o.projectNumber && `Project number: ${o.projectNumber}`, o.number && `Change order: ${o.number}`].filter(Boolean).join('     '));
  gap(10);

  const scope = o.scope || `the following change order work: ${o.title}`;
  const s1 = scope.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase());
  para(`We hereby submit this quote for ${s1}${/[.!?]$/.test(s1) ? '' : '.'}`, { x: L + 30 });
  gap(6);
  if (o.poRequired) { bullet(doc, '»', 'PO required before starting work.', L + 42); gap(4); }
  gap(4);
  para(`Quoted Adder Price – ${money(o.totals.total)}`, { bold: true, align: 'center' });
  gap(10);

  // A, B, C... terms; then price details, includes, excludes
  const letters = 'ABCDEFGHIJKLMN';
  let k = 0;
  for (const t of o.terms || DEFAULT_TERMS) lettered(doc, letters[k++], t, L);

  lettered(doc, letters[k++], 'Price based on the following details.', L);
  const t = o.totals;
  if (o.labor.length) {
    bullet(doc, '»', 'Labor', L + 42);
    for (const l of o.labor) bullet(doc, 'o', `${cap(l.label)}: ${l.detail} - ${money(l.amount)}`, L + 60);
  }
  if (o.travel && t.travel) bullet(doc, '»', `Travel (remob/demob): ${plural(o.travelers, 'person', 'people')} x ${money(o.travelRate)} - ${money(t.travel)}`, L + 42);
  if (o.travel && t.perDiem) bullet(doc, '»', `Per diem: ${plural(o.travelers, 'person', 'people')} x ${plural(o.perDiemWeeks, 'week')} x ${money(o.perDiemRate)}/week - ${money(t.perDiem)}`, L + 42);
  if (o.equipment.length) {
    bullet(doc, '»', 'Equipment', L + 42);
    for (const e of o.equipment) bullet(doc, 'o', `${e.name}: ${e.detail} - ${money(e.amount)}`, L + 60);
  }
  if (o.material) bullet(doc, '»', `Material${o.materialNote ? ` (${o.materialNote})` : ''} - ${money(o.material)}`, L + 42);
  for (const x of o.other) bullet(doc, '»', `${x.desc} - ${money(x.amount)}`, L + 42);
  if (t.salesTax) bullet(doc, 'o', `Sales tax (${fmtN(o.salesTaxPercent)}%) - ${money(t.salesTax)}`, L + 60);
  bullet(doc, '»', `Subtotal - ${money(t.subtotal)}`, L + 42);
  if (t.adminFee) bullet(doc, '»', `${fmtN(o.adminFeePercent)}% Admin Fee - ${money(t.adminFee)}`, L + 42);
  gap(6);

  lettered(doc, letters[k++], 'Price includes:', L);
  for (const x of o.includes || []) bullet(doc, '•', x, L + 42);
  gap(6);
  if ((o.excludes || []).length) {
    lettered(doc, letters[k++], 'Price does not include:', L);
    for (const x of o.excludes) bullet(doc, '•', x, L + 42);
  }
  gap(14);

  keep(doc, 110);
  const c = company;
  if (c.contactName) para(`We appreciate the opportunity to quote this project. If you have any questions concerning this proposal, please call: ${c.contactName}${c.contactPhone ? ' - ' + c.contactPhone : ''}`);
  gap(14);
  para('Sincerely,');
  gap(4);
  if (c.contactName) para(c.contactName);
  gap(2);
  if (c.contactTitle) para(c.contactTitle);

  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    doc.page.margins.bottom = 0;
    doc.font(SERIF).fontSize(8.5).fillColor('#666')
      .text(`${o.number || 'Preview'}  ·  Page ${i - range.start + 1} of ${range.count}`, L, doc.page.height - 36, { width: W, align: 'center', lineBreak: false });
  }
}

function keep(doc, h) {
  if (doc.y + h > doc.page.height - doc.page.margins.bottom) doc.addPage();
}

function lettered(doc, letter, text, L) {
  const W = doc.page.width - 100;
  doc.font(SERIF).fontSize(11);
  keep(doc, Math.min(doc.heightOfString(text, { width: W - 34 }) + 4, 60));
  doc.font(SERIF).fontSize(11);
  const y = doc.y;
  doc.fillColor('#000').text(`${letter}.`, L + 14, y, { lineBreak: false });
  doc.text(text, L + 34, y, { width: W - 34, lineGap: 1.5 });
  doc.y += 3;
}

function bullet(doc, mark, text, x) {
  const W = doc.page.width - 50 - x;
  doc.font(SERIF).fontSize(11);
  keep(doc, Math.min(doc.heightOfString(text, { width: W - 16 }) + 2, 40));
  doc.font(SERIF).fontSize(11);
  const y = doc.y;
  doc.fillColor('#000').text(mark, x, y, { lineBreak: false });
  doc.text(text, x + 16, y, { width: W - 16, lineGap: 1.5 });
  doc.y += 1;
}
