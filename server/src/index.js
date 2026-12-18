import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import authRoutes from './routes.auth.js';
import reportRoutes from './routes.reports.js';
import uploadRoutes, { uploadDir } from './routes.uploads.js';
import functionRoutes from './routes.functions.js';
import adminRoutes from './routes.admin.js';
import highlightRoutes from './routes.highlight.js';
import safetyRoutes from './routes.safety.js';
import safetyPublicRoutes from './routes.safety-public.js';
import trackingRoutes from './routes.tracking.js';
import expenseRoutes from './routes.expenses.js';
import applicationRoutes from './routes.applications.js';
import onboardingRoutes from './routes.onboarding.js';
import portalRoutes from './routes.portal.js';
import dashboardRoutes from './routes.dashboard.js';
import qboPublicRoutes from './routes.qbo-public.js';
import { startSyncLoop as startQboSync } from './qbo.js';
import { startSyncLoop as startRentalsSync } from './rentals.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

// In a split deployment the frontend (static site) lives on a different origin
// than this API. CORS_ORIGIN should be set to that site's URL, e.g.
// https://app.yourdomain.com. Comma-separate to allow more than one (such as a
// local dev origin). If unset, falls back to allowing all origins.
const corsOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
app.use(
  cors({
    origin: corsOrigins.length ? corsOrigins : true,
  })
);
app.use(express.json({ limit: '5mb' }));

// Serve uploaded files. Application packets (SSN, bank, I-9) are stored under
// uploads/applications but must only be downloaded through the signed-in
// /api/applications/file route, so that folder is never served here. The path
// is decoded and normalized first, so %61pplications or a/../applications
// can't slip past the check.
app.use('/uploads', (req, res, next) => {
  let p;
  try { p = decodeURIComponent(req.path); } catch { return res.status(400).end(); }
  const rel = path.posix.normalize(p).replace(/^\/+/, '').toLowerCase();
  // Customer Portal documents are private too (served by /api/portal/:id/documents).
  if (rel === 'applications' || rel.startsWith('applications/') || rel === 'portal' || rel.startsWith('portal/')) return res.status(404).json({ error: 'Not found' });
  next();
}, express.static(uploadDir, { maxAge: '7d' }));

// --- API ---
app.use('/api/auth', authRoutes);
app.use('/api/entities/Report', reportRoutes);
app.use('/api/integrations', uploadRoutes);
app.use('/api/functions', functionRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/highlight', highlightRoutes);
app.use('/api/safety', safetyRoutes);
app.use('/api/public/safety', safetyPublicRoutes);
app.use('/api/tracking', trackingRoutes);
app.use('/api/expenses', expenseRoutes);
app.use('/api/applications', applicationRoutes);
app.use('/api/onboarding', onboardingRoutes);
app.use('/api/portal', portalRoutes);
// Team Dashboard desktop app (Microsoft 365 sign-in, its own access list).
app.use('/api/dashboard', dashboardRoutes);
// QuickBooks sign-in callback and the public pages Intuit links to.
app.use('/api/qbo', qboPublicRoutes);

// Public app settings endpoint (frontend AuthContext probes this).
// Auth here is "required" so the app gates behind login.
app.get('/api/apps/public/prod/public-settings/by-id/:appId', (req, res) => {
  res.json({
    id: req.params.appId,
    public_settings: {
      name: 'PhaseMaster',
      requiresAuth: true,
    },
  });
});

app.get('/api/health', (_req, res) => res.json({ ok: true }));

// --- Static frontend (built SPA) ---
const clientDir = path.join(__dirname, '..', '..', 'client-dist');
if (fs.existsSync(clientDir)) {
  app.use(express.static(clientDir));
  // SPA fallback: send index.html for any non-API, non-upload GET.
  // Implemented as middleware (instead of app.get('*')) so it works on both
  // Express 4 and Express 5 (whose path syntax rejects a bare '*').
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    if (req.path.startsWith('/api') || req.path.startsWith('/uploads')) return next();
    res.sendFile(path.join(clientDir, 'index.html'));
  });
}

// Last-resort safety net: an async route that forgets to catch an error would
// otherwise stop the whole server (Node's default for unhandled rejections),
// taking every app down for everyone until Render restarts it. Log it instead.
process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err && err.stack ? err.stack : err);
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => {
  console.log(`PhaseMaster server listening on :${PORT}`);
  if ((process.env.JWT_SECRET || 'change-me-in-production') === 'change-me-in-production') {
    console.warn('WARNING: JWT_SECRET is using the insecure default. Set it in your .env before going live.');
  }
  startKeepAlive();
  startQboSync();
  startRentalsSync();
});

// --- Keep-alive (free-tier anti-spindown) ---------------------------------
// Render's free web services spin down after ~15 min without inbound HTTP
// traffic. To prevent that, the server periodically requests its OWN public
// /api/health endpoint. The request must go through the public URL (not
// localhost) so Render's router registers it as inbound traffic and resets the
// idle timer. /api/health is intentionally trivial (no DB, no auth) so each
// ping is about as cheap as a request can be.
//
// Enable by setting KEEP_ALIVE=true and KEEP_ALIVE_URL (or PUBLIC_URL) to the
// service's public URL. Off by default so it never runs locally or in dev.
function startKeepAlive() {
  if ((process.env.KEEP_ALIVE || 'false') !== 'true') return;

  const base = process.env.KEEP_ALIVE_URL || process.env.PUBLIC_URL;
  if (!base) {
    console.warn('[keep-alive] enabled but no KEEP_ALIVE_URL/PUBLIC_URL set; skipping.');
    return;
  }
  const url = `${base.replace(/\/+$/, '')}/api/health`;

  // Default every 12 minutes — comfortably under Render's ~15 min idle window.
  const minutes = Number(process.env.KEEP_ALIVE_MINUTES || 12);
  const intervalMs = Math.max(1, minutes) * 60 * 1000;

  const ping = async () => {
    try {
      const res = await fetch(url, { method: 'GET' });
      // Drain the (tiny) body so the socket closes cleanly.
      await res.text();
    } catch (err) {
      // Non-fatal: a missed ping just means one idle window wasn't reset.
      console.warn(`[keep-alive] ping failed: ${err.message}`);
    }
  };

  console.log(`[keep-alive] pinging ${url} every ${minutes} min`);
  // unref() so this timer never keeps the process alive on its own / blocks exit.
  const timer = setInterval(ping, intervalMs);
  if (timer.unref) timer.unref();
}
