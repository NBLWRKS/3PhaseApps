// Editing Customer Portal lines in place (change order and invoice tabs).
//
// Lines edited or added here are marked `edited`; the next workbook upload
// replaces the whole portal, edits included (its preview warns about them).
//
// Totals: a total row is recalculated after an edit, but only in the money and
// number columns where it was the sum of the lines above it, either back to
// the previous total row (a subtotal) or all of them (a grand total). A total
// that meant something else in the workbook is left as it was.

const summable = (kind) => kind === 'currency' || kind === 'number';
const near = (a, b) => Math.abs(a - b) < 0.005;
const cents = (n) => Math.round(n * 100) / 100;

function sumAbove(rows, ri, ci, segment) {
  let s = 0;
  for (let j = ri - 1; j >= 0; j--) {
    if (rows[j].total) { if (segment) break; continue; }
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
  const rules = new Map(); // total row -> [[column, segment?]]
  rows.forEach((r, ri) => {
    if (!r.total) return;
    const list = [];
    section.columns.forEach((c, ci) => {
      const v = r.cells[ci];
      if (!summable(c.kind) || typeof v !== 'number') return;
      if (near(v, sumAbove(rows, ri, ci, true))) list.push([ci, true]);
      else if (near(v, sumAbove(rows, ri, ci, false))) list.push([ci, false]);
    });
    if (list.length) rules.set(r, list);
  });
  change(rows);
  rows.forEach((r, ri) => {
    for (const [ci, segment] of rules.get(r) || []) r.cells[ci] = sumAbove(rows, ri, ci, segment);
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
