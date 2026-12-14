// Public QuickBooks pages: the sign-in callback, plus the simple pages Intuit
// asks every app to link to (privacy policy, terms, launch and disconnect).
// None of these need a dashboard sign-in; the callback is protected by the
// one-time state value created when an admin pressed "Connect".

import express from 'express';
import * as qbo from './qbo.js';

const router = express.Router();

const page = (title, body) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0a0a0b;color:#fff;font:16px/1.6 system-ui,"Segoe UI",sans-serif;padding:24px}main{max-width:640px;background:#141416;border:1px solid rgba(255,255,255,.08);border-radius:16px;padding:32px}h1{font-size:24px;margin:0 0 12px}h2{font-size:17px;margin:22px 0 6px}p,li{color:#c9c9d0}a{color:#e9c25a}.ok{color:#e9c25a}</style></head><body><main>${body}</main></body></html>`;
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

router.get('/callback', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const q = req.query;
    const problem = await qbo.finishConnect({ state: String(q.state || ''), code: q.code && String(q.code), realmId: q.realmId && String(q.realmId), error: q.error && String(q.error) });
    if (problem) return res.status(400).send(page('QuickBooks not connected', `<h1>QuickBooks wasn't connected</h1><p>${esc(problem)}</p>`));
    res.send(page('QuickBooks connected', '<h1 class="ok">QuickBooks is connected</h1><p>The dashboard will have fresh numbers in a minute or two. You can close this window and go back to the 3Phase Dashboard app.</p>'));
  } catch (e) {
    console.warn('[qbo] callback failed:', e.message);
    res.status(502).send(page('QuickBooks not connected', `<h1>QuickBooks wasn't connected</h1><p>${esc(e.message)}</p><p>Try again from Settings in the dashboard app.</p>`));
  }
});

router.get('/launch', (_req, res) => res.send(page('3Phase Dashboard', '<h1>3Phase Team Dashboard</h1><p>This is an internal 3 Phase Conveyor app. Open the 3Phase Dashboard desktop app and go to Settings, QuickBooks to connect or check the connection.</p>')));

router.get('/disconnected', (_req, res) => res.send(page('QuickBooks disconnected', '<h1>QuickBooks is disconnected</h1><p>The 3Phase Team Dashboard no longer has access to your QuickBooks company. Numbers already copied stay in the dashboard until an admin reconnects or removes them. To connect again, open the dashboard app and go to Settings, QuickBooks.</p>')));

router.get('/privacy', (_req, res) => res.send(page('Privacy policy', `<h1>Privacy policy</h1>
<p>The 3Phase Team Dashboard is an internal tool used only by employees of 3 Phase Conveyor. It is not offered to other companies or the public.</p>
<h2>What it reads</h2><p>With the approval of a QuickBooks administrator, the dashboard reads the company's own QuickBooks Online data: customers and projects, profit and loss totals, open invoices, open bills and bank account balances. It does not create, change or delete anything in QuickBooks.</p>
<h2>Where it is kept</h2><p>A summary of those numbers and the connection key are stored on the company's own server. The connection key is encrypted. Data is sent only over encrypted connections.</p>
<h2>Who can see it</h2><p>Only employees who sign in with their company Microsoft 365 account and have been given access by the owner or an administrator. Each person sees only the jobs and figures they were given.</p>
<h2>Sharing</h2><p>The data is not sold or shared with anyone outside the company.</p>
<h2>Disconnecting</h2><p>An administrator can disconnect at any time from the dashboard's Settings or from QuickBooks (Settings, Apps, Connected apps). The stored summary is deleted when the dashboard disconnects.</p>`)));

router.get('/terms', (_req, res) => res.send(page('Terms of use', `<h1>Terms of use</h1>
<p>The 3Phase Team Dashboard is an internal tool provided by 3 Phase Conveyor to its own employees. Using it is subject to the company's normal policies for computer and data use.</p>
<p>Figures are copied from QuickBooks on a schedule and may be up to an hour old. QuickBooks remains the system of record.</p>
<p>Access may be changed or removed by the owner or an administrator at any time.</p>`)));

export default router;
