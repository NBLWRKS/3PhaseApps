// Customer Portal: read-only project dashboards for customers outside the
// company (e.g. a project review for Intelligrated), kept up to date by
// internal users.
//
// Who can do what:
//   - Customer logins (users.role = 'customer') see ONLY the portal in their
//     users.portal_id, read-only. authRequired keeps them out of every other API.
//   - Internal users need the 'portal' app permission: read to view any portal,
//     edit to create portals and update their content.
//   - Admins also create, reset and remove the customer logins for a portal,
//     and delete portals.
import express from 'express';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import multer from 'multer';
import db from './db.js';
import { authRequired, hashPassword } from './auth.js';
import { hasAppLevel } from './apps.js';
import { uploadDir } from './routes.uploads.js';

const router = express.Router();
const id = () => crypto.randomBytes(12).toString('hex');
const now = () => new Date().toISOString();

router.use(authRequired);

const isCustomer = (u) => u?.role === 'customer';
const isAdmin = (u) => u?.role === 'admin';
const internalLevel = (u, level) => !isCustomer(u) && (isAdmin(u) || hasAppLevel(u?.app_permissions, 'portal', level));
const canView = (u, p) => !!p && (isCustomer(u) ? u.portal_id === p.id : internalLevel(u, 'read'));

function rowToPortal(row) {
  if (!row) return null;
  let sections = [];
  try { sections = JSON.parse(row.sections || '[]'); } catch { sections = []; }
  return { ...row, sections };
}
const getPortal = (pid) => rowToPortal(db.prepare('SELECT * FROM portals WHERE id = ?').get(pid));

// Validate uploaded portal content: a list of tables built from a workbook.
// Shape: [{ title, subtitle, columns: [{ label, kind }], rows: [{ cells: [..], total, edited? }] }]
// edited marks a line changed or added in the portal (not from the workbook),
// so the next workbook upload can warn that it will be replaced.
const KINDS = new Set(['text', 'number', 'currency', 'percent', 'date']);
function cleanSections(input) {
  if (!Array.isArray(input) || input.length > 20) return null;
  const out = [];
  for (const s of input) {
    if (!s || typeof s !== 'object' || !Array.isArray(s.columns) || !Array.isArray(s.rows)) return null;
    if (s.columns.length < 1 || s.columns.length > 40 || s.rows.length > 2000) return null;
    const columns = s.columns.map((c) => ({
      label: String(c?.label ?? '').slice(0, 200),
      kind: KINDS.has(c?.kind) ? c.kind : 'text',
    }));
    const rows = [];
    for (const r of s.rows) {
      if (!r || !Array.isArray(r.cells) || r.cells.length > columns.length) return null;
      const cells = r.cells.map((v) => (v == null ? null
        : typeof v === 'number' ? (Number.isFinite(v) ? v : null)
        : String(v).slice(0, 2000)));
      rows.push(r.edited ? { cells, total: !!r.total, edited: true } : { cells, total: !!r.total });
    }
    out.push({ title: String(s.title ?? '').slice(0, 200), subtitle: String(s.subtitle ?? '').slice(0, 300), columns, rows });
  }
  return out;
}

// ===== Portals =====

// GET /api/portal -> portals this person can see (a customer: just theirs)
router.get('/', (req, res) => {
  if (isCustomer(req.user)) {
    const p = req.user.portal_id ? getPortal(req.user.portal_id) : null;
    return res.json(p ? [{ id: p.id, name: p.name, customer: p.customer, updated_date: p.updated_date }] : []);
  }
  if (!internalLevel(req.user, 'read')) return res.status(403).json({ error: 'You do not have access to the Customer Portal' });
  const rows = db.prepare('SELECT id, name, customer, source_file, updated_by, updated_date FROM portals ORDER BY name COLLATE NOCASE').all();
  const counts = Object.fromEntries(db.prepare("SELECT portal_id, COUNT(*) AS n FROM users WHERE role = 'customer' GROUP BY portal_id").all().map((r) => [r.portal_id, r.n]));
  res.json(rows.map((r) => ({ ...r, customer_logins: counts[r.id] || 0 })));
});

// GET /api/portal/:id
router.get('/:id', (req, res) => {
  const p = getPortal(req.params.id);
  if (!canView(req.user, p)) return res.status(404).json({ error: 'Portal not found' });
  const canEdit = internalLevel(req.user, 'edit');
  // Customers don't need to know who on our side updated it.
  if (isCustomer(req.user)) { delete p.updated_by; delete p.created_by; }
  res.json({ ...p, can_edit: canEdit, can_manage_logins: isAdmin(req.user) });
});

// POST /api/portal { name, customer }  (edit access)
router.post('/', (req, res) => {
  if (!internalLevel(req.user, 'edit')) return res.status(403).json({ error: 'You have read-only access to the Customer Portal' });
  const name = String(req.body?.name || '').trim().slice(0, 200);
  if (!name) return res.status(400).json({ error: 'Name required' });
  const row = {
    id: id(), name, customer: String(req.body?.customer || '').trim().slice(0, 200) || null,
    sections: '[]', source_file: null,
    created_by: req.user.email, created_date: now(), updated_by: req.user.email, updated_date: now(),
  };
  db.prepare(`INSERT INTO portals (id,name,customer,sections,source_file,created_by,created_date,updated_by,updated_date)
    VALUES (@id,@name,@customer,@sections,@source_file,@created_by,@created_date,@updated_by,@updated_date)`).run(row);
  res.json(getPortal(row.id));
});

// PUT /api/portal/:id { name?, customer?, sections?, source_file?, base_updated_date? }  (edit access)
// base_updated_date: the updated_date the editor's copy was loaded at. When
// sent, the save is refused (409) if the portal changed since, so a line edit
// can't silently undo someone else's edit or a newer workbook.
router.put('/:id', (req, res) => {
  const p = getPortal(req.params.id);
  if (!p || isCustomer(req.user) || !internalLevel(req.user, 'read')) return res.status(404).json({ error: 'Portal not found' });
  if (!internalLevel(req.user, 'edit')) return res.status(403).json({ error: 'You have read-only access to the Customer Portal' });
  const b = req.body || {};
  if (b.base_updated_date && b.base_updated_date !== p.updated_date) {
    return res.status(409).json({ error: 'Someone else updated this portal since you opened it. It has been reloaded; make your change again.' });
  }
  let sections = p.sections;
  if (b.sections !== undefined) {
    sections = cleanSections(b.sections);
    if (!sections) return res.status(400).json({ error: 'The portal content is not in the expected format' });
  }
  const name = b.name != null ? String(b.name).trim().slice(0, 200) || p.name : p.name;
  const customer = b.customer !== undefined ? (String(b.customer || '').trim().slice(0, 200) || null) : p.customer;
  const source_file = b.source_file !== undefined ? (String(b.source_file || '').slice(0, 300) || null) : p.source_file;
  db.prepare('UPDATE portals SET name=?, customer=?, sections=?, source_file=?, updated_by=?, updated_date=? WHERE id=?')
    .run(name, customer, JSON.stringify(sections), source_file, req.user.email, now(), p.id);
  res.json(getPortal(p.id));
});

// DELETE /api/portal/:id  (admins) — also removes the portal's customer logins.
router.delete('/:id', (req, res) => {
  if (!isAdmin(req.user)) return res.status(403).json({ error: 'Only admins can delete a portal' });
  const p = getPortal(req.params.id);
  if (!p) return res.status(404).json({ error: 'Portal not found' });
  db.transaction(() => {
    for (const u of db.prepare("SELECT id, email FROM users WHERE role = 'customer' AND portal_id = ?").all(p.id)) removeLogin(u, req.user.email);
    db.prepare('DELETE FROM portal_co_pdfs WHERE portal_id = ?').run(p.id);
    db.prepare('DELETE FROM portal_line_approvals WHERE portal_id = ?').run(p.id);
    db.prepare('DELETE FROM portals WHERE id = ?').run(p.id);
  })();
  try { fs.rmSync(pdfDir(p.id), { recursive: true, force: true }); } catch { /* ignore */ }
  res.json({ ok: true });
});

// ===== Line PDFs (change orders and invoices) =====
// One PDF per change order or invoice line; the client sends a row_key naming
// the line, e.g. "Approved COs|EI|CO4" or "Invoices||10482". The table and
// routes keep their original "co" names. Stored under uploads/portal/<portal id>/,
// which /uploads never serves; only this portal's customers and our internal
// users can open them, through here.
const pdfDir = (pid) => path.join(uploadDir, 'portal', String(pid).replace(/[^a-zA-Z0-9]/g, ''));
const pdfUpload = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => { const d = pdfDir(req.params.id); fs.mkdirSync(d, { recursive: true }); cb(null, d); },
    filename: (_req, _file, cb) => cb(null, `${id()}.pdf`),
  }),
  limits: { fileSize: 50 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => cb(null, /\.pdf$/i.test(file.originalname || '')),
});
const pdfRow = (d) => ({ id: d.id, row_key: d.row_key, name: d.name, size: d.size, uploaded_date: d.uploaded_date });
function editorFor(req, res) {
  const p = getPortal(req.params.id);
  if (!p || isCustomer(req.user) || !internalLevel(req.user, 'read')) { res.status(404).json({ error: 'Portal not found' }); return null; }
  if (!internalLevel(req.user, 'edit')) { res.status(403).json({ error: 'You have read-only access to the Customer Portal' }); return null; }
  return p;
}
const removePdfFile = (pid, stored) => { try { fs.unlinkSync(path.join(pdfDir(pid), path.basename(stored))); } catch { /* already gone */ } };

// GET /api/portal/:id/co-pdfs -> which change order lines have a PDF
router.get('/:id/co-pdfs', (req, res) => {
  const p = getPortal(req.params.id);
  if (!canView(req.user, p)) return res.status(404).json({ error: 'Portal not found' });
  res.json(db.prepare('SELECT * FROM portal_co_pdfs WHERE portal_id = ?').all(p.id).map(pdfRow));
});

// GET /api/portal/:id/co-pdfs/:pdfId/file  (?download=1 to save instead of view)
router.get('/:id/co-pdfs/:pdfId/file', (req, res) => {
  const p = getPortal(req.params.id);
  if (!canView(req.user, p)) return res.status(404).json({ error: 'Portal not found' });
  const d = db.prepare('SELECT * FROM portal_co_pdfs WHERE id = ? AND portal_id = ?').get(req.params.pdfId, p.id);
  if (!d) return res.status(404).json({ error: 'PDF not found' });
  const full = path.join(pdfDir(p.id), path.basename(d.stored_file));
  if (!fs.existsSync(full)) return res.status(404).json({ error: 'PDF missing' });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${d.name.replace(/[^\w.\- ()]/g, '_')}"`);
  fs.createReadStream(full).pipe(res);
});

// POST /api/portal/:id/co-pdfs  multipart: file (.pdf), row_key  (edit access; replaces that line's PDF)
router.post('/:id/co-pdfs', (req, res, next) => { if (editorFor(req, res)) next(); },
  (req, res, next) => pdfUpload.single('file')(req, res, (err) => (err
    ? res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'That PDF is over 50 MB.' : 'Upload failed' })
    : next())),
  (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Choose a PDF file (50 MB max).' });
    const rowKey = String(req.body?.row_key || '').trim().slice(0, 300);
    if (!rowKey) { removePdfFile(req.params.id, req.file.filename); return res.status(400).json({ error: 'Missing line' }); }
    const old = db.prepare('SELECT * FROM portal_co_pdfs WHERE portal_id = ? AND row_key = ?').get(req.params.id, rowKey);
    const row = {
      id: id(), portal_id: req.params.id, row_key: rowKey,
      name: String(req.file.originalname || 'Document.pdf').slice(0, 200),
      stored_file: req.file.filename, size: req.file.size, uploaded_by: req.user.email, uploaded_date: now(),
    };
    db.transaction(() => {
      if (old) db.prepare('DELETE FROM portal_co_pdfs WHERE id = ?').run(old.id);
      db.prepare(`INSERT INTO portal_co_pdfs (id, portal_id, row_key, name, stored_file, size, uploaded_by, uploaded_date)
        VALUES (@id, @portal_id, @row_key, @name, @stored_file, @size, @uploaded_by, @uploaded_date)`).run(row);
    })();
    if (old) removePdfFile(req.params.id, old.stored_file);
    res.json(pdfRow(row));
  });

// ===== Line approvals (Pending COs and invoices) =====
// Anyone who can see the portal, customers included, can approve a line; it
// shows green with who approved it and when. The approver or an internal
// editor can undo it. Keyed by the same row_key as the PDFs.
// Must match pdfSectionKind / approvable in client/src/pages/Portal.jsx.
const kindFromText = (t) => (/invoic/i.test(t) ? 'invoice' : /\bCOs?\b|change order/i.test(t) ? 'co' : null);
function approvableKey(p, rowKey) {
  const title = rowKey.split('|')[0];
  const s = p.sections.find((x) => x.title === title);
  if (!s) return false;
  const kind = kindFromText(s.title || '') || kindFromText(s.subtitle || '');
  return kind === 'invoice' || (kind === 'co' && /pending/i.test(`${s.title} ${s.subtitle || ''}`));
}
const approvalRow = (a) => ({ id: a.id, row_key: a.row_key, approved_by: a.approved_by, approved_name: a.approved_name, approved_date: a.approved_date });

// GET /api/portal/:id/approvals -> which lines are approved
router.get('/:id/approvals', (req, res) => {
  const p = getPortal(req.params.id);
  if (!canView(req.user, p)) return res.status(404).json({ error: 'Portal not found' });
  res.json(db.prepare('SELECT * FROM portal_line_approvals WHERE portal_id = ?').all(p.id).map(approvalRow));
});

// POST /api/portal/:id/approvals { row_key }  (anyone who can see the portal)
router.post('/:id/approvals', (req, res) => {
  const p = getPortal(req.params.id);
  if (!canView(req.user, p)) return res.status(404).json({ error: 'Portal not found' });
  const rowKey = String(req.body?.row_key || '').trim().slice(0, 300);
  if (!rowKey || !approvableKey(p, rowKey)) return res.status(400).json({ error: 'That line can\'t be approved' });
  const existing = db.prepare('SELECT * FROM portal_line_approvals WHERE portal_id = ? AND row_key = ?').get(p.id, rowKey);
  if (existing) return res.json(approvalRow(existing)); // already approved
  const row = {
    id: id(), portal_id: p.id, row_key: rowKey, approved_by: req.user.id,
    approved_name: String(req.user.full_name || req.user.email || '').slice(0, 200), approved_date: now(),
  };
  db.prepare(`INSERT INTO portal_line_approvals (id, portal_id, row_key, approved_by, approved_name, approved_date)
    VALUES (@id, @portal_id, @row_key, @approved_by, @approved_name, @approved_date)`).run(row);
  res.json(approvalRow(row));
});

// PATCH /api/portal/:id/approvals/:approvalId { row_key }  (edit access)
// Moves an approval with its line when the line's number is edited.
router.patch('/:id/approvals/:approvalId', (req, res) => {
  const p = editorFor(req, res); if (!p) return;
  const a = db.prepare('SELECT * FROM portal_line_approvals WHERE id = ? AND portal_id = ?').get(req.params.approvalId, p.id);
  if (!a) return res.status(404).json({ error: 'Approval not found' });
  const rowKey = String(req.body?.row_key || '').trim().slice(0, 300);
  if (!rowKey) return res.status(400).json({ error: 'Missing line' });
  if (rowKey !== a.row_key) {
    if (db.prepare('SELECT id FROM portal_line_approvals WHERE portal_id = ? AND row_key = ?').get(p.id, rowKey)) {
      return res.status(409).json({ error: 'That line is already approved' });
    }
    db.prepare('UPDATE portal_line_approvals SET row_key = ? WHERE id = ?').run(rowKey, a.id);
  }
  res.json(approvalRow({ ...a, row_key: rowKey }));
});

// DELETE /api/portal/:id/approvals/:approvalId  (the approver, or an internal editor)
router.delete('/:id/approvals/:approvalId', (req, res) => {
  const p = getPortal(req.params.id);
  if (!canView(req.user, p)) return res.status(404).json({ error: 'Portal not found' });
  const a = db.prepare('SELECT * FROM portal_line_approvals WHERE id = ? AND portal_id = ?').get(req.params.approvalId, p.id);
  if (!a) return res.status(404).json({ error: 'Approval not found' });
  if (a.approved_by !== req.user.id && !internalLevel(req.user, 'edit')) return res.status(403).json({ error: 'Only the person who approved this line can undo it' });
  db.prepare('DELETE FROM portal_line_approvals WHERE id = ?').run(a.id);
  res.json({ ok: true });
});

// PATCH /api/portal/:id/co-pdfs/:pdfId { row_key }  (edit access)
// Moves a PDF to another line, e.g. when a line's invoice or CO number is edited.
router.patch('/:id/co-pdfs/:pdfId', (req, res) => {
  const p = editorFor(req, res); if (!p) return;
  const d = db.prepare('SELECT * FROM portal_co_pdfs WHERE id = ? AND portal_id = ?').get(req.params.pdfId, p.id);
  if (!d) return res.status(404).json({ error: 'PDF not found' });
  const rowKey = String(req.body?.row_key || '').trim().slice(0, 300);
  if (!rowKey) return res.status(400).json({ error: 'Missing line' });
  if (rowKey !== d.row_key) {
    if (db.prepare('SELECT id FROM portal_co_pdfs WHERE portal_id = ? AND row_key = ?').get(p.id, rowKey)) {
      return res.status(409).json({ error: 'That line already has a PDF' });
    }
    db.prepare('UPDATE portal_co_pdfs SET row_key = ? WHERE id = ?').run(rowKey, d.id);
  }
  res.json(pdfRow({ ...d, row_key: rowKey }));
});

// DELETE /api/portal/:id/co-pdfs/:pdfId  (edit access)
router.delete('/:id/co-pdfs/:pdfId', (req, res) => {
  const p = editorFor(req, res); if (!p) return;
  const d = db.prepare('SELECT * FROM portal_co_pdfs WHERE id = ? AND portal_id = ?').get(req.params.pdfId, p.id);
  if (!d) return res.status(404).json({ error: 'PDF not found' });
  db.prepare('DELETE FROM portal_co_pdfs WHERE id = ?').run(d.id);
  removePdfFile(p.id, d.stored_file);
  res.json({ ok: true });
});

// ===== Customer logins (admins only) =====

function removeLogin(u, by) {
  db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(u.id);
  db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
  // Same as removing any user: the email can't simply sign up again.
  db.prepare('INSERT OR REPLACE INTO removed_users (email, removed_at, removed_by) VALUES (?, ?, ?)').run(u.email.toLowerCase(), now(), by);
}
function adminPortal(req, res) {
  if (!isAdmin(req.user)) { res.status(403).json({ error: 'Only admins can manage customer logins' }); return null; }
  const p = getPortal(req.params.id);
  if (!p) { res.status(404).json({ error: 'Portal not found' }); return null; }
  return p;
}
const validPassword = (pw) => typeof pw === 'string' && pw.length >= 8 && pw.length <= 200;

// GET /api/portal/:id/customers
router.get('/:id/customers', (req, res) => {
  const p = adminPortal(req, res); if (!p) return;
  res.json(db.prepare("SELECT id, email, full_name, created_date FROM users WHERE role = 'customer' AND portal_id = ? ORDER BY email").all(p.id));
});

// POST /api/portal/:id/customers { email, full_name, password }
router.post('/:id/customers', (req, res) => {
  const p = adminPortal(req, res); if (!p) return;
  const email = String(req.body?.email || '').trim().toLowerCase();
  const full_name = String(req.body?.full_name || '').trim().slice(0, 200) || null;
  const password = req.body?.password;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address' });
  if (!validPassword(password)) return res.status(400).json({ error: 'Password must be 8–200 characters' });
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) return res.status(409).json({ error: 'An account with this email already exists' });
  const uid = crypto.randomBytes(10).toString('base64url');
  db.transaction(() => {
    db.prepare('DELETE FROM removed_users WHERE email = ?').run(email); // deliberately (re-)adding this person
    db.prepare(`INSERT INTO users (id, email, full_name, password_hash, role, app_permissions, portal_id, created_date, updated_date)
      VALUES (?, ?, ?, ?, 'customer', '{}', ?, ?, ?)`).run(uid, email, full_name, hashPassword(password), p.id, now(), now());
  })();
  res.json(db.prepare('SELECT id, email, full_name, created_date FROM users WHERE id = ?').get(uid));
});

// POST /api/portal/:id/customers/:uid/password { password }  -> signs them out everywhere
router.post('/:id/customers/:uid/password', (req, res) => {
  const p = adminPortal(req, res); if (!p) return;
  const u = db.prepare("SELECT id FROM users WHERE id = ? AND role = 'customer' AND portal_id = ?").get(req.params.uid, p.id);
  if (!u) return res.status(404).json({ error: 'Login not found' });
  if (!validPassword(req.body?.password)) return res.status(400).json({ error: 'Password must be 8–200 characters' });
  db.prepare('UPDATE users SET password_hash = ?, password_changed_at = ?, updated_date = ? WHERE id = ?')
    .run(hashPassword(req.body.password), Date.now(), now(), u.id);
  db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(u.id);
  res.json({ ok: true });
});

// DELETE /api/portal/:id/customers/:uid
router.delete('/:id/customers/:uid', (req, res) => {
  const p = adminPortal(req, res); if (!p) return;
  const u = db.prepare("SELECT id, email FROM users WHERE id = ? AND role = 'customer' AND portal_id = ?").get(req.params.uid, p.id);
  if (!u) return res.status(404).json({ error: 'Login not found' });
  db.transaction(() => removeLogin(u, req.user.email))();
  res.json({ ok: true });
});

export default router;
