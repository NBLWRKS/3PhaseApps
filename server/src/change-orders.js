// Change orders for the Team Dashboard.
//
// Someone fills in the "New change order" form in the desktop app: the job,
// what happened, the crew needed (workers x hours a day x days, per trade),
// equipment, material and whether the crew travels. The server prices it
// from the rates below, gives it the next number for that job, keeps it in
// the change order log and draws the PDF in the same layout as the
// "Installation Change Order" sheet (CO Sheet.xlsx).
//
// Default rates come from the 3Phase cost sheets (Amazon IAH3 S-24-05454):
//   - labor: $65 per man hour mechanical, $75 electrical
//   - travel and per diem: x 50/40 (+25%) on the whole estimate
//   - equipment weekly rates: scissor lift $850, forklift $900, crane $1,500
//   - rental drop off / pick up: $600 a trip
// The Owner and Admins can change them in the app (Change orders > Rates).

import PDFDocument from 'pdfkit';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import db from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOGO = path.join(__dirname, '..', 'assets', 'logo-dark.png');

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

export const DEFAULT_SETTINGS = {
  rates: { Mechanical: 65, Electrical: 75 },
  travelPercent: 25,
  equipment: [
    { id: 'scissor', name: 'Scissor lift', weekly: 850 },
    { id: 'forklift', name: 'Forklift', weekly: 900 },
    { id: 'crane', name: 'Crane', weekly: 1500 },
  ],
  tripRate: 600,
  oaTaskCode: '16.01.02',
  jobs: {}, // { HOU3: { projectNumber, customer, site } }
};

const num = (v, max = 1e7) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : 0;
};
const txt = (v, max) => String(v == null ? '' : v).replace(/\r\n/g, '\n').trim().slice(0, max);
const round2 = (n) => Math.round(n * 100) / 100;

// ---------- settings ----------

export function settings() {
  const r = db.prepare('SELECT data FROM co_settings WHERE id = 1').get();
  let saved = {};
  try { saved = r ? JSON.parse(r.data) : {}; } catch { saved = {}; }
  return cleanSettings({ ...DEFAULT_SETTINGS, ...saved }).settings;
}

// Exported for tests. Returns { settings } or { error }.
export function cleanSettings(b) {
  const s = b && typeof b === 'object' ? b : {};
  const rates = {};
  for (const t of TRADES) rates[t] = round2(num(s.rates && s.rates[t] != null ? s.rates[t] : DEFAULT_SETTINGS.rates[t], 10000));
  const equipment = [];
  const seen = new Set();
  for (const e of Array.isArray(s.equipment) ? s.equipment.slice(0, 20) : []) {
    const name = txt(e && e.name, 60);
    if (!name) continue;
    let id = txt(e.id, 40).toLowerCase().replace(/[^a-z0-9-]/g, '') || name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40);
    while (seen.has(id)) id += '-2';
    seen.add(id);
    equipment.push({ id, name, weekly: round2(num(e.weekly, 1e6)) });
  }
  const jobs = {};
  for (const [code, j] of Object.entries(s.jobs && typeof s.jobs === 'object' ? s.jobs : {}).slice(0, 500)) {
    const c = txt(code, 12).toUpperCase();
    if (!c || !j || typeof j !== 'object') continue;
    const v = { projectNumber: txt(j.projectNumber, 60), customer: txt(j.customer, 120), site: txt(j.site, 160) };
    if (v.projectNumber || v.customer || v.site) jobs[c] = v;
  }
  return {
    settings: {
      rates,
      travelPercent: round2(num(s.travelPercent != null ? s.travelPercent : DEFAULT_SETTINGS.travelPercent, 500)),
      equipment,
      tripRate: round2(num(s.tripRate != null ? s.tripRate : DEFAULT_SETTINGS.tripRate, 1e6)),
      oaTaskCode: txt(s.oaTaskCode != null ? s.oaTaskCode : DEFAULT_SETTINGS.oaTaskCode, 30),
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

const plural = (n, one, many = one + 's') => `${fmtN(n)} ${n === 1 ? one : many}`;
function fmtN(n) {
  return Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
}

// Cleans the form and prices it. Pure: exported for tests.
// Returns { order } or { error }.
export function priceOrder(b, s, jobNames = new Map()) {
  const f = b && typeof b === 'object' ? b : {};
  const job = txt(f.job, 12).toUpperCase();
  if (!job) return { error: 'Pick the job this change order is for.' };
  if (jobNames.size && !jobNames.has(job)) return { error: "That job isn't on the jobs list." };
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
    const manHours = round2(workers * hoursPerDay * days);
    const rate = s.rates[trade] || 0;
    const role = txt(l.role, 60);
    labor.push({
      trade, role, workers, hoursPerDay, days, manHours, rate, amount: round2(manHours * rate),
      label: `${trade}${role ? ' ' + role.toLowerCase() : ''}`,
      detail: `${plural(workers, 'worker')} x ${fmtN(hoursPerDay)} h/day x ${plural(days, 'day')} = ${fmtN(manHours)} man hours`,
    });
  }
  if (!labor.length) return { error: 'Add the crew: at least one line with workers, hours a day and days.' };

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
  const travel = !!f.travel;

  const laborTotal = round2(labor.reduce((a, l) => a + l.amount, 0));
  const equipmentTotal = round2(equipment.reduce((a, e) => a + e.amount, 0));
  const base = round2(laborTotal + equipmentTotal + material);
  const travelAmount = travel ? round2(base * s.travelPercent / 100) : 0;
  const total = round2(base + travelAmount);
  const manHours = round2(labor.reduce((a, l) => a + l.manHours, 0));

  const jd = s.jobs[job] || {};
  const costing = txt(f.costing, 3000) || labor.map((l) => `${l.label}: ${l.detail}`).join('\n');
  return {
    order: {
      job, jobName: jobNames.get(job) || job, date, title,
      projectNumber: txt(f.projectNumber, 60) || jd.projectNumber || '',
      customer: txt(f.customer, 120) || jd.customer || '',
      site: txt(f.site, 160) || jd.site || '',
      oaCategory: txt(f.oaCategory, 120),
      summary: txt(f.summary, 4000),
      rootCause: txt(f.rootCause, 2000),
      costing,
      labor, equipment, material, materialNote, travel, travelPercent: travel ? s.travelPercent : 0,
      totals: { labor: laborTotal, equipment: equipmentTotal, material, base, travel: travelAmount, total, manHours },
      oaTaskCode: s.oaTaskCode,
    },
  };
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

export function fileName(o) {
  const safe = `${o.number} ${o.title}`.replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90);
  return `${safe}.pdf`;
}

// ---------- PDF ----------

function money(n) {
  return '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function longDate(iso) {
  const [y, m, d] = String(iso).split('-').map(Number);
  if (!y) return '';
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

const GOLD = '#B8913A';
const INK = '#16161a';
const MUTED = '#6b6b73';
const LINE = '#d9d6cf';

// Draws the change order. Returns a Buffer.
export function renderPdf(o) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'LETTER', margins: { top: 50, bottom: 60, left: 50, right: 50 }, bufferPages: true,
      info: { Title: `${o.number || 'Change order'} ${o.title || ''}`.trim(), Author: '3 Phase Conveyor', Subject: 'Installation change order' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    try { draw(doc, o); } catch (e) { reject(e); return; }
    doc.end();
  });
}

function draw(doc, o) {
  const L = 50, W = doc.page.width - 100, R = L + W;

  // Header band
  doc.rect(0, 0, doc.page.width, 92).fill('#000');
  if (fs.existsSync(LOGO)) doc.image(LOGO, L, 30, { height: 32 });
  else doc.fillColor(GOLD).font('Helvetica-Bold').fontSize(18).text('3 Phase Conveyor', L, 36);
  doc.fillColor(GOLD).font('Helvetica-Bold').fontSize(17).text('Installation Change Order', L, 28, { width: W, align: 'right' });
  doc.fillColor('#fff').font('Helvetica').fontSize(11).text(o.number || 'Preview, not numbered yet', L, 52, { width: W, align: 'right' });
  doc.rect(0, 92, doc.page.width, 3).fill(GOLD);

  // Title
  let y = 118;
  doc.fillColor(INK).font('Helvetica-Bold').fontSize(16).text(o.title || '', L, y, { width: W });
  y = doc.y + 12;

  // Details grid (two columns, like the CO sheet's header block)
  const facts = [
    ['Date', longDate(o.date)], ['Change order', o.number || '-'],
    ['Project number', o.projectNumber || '-'], ['Customer name', o.customer || '-'],
    ['Customer site', o.site || '-'], ['Job', o.jobName && o.jobName !== o.job ? `${o.job} - ${o.jobName}` : o.job],
    ['Recorded by', o.recordedBy || o.by || '-'], ['OA category', o.oaCategory || '-'],
  ];
  const colW = (W - 20) / 2;
  for (let i = 0; i < facts.length; i += 2) {
    let h = 0;
    for (let k = 0; k < 2 && i + k < facts.length; k++) {
      const [label, value] = facts[i + k];
      const x = L + k * (colW + 20);
      doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text(label.toUpperCase(), x, y, { width: colW, characterSpacing: 0.6 });
      doc.font('Helvetica').fontSize(11).fillColor(INK).text(String(value), x, y + 12, { width: colW });
      h = Math.max(h, doc.y - y);
    }
    y += h + 10;
  }
  doc.moveTo(L, y).lineTo(R, y).lineWidth(0.7).strokeColor(LINE).stroke();
  y += 14;

  // Narrative sections
  const section = (head, body) => {
    if (!body) return;
    if (y > doc.page.height - 140) { doc.addPage(); y = 50; }
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(GOLD).text(head, L, y, { width: W });
    doc.font('Helvetica').fontSize(10.5).fillColor(INK).text(body, L, doc.y + 4, { width: W, lineGap: 2 });
    y = doc.y + 14;
  };
  section('Change order summary (how did it happen and what is the solution)', o.summary);
  section('Category: what is the root cause that allowed the issue to happen', o.rootCause);
  section('Explanation of costing', o.costing);

  // Cost estimate table
  const rows = [];
  for (const l of o.labor || []) rows.push({ item: l.label, detail: l.detail, rate: `${money(l.rate)}/h`, amount: l.amount });
  for (const e of o.equipment || []) rows.push({ item: e.name, detail: e.detail, rate: e.weeks == null ? money(e.rate) : `${money(e.rate)}/wk`, amount: e.amount });
  if (o.material) rows.push({ item: 'Material (in total)', detail: o.materialNote || '', rate: '', amount: o.material });
  if (o.travel) rows.push({ item: 'Travel / per diem', detail: `${fmtN(o.travelPercent)}% of ${money(o.totals.base)}`, rate: '', amount: o.totals.travel });

  const cols = [{ w: 150, k: 'item' }, { w: W - 150 - 80 - 90, k: 'detail' }, { w: 80, k: 'rate', a: 'right' }, { w: 90, k: 'amount', a: 'right' }];
  if (y + 110 > doc.page.height - 60) { doc.addPage(); y = 50; }
  doc.font('Helvetica-Bold').fontSize(13).fillColor(INK).text('Cost estimate', L, y);
  y = doc.y + 8;
  const header = () => {
    doc.rect(L, y, W, 22).fill('#111');
    let x = L;
    ['Item', 'Quantity', 'Rate', 'Amount'].forEach((h, i) => {
      doc.font('Helvetica-Bold').fontSize(9).fillColor(GOLD).text(h, x + 8, y + 7, { width: cols[i].w - 16, align: cols[i].a || 'left' });
      x += cols[i].w;
    });
    y += 22;
  };
  header();
  rows.forEach((r, idx) => {
    const hDetail = doc.font('Helvetica').fontSize(9.5).heightOfString(r.detail || ' ', { width: cols[1].w - 16 });
    const hItem = doc.font('Helvetica-Bold').fontSize(9.5).heightOfString(r.item, { width: cols[0].w - 16 });
    const h = Math.max(hDetail, hItem) + 12;
    if (y + h > doc.page.height - 60) { doc.addPage(); y = 50; header(); }
    if (idx % 2) doc.rect(L, y, W, h).fill('#f6f4ef');
    let x = L;
    doc.font('Helvetica-Bold').fontSize(9.5).fillColor(INK).text(r.item, x + 8, y + 6, { width: cols[0].w - 16 }); x += cols[0].w;
    doc.font('Helvetica').fontSize(9.5).fillColor(INK).text(r.detail || '', x + 8, y + 6, { width: cols[1].w - 16 }); x += cols[1].w;
    doc.text(r.rate, x + 8, y + 6, { width: cols[2].w - 16, align: 'right' }); x += cols[2].w;
    doc.text(money(r.amount), x + 8, y + 6, { width: cols[3].w - 16, align: 'right' });
    y += h;
  });
  doc.moveTo(L, y).lineTo(R, y).lineWidth(0.7).strokeColor(LINE).stroke();
  y += 10;

  // Totals
  const t = o.totals || {};
  if (y > doc.page.height - 170) { doc.addPage(); y = 50; }
  const tl = (label, value, bold) => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(bold ? 12 : 10).fillColor(bold ? INK : MUTED)
      .text(label, R - 300, y, { width: 200, align: 'right' });
    doc.fillColor(INK).text(value, R - 100, y, { width: 92, align: 'right' });
    y += bold ? 20 : 15;
  };
  tl('Labor', money(t.labor));
  if (t.equipment) tl('Equipment', money(t.equipment));
  if (t.material) tl('Material', money(t.material));
  if (t.travel) tl(`Travel / per diem (${fmtN(o.travelPercent)}%)`, money(t.travel));
  y += 4;
  doc.rect(R - 310, y - 4, 310, 26).fill('#000');
  doc.font('Helvetica-Bold').fontSize(12).fillColor(GOLD).text('Change order total', R - 300, y + 3, { width: 200, align: 'right' });
  doc.fillColor('#fff').text(money(t.total), R - 100, y + 3, { width: 92, align: 'right' });
  y += 34;
  doc.font('Helvetica').fontSize(10).fillColor(MUTED).text('Total man hours', R - 300, y, { width: 200, align: 'right' });
  doc.fillColor(INK).text(fmtN(t.manHours), R - 100, y, { width: 92, align: 'right' });
  y += 22;
  if (o.oaTaskCode) {
    doc.font('Helvetica').fontSize(9.5).fillColor(MUTED)
      .text(`Amount to enter in task code ${o.oaTaskCode} in the OA form online: ${money(t.total)}`, L, y, { width: W, align: 'right' });
    y = doc.y + 18;
  }

  // Sign-off
  if (y > doc.page.height - 120) { doc.addPage(); y = 60; }
  y += 18;
  const sw = (W - 40) / 2;
  [['Submitted by', o.recordedBy || o.by || ''], ['Approved by', '']].forEach(([label, name], i) => {
    const x = L + i * (sw + 40);
    doc.moveTo(x, y + 22).lineTo(x + sw, y + 22).lineWidth(0.7).strokeColor('#999').stroke();
    if (name) doc.font('Helvetica').fontSize(10).fillColor(INK).text(name, x, y + 6, { width: sw });
    doc.font('Helvetica').fontSize(8.5).fillColor(MUTED).text(`${label.toUpperCase()}          DATE`, x, y + 27, { width: sw, characterSpacing: 0.5 });
  });

  // Footer on every page
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const fy = doc.page.height - 40;
    doc.page.margins.bottom = 0;
    doc.font('Helvetica').fontSize(8).fillColor(MUTED)
      .text(`3 Phase Conveyor  ·  ${o.number || 'Preview'}  ·  Page ${i - range.start + 1} of ${range.count}`, L, fy, { width: W, align: 'center', lineBreak: false });
  }
}
