// Update feed for the 3Phase Dashboard desktop app.
//
// The app's installers are published as releases of a private GitHub
// repository. People's computers can't download from a private repository, so
// the server does it for them: it answers the app's "is there a newer
// version?" question in the format the Tauri updater expects, and streams the
// installer from GitHub. Both are behind the dashboard sign-in (see
// routes.dashboard.js), so only signed-in team members get updates.
//
// The app checks the installer's signature against the release key built
// into it, so even a tampered download would be refused.
//
// Settings (Render environment variables):
//   DASHBOARD_UPDATES_TOKEN  GitHub fine-grained token with read-only
//                            "Contents" access to the app repository
//   DASHBOARD_UPDATES_REPO   owner/name of that repository
//                            (default NBLWRKS/3phase-dashboard)

const GH = process.env.DASHBOARD_UPDATES_GITHUB_API || 'https://api.github.com';
const cfg = () => ({
  token: (process.env.DASHBOARD_UPDATES_TOKEN || '').trim(),
  repo: (process.env.DASHBOARD_UPDATES_REPO || 'NBLWRKS/3phase-dashboard').trim(),
});
export const updatesConfigured = () => !!cfg().token;

const gh = (path, accept = 'application/vnd.github+json', extra = {}) => fetch(`${GH}${path}`, {
  headers: { Authorization: `Bearer ${cfg().token}`, Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': '3phase-dashboard-updates' },
  ...extra,
});

// Latest release, cached for five minutes so app launches don't hit GitHub.
let cache = { at: 0, release: null, sigs: new Map() };
async function latestRelease() {
  if (cache.release && Date.now() - cache.at < 5 * 60 * 1000) return cache.release;
  const r = await gh(`/repos/${cfg().repo}/releases/latest`);
  if (r.status === 404) { cache = { at: Date.now(), release: null, sigs: new Map() }; return null; }
  if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
  const rel = await r.json();
  cache = { at: Date.now(), release: rel, sigs: new Map() };
  return rel;
}

// Compares "1.2.3" style versions. Returns >0 when a is newer.
export function compareVersions(a, b) {
  const p = (v) => String(v || '').replace(/^v/i, '').split(/[.+-]/).slice(0, 3).map((x) => parseInt(x, 10) || 0);
  const [x, y] = [p(a), p(b)];
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
}

// Picks the installer for this kind of install: the .msi for MSI installs,
// the -setup.exe for NSIS installs.
export function pickAsset(assets, bundle) {
  const isMsi = (a) => /\.msi$/i.test(a.name);
  const isExe = (a) => /-setup\.exe$/i.test(a.name);
  const want = String(bundle || '').toLowerCase() === 'nsis' ? isExe : isMsi;
  const main = (assets || []).find(want);
  if (!main) return null;
  const sig = (assets || []).find((a) => a.name === `${main.name}.sig`);
  return sig ? { main, sig } : null;
}

async function assetText(asset) {
  if (cache.sigs.has(asset.id)) return cache.sigs.get(asset.id);
  const r = await download(asset.id);
  if (!r.ok) throw new Error(`Couldn't read the signature (${r.status})`);
  const text = (await r.text()).trim();
  cache.sigs.set(asset.id, text);
  return text;
}

// GitHub answers an asset download with a redirect to a short-lived storage
// link. Follow it ourselves so the GitHub token is never sent anywhere else.
async function download(assetId) {
  const first = await gh(`/repos/${cfg().repo}/releases/assets/${assetId}`, 'application/octet-stream', { redirect: 'manual' });
  if (first.status >= 300 && first.status < 400 && first.headers.get('location')) {
    return fetch(first.headers.get('location'));
  }
  return first;
}

export async function updateFeed(req, res) {
  if (!updatesConfigured()) return res.status(204).end();
  const { target, current } = req.params;
  if (target !== 'windows') return res.status(204).end();
  try {
    const rel = await latestRelease();
    if (!rel || rel.draft || rel.prerelease) return res.status(204).end();
    const version = String(rel.tag_name || '').replace(/^v/i, '');
    if (!/^\d+\.\d+\.\d+/.test(version) || compareVersions(version, current) <= 0) return res.status(204).end();
    const pick = pickAsset(rel.assets, req.query.bundle);
    if (!pick) return res.status(204).end();
    const signature = await assetText(pick.sig);
    res.set('Cache-Control', 'no-store').json({
      version,
      notes: rel.body || '',
      pub_date: rel.published_at || undefined,
      url: `https://${req.get('host')}/api/dashboard/updates/download/${pick.main.id}`,
      signature,
    });
  } catch (e) {
    console.warn('[updates] feed failed:', e.message);
    res.status(502).json({ error: "Couldn't check for updates right now." });
  }
}

export async function updateDownload(req, res) {
  if (!updatesConfigured()) return res.status(404).json({ error: 'Not found' });
  try {
    const rel = await latestRelease();
    const asset = rel && (rel.assets || []).find((a) => String(a.id) === String(req.params.assetId));
    // Only installers of the current release can be downloaded through here.
    if (!asset || !/(\.msi|-setup\.exe)$/i.test(asset.name)) return res.status(404).json({ error: 'Not found' });
    const r = await download(asset.id);
    if (!r.ok || !r.body) return res.status(502).json({ error: 'Download failed' });
    res.set('Content-Type', 'application/octet-stream');
    res.set('Content-Disposition', `attachment; filename="${asset.name.replace(/"/g, '')}"`);
    if (r.headers.get('content-length')) res.set('Content-Length', r.headers.get('content-length'));
    const reader = r.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) await new Promise((ok) => res.once('drain', ok));
    }
    res.end();
  } catch (e) {
    console.warn('[updates] download failed:', e.message);
    if (!res.headersSent) res.status(502).json({ error: 'Download failed' }); else res.end();
  }
}
