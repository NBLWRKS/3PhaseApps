// Editing Customer Portal lines in place (change order and invoice tabs).
//
// Lines edited or added here are marked `edited`; the next workbook upload
// replaces the whole portal, edits included (its preview warns about them).
//
// Totals: a total row is recalculated after an edit, but only in the money and
// number columns where it was one of these sums of the lines above it:
//   - one scope's lines, when the total names that scope, e.g. "Total EI
//     pending" = SUMIF(Scope = "EI") on Pending COs;
//   - the lines back to the previous total row (a subtotal);
//   - all of them (a grand total), e.g. "Total pending" or the Invoicing
//     Packet total.
// A total that meant something else in the workbook (e.g. a hand-picked set of
// lines, or 85% of another total) is left as it was.

const summable = (kind) => kind === 'currency' || kind === 'number';
const near = (a, b) => Math.abs(a - b) < 0.005;
const cents = (n) => Math.round(n * 100) / 100;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// mode: 'segment' (back to the previous total), 'all', or 'scope' (all lines
// whose scope column is `scope`).
function sumAbove(rows, ri, ci, mode, scopeCi, scope) {
  let s = 0;
  for (let j = ri - 1; j >= 0; j--) {
    if (rows[j].total) { if (mode === 'segment') break; continue; }
    if (mode === 'scope' && String(rows[j].cells[scopeCi] ?? '').trim() !== scope) continue;
    const v = rows[j].cells[ci];
    if (typeof v === 'number') s += v;
  }
  return cents(s);
}

// Apply change(rows) to a copy of the section's rows (each row's cells padded
// to the column count), then recalculate the totals that were sums. Returns
// the new section; the original is untouched.
export function editSection(section, change) {
  const n = section.columns.length;
  const rows = section.rows.map((r) => ({ ...r, cells: Array.from({ length: n }, (_, i) => r.cells[i] ?? null) }));
  const scopeCi = section.columns.findIndex((c) => /^scope$/i.test(c.label || ''));
  const scopes = scopeCi < 0 ? [] : [...new Set(rows.filter((r) => !r.total).map((r) => String(r.cells[scopeCi] ?? '').trim()).filter(Boolean))];
  const rules = new Map(); // total row -> [[column, mode, scope]]
  rows.forEach((r, ri) => {
    if (!r.total) return;
    // The scope this total row names in its text, if exactly one.
    const text = r.cells.filter((v) => typeof v === 'string').join(' ');
    const named = scopes.filter((sc) => new RegExp(`(^|[^A-Za-z0-9])${escapeRe(sc)}([^A-Za-z0-9]|$)`).test(text));
    const scope = named.length === 1 ? named[0] : null;
    const list = [];
    section.columns.forEach((c, ci) => {
      const v = r.cells[ci];
      if (!summable(c.kind) || typeof v !== 'number') return;
      if (scope && near(v, sumAbove(rows, ri, ci, 'scope', scopeCi, scope))) list.push([ci, 'scope', scope]);
      else if (near(v, sumAbove(rows, ri, ci, 'segment'))) list.push([ci, 'segment']);
      else if (near(v, sumAbove(rows, ri, ci, 'all'))) list.push([ci, 'all']);
    });
    if (list.length) rules.set(r, list);
  });
  change(rows);
  rows.forEach((r, ri) => {
    for (const [ci, mode, scope] of rules.get(r) || []) r.cells[ci] = sumAbove(rows, ri, ci, mode, scopeCi, scope);
  });
  return { ...section, rows };
}

// Where a new line goes: right after the last line, so above a trailing total.
export function newLineIndex(rows) {
  for (let j = rows.length - 1; j >= 0; j--) if (!rows[j].total) return j + 1;
  return 0;
}

// ---- form values (strings) <-> stored cells ----
export function toInput(v, kind) {
  if (v == null) return '';
  if (kind === 'percent' && typeof v === 'number') return String(Math.round(v * 100 * 10000) / 10000);
  return String(v);
}

// Returns { value } or { error }. Empty input clears the cell.
export function fromInput(s, kind) {
  const t = String(s ?? '').trim();
  if (!t) return { value: null };
  if (kind === 'currency' || kind === 'number' || kind === 'percent') {
    // Accept what people type or paste: $1,250.00, (1,250.00) for a credit, 12%.
    let u = t.replace(/[$,%\s]/g, '');
    const paren = /^\(.*\)$/.test(u);
    if (paren) u = u.slice(1, -1);
    const n = u === '' ? NaN : Number(u);
    if (!Number.isFinite(n)) return { error: 'must be a number' };
    const v = paren ? -n : n;
    return { value: kind === 'percent' ? v / 100 : kind === 'currency' ? cents(v) : v };
  }
  // Dates come from a date picker as YYYY-MM-DD. A date column can also hold
  // text from the workbook (e.g. "TBD"); that is edited, and kept, as text.
  return { value: t.slice(0, 2000) };
}
