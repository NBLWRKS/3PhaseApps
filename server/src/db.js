import Database from 'better-sqlite3';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(dataDir, { recursive: true });

const db = new Database(path.join(dataDir, 'app.db'));
db.pragma('journal_mode = WAL');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT,
    full_name TEXT,
    role TEXT NOT NULL DEFAULT 'user',
    app_permissions TEXT NOT NULL DEFAULT '["reports"]',
    created_date TEXT NOT NULL,
    updated_date TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    report_by TEXT,
    report_date TEXT,
    status TEXT NOT NULL DEFAULT 'draft',
    report_type TEXT NOT NULL DEFAULT 'electrical',
    workers INTEGER,
    devices_installed INTEGER,
    pipe_ran_ft REAL,
    beds_installed INTEGER,
    blocks TEXT NOT NULL DEFAULT '[]',
    created_by TEXT,
    created_date TEXT NOT NULL,
    updated_date TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS password_resets (
    token TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );

  -- Emails of accounts an admin removed. Signing up again with one of these is
  -- refused, so removing someone actually revokes their access.
  CREATE TABLE IF NOT EXISTS removed_users (
    email TEXT PRIMARY KEY,
    removed_at TEXT NOT NULL,
    removed_by TEXT
  );

  CREATE TABLE IF NOT EXISTS otps (
    email TEXT PRIMARY KEY,
    code TEXT NOT NULL,
    password_hash TEXT,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS highlights (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    project TEXT,
    team TEXT,
    image_url TEXT,
    image_width INTEGER,
    image_height INTEGER,
    regions TEXT NOT NULL DEFAULT '[]',
    pages TEXT NOT NULL DEFAULT '[]',
    created_by TEXT,
    updated_by TEXT,
    created_date TEXT NOT NULL,
    updated_date TEXT NOT NULL
  );

  -- Safety Credentials app: employees, their training records, and the
  -- admin-managed list of available training types.
  CREATE TABLE IF NOT EXISTS employees (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,          -- display name, e.g. "Aballay, Dayana A"
    slug TEXT NOT NULL UNIQUE,   -- URL segment, e.g. "DayanaAballay"
    active INTEGER NOT NULL DEFAULT 1,
    created_date TEXT NOT NULL,
    updated_date TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS training_records (
    id TEXT PRIMARY KEY,
    employee_id TEXT NOT NULL,
    training TEXT NOT NULL,      -- training type name
    passed_date TEXT,           -- ISO date the employee passed
    expires_date TEXT,          -- optional ISO expiration date
    notes TEXT,                 -- cert #, provider, etc.
    created_by TEXT,
    updated_by TEXT,
    created_date TEXT NOT NULL,
    updated_date TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS training_types (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    created_date TEXT NOT NULL
  );

  -- Employee application packets (submitted filled PDFs, saved to disk).
  CREATE TABLE IF NOT EXISTS applications (
    id TEXT PRIMARY KEY,
    applicant TEXT,
    lang TEXT,
    files TEXT NOT NULL DEFAULT '[]',
    created_date TEXT NOT NULL
  );

  -- Onboarding training courses (each is an uploaded PDF deck).
  CREATE TABLE IF NOT EXISTS onboarding_courses (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    stored_file TEXT,                    -- filename on disk (PDF)
    original_name TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    created_date TEXT NOT NULL,
    updated_date TEXT NOT NULL
  );

  -- Per-employee course completions (the checkmarks).
  CREATE TABLE IF NOT EXISTS onboarding_completions (
    id TEXT PRIMARY KEY,
    employee_id TEXT NOT NULL,
    course_id TEXT NOT NULL,
    completed_date TEXT NOT NULL,
    source TEXT,                         -- 'self' (via /onboarding) | 'admin' (manual check)
    created_by TEXT,
    UNIQUE(employee_id, course_id)
  );

  -- Project Tracking: Project -> Area -> Task hierarchy.
  CREATE TABLE IF NOT EXISTS tracking_projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    created_date TEXT NOT NULL,
    updated_date TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tracking_areas (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_date TEXT NOT NULL,
    updated_date TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS tracking_tasks (
    id TEXT PRIMARY KEY,
    area_id TEXT NOT NULL,
    name TEXT NOT NULL,
    percent INTEGER NOT NULL DEFAULT 0,   -- 0..100
    weight REAL NOT NULL DEFAULT 1,       -- rollup weight
    blocked INTEGER NOT NULL DEFAULT 0,   -- manual blocked flag
    assignee TEXT,
    target_date TEXT,                     -- optional ISO date
    notes TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    updated_by TEXT,
    created_date TEXT NOT NULL,
    updated_date TEXT NOT NULL
  );

  -- Expense Tracking: Project -> Weekly entry -> (payroll fields + line items)
  CREATE TABLE IF NOT EXISTS expense_projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    budget_elec REAL NOT NULL DEFAULT 0,
    budget_mech REAL NOT NULL DEFAULT 0,
    budget_staff_elec REAL NOT NULL DEFAULT 0,
    budget_staff_mech REAL NOT NULL DEFAULT 0,
    budget_materials_elec REAL NOT NULL DEFAULT 0,
    budget_materials_mech REAL NOT NULL DEFAULT 0,
    budget_rental REAL NOT NULL DEFAULT 0,
    budget_total REAL NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    created_date TEXT NOT NULL,
    updated_date TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS expense_weeks (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    week_ending TEXT NOT NULL,
    elec_pay REAL NOT NULL DEFAULT 0,
    elec_hours REAL NOT NULL DEFAULT 0,
    mech_pay REAL NOT NULL DEFAULT 0,
    mech_hours REAL NOT NULL DEFAULT 0,
    staff_elec_pay REAL NOT NULL DEFAULT 0,
    staff_elec_hours REAL NOT NULL DEFAULT 0,
    staff_mech_pay REAL NOT NULL DEFAULT 0,
    staff_mech_hours REAL NOT NULL DEFAULT 0,
    notes TEXT,
    created_by TEXT,
    updated_by TEXT,
    created_date TEXT NOT NULL,
    updated_date TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS expense_items (
    id TEXT PRIMARY KEY,
    week_id TEXT NOT NULL,
    category TEXT NOT NULL,
    description TEXT,
    amount REAL NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_date TEXT NOT NULL,
    updated_date TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS expense_categories (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    created_date TEXT NOT NULL
  );

  -- Change Orders — tracked SEPARATELY per project (not part of weekly spend).
  CREATE TABLE IF NOT EXISTS expense_change_orders (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    co_number TEXT,
    co_date TEXT,
    man_hours REAL NOT NULL DEFAULT 0,
    equipment_total REAL NOT NULL DEFAULT 0,
    total REAL NOT NULL DEFAULT 0,
    notes TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    updated_by TEXT,
    created_date TEXT NOT NULL,
    updated_date TEXT NOT NULL
  );

  -- Purchase Orders — money AWARDED/received per project (revenue side),
  -- compared against spend. Not part of weekly spend.
  CREATE TABLE IF NOT EXISTS expense_purchase_orders (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    po_number TEXT,
    amount REAL NOT NULL DEFAULT 0,
    paid INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    updated_by TEXT,
    created_date TEXT NOT NULL,
    updated_date TEXT NOT NULL
  );

  -- Equipment rentals log, per project. Cost counts toward Equipment Rental spend.
  CREATE TABLE IF NOT EXISTS expense_rentals (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    equipment_type TEXT,
    serial_number TEXT,
    trade TEXT,                          -- 'Mechanical' | 'Electrical'
    date_delivered TEXT,
    date_returned TEXT,                  -- blank = still out
    cost REAL NOT NULL DEFAULT 0,
    notes TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_by TEXT,
    updated_by TEXT,
    created_date TEXT NOT NULL,
    updated_date TEXT NOT NULL
  );

  -- Custom equipment types the user adds (base types built into the UI).
  CREATE TABLE IF NOT EXISTS expense_rental_types (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    created_date TEXT NOT NULL
  );
`);

// --- Lightweight migrations for databases created before these columns
// existed. ALTER TABLE ADD COLUMN is a no-op-safe op once guarded by a check. ---
function ensureColumn(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}
ensureColumn('reports', 'report_type', "TEXT NOT NULL DEFAULT 'electrical'");
ensureColumn('reports', 'beds_installed', 'INTEGER');
ensureColumn('users', 'app_permissions', `TEXT NOT NULL DEFAULT '["reports"]'`);
ensureColumn('users', 'password_changed_at', 'INTEGER'); // ms epoch; sign-ins issued earlier are rejected
// Customer Portal: customer logins have role 'customer' and see only this portal.
ensureColumn('users', 'portal_id', 'TEXT');
db.exec(`
  CREATE TABLE IF NOT EXISTS portals (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    customer TEXT,
    sections TEXT NOT NULL DEFAULT '[]',   -- JSON: tables shown in the portal
    source_file TEXT,                      -- name of the workbook they came from
    created_by TEXT,
    created_date TEXT NOT NULL,
    updated_by TEXT,
    updated_date TEXT NOT NULL
  );
`);
// Customer Portal: one PDF per change order line (Pending / Approved COs) or
// invoice line (Invoices). row_key identifies the line across workbook
// re-uploads, e.g. "Approved COs|EI|CO4", "Pending COs|MI|W6 Support Relocation"
// or "Invoices||10482".
db.exec(`
  CREATE TABLE IF NOT EXISTS portal_co_pdfs (
    id TEXT PRIMARY KEY,
    portal_id TEXT NOT NULL,
    row_key TEXT NOT NULL,
    name TEXT NOT NULL,          -- original file name
    stored_file TEXT NOT NULL,   -- under uploads/portal/<portal_id>/
    size INTEGER,
    uploaded_by TEXT,
    uploaded_date TEXT NOT NULL,
    UNIQUE (portal_id, row_key)
  );
`);
// Customer Portal: approvals of Pending CO and invoice lines, by anyone who
// can see the portal (customers included). Same row_key as portal_co_pdfs, so
// an approval survives workbook re-uploads.
db.exec(`
  CREATE TABLE IF NOT EXISTS portal_line_approvals (
    id TEXT PRIMARY KEY,
    portal_id TEXT NOT NULL,
    row_key TEXT NOT NULL,
    approved_by TEXT NOT NULL,     -- user id
    approved_name TEXT,            -- name (or email) shown on the line
    approved_date TEXT NOT NULL,
    UNIQUE (portal_id, row_key)
  );
`);
ensureColumn('highlights', 'updated_by', 'TEXT');
ensureColumn('highlights', 'pages', "TEXT NOT NULL DEFAULT '[]'");
ensureColumn('highlights', 'project', 'TEXT');
ensureColumn('highlights', 'team', 'TEXT');
ensureColumn('highlights', 'legend', "TEXT NOT NULL DEFAULT '{}'");
// Expense per-category budgets (safety net if an older expense_projects shipped first)
ensureColumn('expense_projects', 'budget_elec', 'REAL NOT NULL DEFAULT 0');
ensureColumn('expense_projects', 'budget_mech', 'REAL NOT NULL DEFAULT 0');
ensureColumn('expense_projects', 'budget_staff_elec', 'REAL NOT NULL DEFAULT 0');
ensureColumn('expense_projects', 'budget_staff_mech', 'REAL NOT NULL DEFAULT 0');
ensureColumn('expense_projects', 'budget_materials_elec', 'REAL NOT NULL DEFAULT 0');
ensureColumn('expense_projects', 'budget_materials_mech', 'REAL NOT NULL DEFAULT 0');
ensureColumn('expense_projects', 'budget_rental', 'REAL NOT NULL DEFAULT 0');
ensureColumn('expense_projects', 'budget_total', 'REAL NOT NULL DEFAULT 0');
// Staffing payroll on weeks
ensureColumn('expense_weeks', 'staff_elec_pay', 'REAL NOT NULL DEFAULT 0');
ensureColumn('expense_weeks', 'staff_elec_hours', 'REAL NOT NULL DEFAULT 0');
ensureColumn('expense_weeks', 'staff_mech_pay', 'REAL NOT NULL DEFAULT 0');
ensureColumn('expense_weeks', 'staff_mech_hours', 'REAL NOT NULL DEFAULT 0');
// Trade ('Electrical' | 'Mechanical') on costs that aren't tied to a trade by
// their category, so each dollar lands in the Electrical or Mechanical budget.
ensureColumn('expense_items', 'trade', 'TEXT');
ensureColumn('expense_change_orders', 'trade', 'TEXT');
// Onboarding: built-in (slide + quiz) courses shipped with the app, and quiz scores.
ensureColumn('onboarding_courses', 'slug', 'TEXT');
ensureColumn('onboarding_courses', 'builtin', 'INTEGER NOT NULL DEFAULT 0');
ensureColumn('onboarding_completions', 'score', 'INTEGER');   // quiz % (null = no quiz)
ensureColumn('onboarding_completions', 'lang', 'TEXT');       // 'en' | 'es'
db.exec(`
  CREATE TABLE IF NOT EXISTS onboarding_quiz_attempts (
    id TEXT PRIMARY KEY,
    employee_id TEXT NOT NULL,
    course_id TEXT NOT NULL,
    lang TEXT,
    score INTEGER NOT NULL,              -- percent
    correct INTEGER NOT NULL,
    total INTEGER NOT NULL,
    passed INTEGER NOT NULL,
    created_date TEXT NOT NULL
  );
`);

// --- Seed Safety Credentials data on first run (only if employees is empty) ---
function slugify(name) {
  // "Aballay, Dayana A" -> "DayanaAballay" (given-name first, middle initials
  // dropped, compound surnames kept).
  const parts = name.split(',').map((s) => s.trim());
  const first = (parts[1] || '').trim();
  const last = (parts[0] || '').trim();
  const firstClean = first.split(/\s+/).filter((w) => w.length > 1).join(' ') || first;
  const ordered = `${firstClean} ${last}`.trim();
  return ordered
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // strip accents
    .replace(/[^A-Za-z0-9 ]/g, '')                    // drop punctuation
    .split(/\s+/).filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');
}

const EMPLOYEE_SEED = [
  'Aballay, Dayana A', 'Aguirre Torres, Sebastian', 'Anez, Luis A', 'Angarita Torres, Breyner A',
  'Barrios, Yefferson', 'Carlos, Camilo', 'Ceniceros Rodriguez, Esau', 'Chaparro, Amparo',
  'Cobon, Ofni', 'Delucenay, Neil', 'Diaz Torres, Pedro', 'Escobedo Sanchez, Yeison V',
  'Gaeta, Julian', 'Hansen, Seth', 'Jacinto, Antonio A', 'Jacinto, Juan J', 'Juares, Elmer',
  'Lizardo, Anthony j', 'Lizardo, Hugo A', 'Lopez, Israel', 'Lopez, Orvik A', 'Lopez Escobedo, Julio Y',
  'Martinez, Juan C', 'Mavares Sanchez, Viky C', 'Medina, John J', 'Mejia, Alicia A',
  'Morales Lopez, Elder Daniel', 'Noble, Jacob L', 'Noble, Robert E', 'Nolasco Ruiz, Kevin E',
  'Ornelas, Sergio', 'Orta Gonzalez, Luis Miguel', 'Ortiz Torres, Kevin J', 'Palacios, Robinson',
  'Peralta Hernandez, Gelasio', 'Perdomo, Aura V', 'Perdomo, Jorge L', 'Quintero, Monica J',
  'Quintero, Sebastian', 'Ramirez Carrizales, Jose Antonio', 'Ramirez Ruiz, Jose M', 'Reyes, Marvin',
  'Rodriguez, Esteban', 'Rojas, Andry', 'Rojas Ortega, Alejandro', 'Rojas Perez, William',
  'Saenz Herrera, Dairin G', 'Saenz Herrera, Marvin I', 'Saenz Herrera, Queneddi E', 'Sanchez, Hector',
  'Sanchez Torres, Carlos', 'Strong, Dylan', 'Suescun, Elkin P', 'Vazquez, Carlos',
  'Velasquez Gomez, Juan J', 'Villatoro, Geymen N', 'Villatoro, Rolin A',
];

const TRAINING_TYPE_SEED = [
  'OSHA 10', 'OSHA 30', 'Forklift Certification', 'Aerial/Scissor Lift', 'Fall Protection',
  'Lockout/Tagout (LOTO)', 'First Aid / CPR', 'Confined Space', 'Arc Flash / NFPA 70E',
];

const empCount = db.prepare('SELECT COUNT(*) AS c FROM employees').get().c;
if (empCount === 0) {
  const ts = new Date().toISOString();
  const insEmp = db.prepare(
    'INSERT INTO employees (id, name, slug, active, created_date, updated_date) VALUES (?, ?, ?, 1, ?, ?)'
  );
  const usedSlugs = new Set();
  const mkId = () => 'emp_' + Math.random().toString(36).slice(2, 12);
  const seedEmp = db.transaction(() => {
    for (const name of EMPLOYEE_SEED) {
      let slug = slugify(name);
      let s = slug, n = 2;
      while (usedSlugs.has(s)) { s = `${slug}${n++}`; } // de-dupe slugs
      usedSlugs.add(s);
      insEmp.run(mkId(), name.replace(/\s+/g, ' ').trim(), s, ts, ts);
    }
  });
  seedEmp();
  console.log(`[seed] inserted ${EMPLOYEE_SEED.length} employees`);
}

const ttCount = db.prepare('SELECT COUNT(*) AS c FROM training_types').get().c;
if (ttCount === 0) {
  const ts = new Date().toISOString();
  const insTT = db.prepare('INSERT INTO training_types (id, name, created_date) VALUES (?, ?, ?)');
  const mkId = () => 'tt_' + Math.random().toString(36).slice(2, 10);
  const seedTT = db.transaction(() => {
    for (const name of TRAINING_TYPE_SEED) insTT.run(mkId(), name, ts);
  });
  seedTT();
  console.log(`[seed] inserted ${TRAINING_TYPE_SEED.length} training types`);
}

export default db;
