import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { ArrowLeft, Building2, FileSpreadsheet, Loader2, LogOut, KeyRound, UserX, UserPlus, Copy, Pencil, Trash2, FileText, FilePlus2, Download, Upload, Plus, CheckCircle2 } from 'lucide-react';
import { toast } from 'sonner';
import { base44 } from '@/api/base44Client';
import { useAuth } from '@/lib/AuthContext';
import { readXlsx } from '@/lib/xlsxRead';
import { sheetsToSections, formatCell, alignRight } from '@/lib/portalSections';
import { editSection, newLineIndex, toInput, fromInput } from '@/lib/portalEdit';
import AppSwitcher from '@/components/layout/AppSwitcher';
import logo from '@/assets/logo.jpg';
import usePortalLight from '@/lib/usePortalLight';
import PdfViewer from '@/components/portal/PdfViewer';
import { Sheet, SheetContent, SheetTitle, SheetDescription } from '@/components/ui/sheet';

const fmtDate = (iso) => { try { return new Date(iso).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }); } catch { return ''; } };

// Readable temporary password: no 0/O/1/l/I look-alikes, 12 characters.
function generatePassword() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const buf = new Uint32Array(12);
  crypto.getRandomValues(buf);
  return Array.from(buf, (n) => chars[n % chars.length]).join('');
}
const copy = async (t) => { try { await navigator.clipboard.writeText(t); toast.success('Copied'); } catch { /* selectable on screen */ } };

// Tables whose lines can each have a PDF:
//   - change orders (e.g. "Pending COs", "Approved COs"): the change order;
//   - invoices (e.g. "Invoicing Packet", "Invoices"): the invoice.
// A line is identified across workbook re-uploads by table + scope + a number
// that stays put: the CO number (Approved) or change order name (Pending), or
// the invoice number, falling back to the # column. E.g. "Approved COs|EI|CO4",
// "Invoicing Packet|MI|1476". The tab's title decides first, so the Invoicing
// Packet (whose lines include COs) is treated as invoices.
const PDF_KINDS = {
  co: { noun: 'change order' },
  invoice: { noun: 'invoice' },
};
const kindFromText = (t) => (/invoic/i.test(t) ? 'invoice' : /\bCOs?\b|change order/i.test(t) ? 'co' : null);
const pdfSectionKind = (s) => kindFromText(s.title || '') || kindFromText(s.subtitle || '');
// Lines anyone with a portal login can approve: invoices and Pending COs (not
// Approved COs). Must match approvableKey in server/src/routes.portal.js.
const approvable = (s) => {
  const k = pdfSectionKind(s);
  return k === 'invoice' || (k === 'co' && /pending/i.test(`${s.title} ${s.subtitle || ''}`));
};
const approvedText = (a) => `Approved by ${a.approved_name || 'a portal user'} on ${fmtDate(a.approved_date)}`;
// Columns whose edits don't undo an approval (notes, not what was approved).
const isNoteColumn = (c) => /status|notes?|comments?/i.test(c.label || '');
// pdfLine(section) -> (row, rowIndex) -> { key, label, detail, noun } for every
// line that isn't a total. key is null when the line has nothing to identify
// it (it can be edited, but can't have a PDF until it does). The returned
// function's idLabel names the column(s) that identify a line, if any exist.
function pdfLine(section) {
  const kind = pdfSectionKind(section);
  if (!kind) return null;
  const { noun } = PDF_KINDS[kind];
  const at = (re) => section.columns.findIndex((c) => re.test(c.label || ''));
  const iScope = at(/^scope$/i), iNo = at(/^#$/), iDesc = at(/description/i);
  const iCo = at(/^co\s*#$/i), iName = at(/^change order$/i);
  const iInv = at(/^(invoice|inv\.?)\s*(#|no\.?|num(ber)?)?$/i);
  const cell = (r, i) => (i >= 0 && r.cells[i] != null ? String(r.cells[i]).trim() : '');
  const fn = (r, ri) => {
    if (r.total) return null;
    const scope = cell(r, iScope);
    let id, label;
    if (kind === 'invoice') {
      id = cell(r, iInv) || cell(r, iNo);
      label = id ? [scope, `Invoice ${cell(r, iInv) || `#${cell(r, iNo)}`}`].filter(Boolean).join(' ') : '';
    } else {
      id = cell(r, iCo) || cell(r, iName) || cell(r, iNo);
      label = id ? [scope, cell(r, iCo) || (cell(r, iNo) && `#${cell(r, iNo)}`), cell(r, iName)].filter(Boolean).join(' ') || id : '';
    }
    return {
      key: id ? `${section.title}|${scope}|${id}`.slice(0, 300) : null,
      label: label || `${section.title} line ${ri + 1}`,
      detail: cell(r, iDesc), noun,
    };
  };
  const named = (...idx) => idx.filter((i) => i >= 0).map((i) => `"${section.columns[i].label}"`);
  const ids = kind === 'invoice' ? named(iInv, iNo) : named(iCo, iName, iNo);
  fn.idLabel = ids.length ? ids.join(' or ') : null;
  return fn;
}

// One table from the workbook, always shown in full with no sideways scrolling.
// It's drawn as a table when every column fits the space available (wide
// tables use a more compact size); if it doesn't fit, e.g. on a phone or a
// 16-column sheet on a laptop, each row becomes a card of label/value pairs.
// The table stays laid out (hidden) so the check re-runs as the window resizes.
function SectionTable({ section, sectionIndex, pdfs, approvals, canEdit, onOpenLine }) {
  const { columns, rows } = section;
  const lineOf = onOpenLine ? pdfLine(section) : null;
  const canApprove = approvable(section);
  // A line opens when it has a PDF, when it can be approved, or for editors
  // (to edit it or attach a PDF).
  const lineFor = (r, ri) => {
    const l = lineOf && lineOf(r, ri);
    if (!l) return null;
    const pdf = (l.key && pdfs?.[l.key]) || undefined;
    const approval = (l.key && approvals?.[l.key]) || undefined;
    const can = canApprove && !!l.key;
    return pdf || canEdit || can ? { ...l, pdf, approval, canApprove: can, si: sectionIndex, ri } : null;
  };
  // What clicking a line does: view its PDF; for editors, attach one, or just
  // edit the line when it has no number yet (so it can't have a PDF); for
  // customers on a line without a PDF, approve it.
  const action = (l) => (l.pdf ? `View ${l.noun} PDF`
    : canEdit ? (l.key ? 'Edit line or attach a PDF' : 'Edit line')
      : l.approval ? 'View approval' : `Review and approve this ${l.noun}`);
  const approvedMark = (l) => (
    <span className="inline-flex align-middle text-emerald-600" title={approvedText(l.approval)}>
      <CheckCircle2 className="w-4 h-4" aria-hidden="true" /><span className="sr-only">{approvedText(l.approval)}</span>
    </span>
  );
  const icon = (l) => (
    <button type="button" onClick={(e) => { e.stopPropagation(); onOpenLine(l); }}
      aria-label={`${action(l)}: ${l.label}`} title={action(l)}
      className={`inline-flex align-middle p-0.5 rounded ${l.pdf ? 'text-primary hover:bg-primary/10' : 'text-muted-foreground/60 hover:text-foreground'}`}>
      {l.pdf ? <FileText className="w-4 h-4" aria-hidden="true" /> : l.key ? <FilePlus2 className="w-4 h-4" aria-hidden="true" /> : <Pencil className="w-4 h-4" aria-hidden="true" />}
    </button>
  );
  const wrapRef = useRef(null);
  const tableRef = useRef(null);
  const [fits, setFits] = useState(true);
  useLayoutEffect(() => {
    const check = () => {
      const w = wrapRef.current, t = tableRef.current;
      if (w && t) setFits(t.offsetWidth <= w.clientWidth + 1);
    };
    check();
    const ro = new ResizeObserver(check);
    if (wrapRef.current) ro.observe(wrapRef.current);
    return () => ro.disconnect();
  }, [section]);
  const compact = columns.length >= 12;
  const longest = columns.map((_, ci) => Math.max(0, ...rows.map((r) => String(r.cells[ci] ?? '').length)));
  const filled = (r) => columns.map((c, ci) => ({ c, v: formatCell(r.cells[ci], c.kind) })).filter((x) => x.v !== '');
  const pad = compact ? 'px-1.5' : 'px-2.5';
  return (
    <div ref={wrapRef} className="relative">
      <div className={fits ? 'rounded-xl border border-border bg-card' : 'absolute inset-x-0 top-0 h-0 overflow-hidden invisible'} aria-hidden={!fits}>
        <table ref={tableRef} className={`w-full tabular-nums border-collapse ${compact ? 'text-[11px] xl:text-xs' : 'text-xs xl:text-sm'}`}>
          <thead>
            <tr className="text-muted-foreground">
              {columns.map((c, i) => (
                <th key={i} scope="col" className={`${pad} py-2 font-semibold border-b border-border align-bottom leading-tight ${alignRight(c.kind) ? 'text-right' : 'text-left'}`}
                  style={c.kind === 'text' && longest[i] > 40 ? { minWidth: compact ? '8rem' : '11rem' } : undefined}>{c.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r, ri) => {
              const l = lineFor(r, ri);
              return (
                <tr key={ri} onClick={l ? () => onOpenLine(l) : undefined}
                  className={`${r.total ? 'font-semibold bg-secondary' : l?.approval ? 'bg-emerald-100 dark:bg-emerald-950/50' : 'even:bg-secondary/40'} ${l ? (l.approval ? 'cursor-pointer hover:bg-emerald-200/70 dark:hover:bg-emerald-900/50' : 'cursor-pointer hover:bg-primary/5') : ''}`}>
                  {columns.map((c, ci) => (
                    <td key={ci} className={`${pad} py-1.5 border-b border-border/70 align-top break-words ${alignRight(c.kind) ? 'text-right whitespace-nowrap' : 'text-left whitespace-pre-line'}`}>
                      {ci === 0 && l
                        ? <span className="inline-flex items-center gap-0.5 whitespace-nowrap">{(l.pdf || canEdit) && icon(l)}{l.approval && approvedMark(l)}{formatCell(r.cells[ci], c.kind)}</span>
                        : formatCell(r.cells[ci], c.kind)}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {!fits && (
        <ul className="grid gap-2.5 md:grid-cols-2 2xl:grid-cols-3">
          {rows.map((r, ri) => {
            const items = filled(r);
            if (!items.length) return null;
            const l = lineFor(r, ri);
            return (
              <li key={ri} onClick={l ? () => onOpenLine(l) : undefined}
                className={`rounded-xl border p-3 ${r.total ? 'border-primary/40 bg-secondary font-semibold' : l?.approval ? 'border-emerald-500/60 bg-emerald-50 dark:bg-emerald-950/40' : 'border-border bg-card'} ${l ? 'cursor-pointer hover:border-primary/50' : ''}`}>
                {l && (
                  <div className="mb-2 -mt-0.5 flex items-center gap-1 text-xs font-medium flex-wrap">
                    {(l.pdf || canEdit) && icon(l)}<span className={l.pdf ? 'text-primary' : 'text-muted-foreground'}>{action(l)}</span>
                    {l.approval && <span className="basis-full flex items-center gap-1 text-emerald-700 dark:text-emerald-400"><CheckCircle2 className="w-4 h-4" aria-hidden="true" /> {approvedText(l.approval)}</span>}
                  </div>
                )}
                <dl className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-x-3 gap-y-1 text-sm">
                  {items.map(({ c, v }, k) => (
                    <React.Fragment key={k}>
                      <dt className="text-muted-foreground text-xs pt-0.5">{c.label || '—'}</dt>
                      <dd className={`min-w-0 break-words whitespace-pre-line ${alignRight(c.kind) ? 'tabular-nums' : ''}`}>{v}</dd>
                    </React.Fragment>
                  ))}
                </dl>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function Sections({ sections, pdfs, approvals, canEdit, onOpenLine, onAddLine }) {
  const [tab, setTab] = useState(0);
  const i = Math.min(tab, sections.length - 1);
  const s = sections[i];
  return (
    <div className="space-y-4">
      <div role="tablist" aria-label="Project sections" className="flex flex-wrap gap-1.5">
        {sections.map((x, k) => (
          <button key={k} role="tab" aria-selected={k === i} aria-controls={`portal-panel-${k}`} id={`portal-tab-${k}`} onClick={() => setTab(k)}
            className={`px-3.5 py-2 rounded-lg text-sm font-medium whitespace-nowrap transition ${k === i ? 'bg-primary text-primary-foreground' : 'border border-border bg-card text-muted-foreground hover:text-foreground hover:bg-secondary'}`}>
            {x.title}
          </button>
        ))}
      </div>
      <section role="tabpanel" id={`portal-panel-${i}`} aria-labelledby={`portal-tab-${i}`} className="space-y-2">
        {s.subtitle && <h2 className="text-base font-semibold">{s.subtitle}</h2>}
        {onOpenLine && pdfSectionKind(s) && ((pdfs && Object.keys(pdfs).some((k) => k.startsWith(`${s.title}|`))) || canEdit || approvable(s)) && (() => {
          const noun = PDF_KINDS[pdfSectionKind(s)].noun;
          return (
            <p className="text-xs text-muted-foreground">
              {canEdit ? `Click a line to edit it, or to view or attach its ${noun} PDF.`
                : approvable(s) ? `Click a line to review and approve the ${noun}, or to view its PDF (document icon). Approved lines are green.`
                  : `Click a line with a document icon to view the ${noun} PDF.`}
            </p>
          );
        })()}
        <SectionTable section={s} sectionIndex={i} pdfs={pdfs} approvals={approvals} canEdit={canEdit} onOpenLine={onOpenLine} />
        {canEdit && onAddLine && pdfSectionKind(s) && (
          <button type="button" onClick={() => onAddLine(i)}
            className="flex items-center gap-1.5 px-3 py-2 rounded-lg border border-dashed border-border text-sm text-muted-foreground hover:text-foreground hover:bg-secondary">
            <Plus className="w-4 h-4" aria-hidden="true" /> Add {PDF_KINDS[pdfSectionKind(s)].noun}
          </button>
        )}
      </section>
    </div>
  );
}

// Panel for one line of a change order or invoice tab: shows its PDF. Editors
// can attach, replace or remove the PDF, edit or delete the line, and fill in
// a new line (line.isNew) added with the tab's Add button.
function CoPdfPanel({ portal, line, section, userId, onClose, onChanged, onSaveLine, onDeleteLine, onApprove, onUnapprove }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const inputRef = useRef(null);
  const pdf = line?.pdf;
  useEffect(() => {
    setData(null); setError('');
    if (!pdf) return undefined;
    let cancelled = false;
    base44.portal.fetchCoPdf(portal.id, pdf.id).then((d) => { if (!cancelled) setData(d); }).catch((err) => { if (!cancelled) setError(err.message); });
    return () => { cancelled = true; };
  }, [portal.id, pdf]);
  const download = () => {
    if (!data) return;
    const url = URL.createObjectURL(new Blob([data], { type: 'application/pdf' }));
    const a = document.createElement('a'); a.href = url; a.download = pdf.name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  };
  const upload = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!/\.pdf$/i.test(file.name)) { toast.error('Choose a PDF file.'); return; }
    if (file.size > 50 * 1024 * 1024) { toast.error('That PDF is over 50 MB.'); return; }
    setBusy(true);
    try { const saved = await base44.portal.uploadCoPdf(portal.id, line.key, file); toast.success('PDF attached'); onChanged(line, saved); }
    catch (err) { toast.error(err.message || 'Upload failed'); }
    setBusy(false);
  };
  const remove = async () => {
    if (!confirm(`Remove the PDF from ${line.label}? Customers will no longer see it.`)) return;
    try { await base44.portal.deleteCoPdf(portal.id, pdf.id); toast.success('PDF removed'); onChanged(line, null); }
    catch (err) { toast.error(err.message || 'Couldn\'t remove the PDF'); }
  };
  const [editing, setEditing] = useState(false);
  useEffect(() => { setEditing(!!line?.edit); }, [line]);
  const deleteLine = async () => {
    if (!confirm(`Delete ${line.label}?${pdf ? ' Its PDF will be removed too.' : ''} Customers will no longer see it.`)) return;
    try { await onDeleteLine(line); toast.success('Line deleted'); }
    catch (err) { if (!err.shown) toast.error(err.message || 'Couldn\'t delete the line'); }
  };
  const [approving, setApproving] = useState(false);
  const approve = async () => {
    if (!confirm(`Approve ${line.label}? Your name and today's date will be recorded on this line.`)) return;
    setApproving(true);
    try { await onApprove(line); toast.success('Approved'); }
    catch (err) { toast.error(err.message || 'Couldn\'t approve'); }
    setApproving(false);
  };
  const unapprove = async () => {
    if (!confirm(`Undo the approval of ${line.label}?`)) return;
    setApproving(true);
    try { await onUnapprove(line); toast.success('Approval undone'); }
    catch (err) { toast.error(err.message || 'Couldn\'t undo the approval'); }
    setApproving(false);
  };
  const approval = line?.approval;
  const canUndo = approval && (approval.approved_by === userId || portal.can_edit);
  const idLabel = section ? pdfLine(section)?.idLabel : null;
  const btn = 'flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border text-sm hover:bg-secondary disabled:opacity-50';
  return (
    <Sheet open={!!line} onOpenChange={(o) => { if (!o) onClose(); }}>
      <SheetContent side="right" className="w-full sm:max-w-4xl overflow-y-auto p-4 sm:p-6">
        <SheetTitle className="pr-8 leading-snug">{line?.label}</SheetTitle>
        <SheetDescription className={line?.detail ? 'line-clamp-3' : 'sr-only'}>{line?.detail || `${line?.noun === 'invoice' ? 'Invoice' : 'Change order'} PDF`}</SheetDescription>
        {line && (
          <div className="mt-4 space-y-3">
            {!line.isNew && line.canApprove && (approval ? (
              <div role="status" className="flex items-center gap-2 flex-wrap rounded-xl border border-emerald-500/60 bg-emerald-50 dark:bg-emerald-950/40 px-3 py-2 text-sm">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" aria-hidden="true" />
                <span className="font-medium">{approvedText(approval)}</span>
                {canUndo && <button type="button" onClick={unapprove} disabled={approving} className="ml-auto text-xs text-muted-foreground underline hover:text-foreground disabled:opacity-50">Undo approval</button>}
              </div>
            ) : (
              <button type="button" onClick={approve} disabled={approving}
                className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-emerald-600 text-white text-sm font-semibold hover:bg-emerald-700 disabled:opacity-50">
                {approving ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <CheckCircle2 className="w-4 h-4" aria-hidden="true" />} Approve {line.noun}
              </button>
            ))}
            {!line.isNew && (
              <div className="flex items-center gap-2 flex-wrap">
                {pdf && <button type="button" onClick={download} disabled={!data} className={btn}><Download className="w-4 h-4" aria-hidden="true" /> Download</button>}
                {portal.can_edit && line.key && (
                  <>
                    <input ref={inputRef} type="file" accept=".pdf,application/pdf" onChange={upload} className="hidden" />
                    <button type="button" onClick={() => inputRef.current?.click()} disabled={busy}
                      className={pdf || editing ? btn : 'flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50'}>
                      {busy ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Upload className="w-4 h-4" aria-hidden="true" />} {pdf ? 'Replace PDF' : 'Attach PDF'}
                    </button>
                    {pdf && <button type="button" onClick={remove} className={`${btn} text-destructive`}><Trash2 className="w-4 h-4" aria-hidden="true" /> Remove PDF</button>}
                  </>
                )}
                {portal.can_edit && section && !editing && (
                  <button type="button" onClick={() => setEditing(true)} className={btn}><Pencil className="w-4 h-4" aria-hidden="true" /> Edit line</button>
                )}
                {pdf && <span className="text-xs text-muted-foreground">{pdf.name} · added {fmtDate(pdf.uploaded_date)}</span>}
              </div>
            )}
            {portal.can_edit && section && editing && (
              <LineForm key={`${line.si}-${line.ri}-${!!line.isNew}`} section={section} noun={line.noun}
                cells={line.isNew ? null : section.rows[line.ri]?.cells} isNew={!!line.isNew}
                onSave={(cells) => onSaveLine(line, cells)}
                onCancel={() => (line.isNew ? onClose() : setEditing(false))}
                onDelete={deleteLine} />
            )}
            {line.isNew ? null : !line.key ? (
              portal.can_edit && <p className="text-sm text-muted-foreground">{idLabel ? `Fill in ${idLabel} to attach a PDF to this line.` : 'This tab has no number column to identify lines, so its lines can\'t have PDFs.'}</p>
            ) : !pdf ? (!editing && (
              <div className="text-center py-14 rounded-2xl border border-dashed border-border text-sm text-muted-foreground">
                No PDF attached to this {line.noun || 'change order'} yet.{portal.can_edit ? ' Attach one and customers will see it when they click this line.' : ''}
              </div>
            )) : error ? <p className="text-sm text-destructive py-8 text-center">{error}</p>
              : !data ? <div className="flex items-center justify-center gap-2 py-16 text-muted-foreground"><Loader2 className="w-5 h-5 animate-spin" /> Loading…</div>
                : <PdfViewer data={data} title={pdf.name} />}
          </div>
        )}
      </SheetContent>
    </Sheet>
  );
}

// Editors: one field per column of the line, typed by the column's kind.
// Money and number fields accept what people type or paste ($1,250.00, or
// (1,250.00) for a credit); a date column uses a date picker unless the
// workbook put text there (e.g. "TBD"), which stays a text field.
function LineForm({ section, noun, cells, isNew, onSave, onCancel, onDelete }) {
  const { columns } = section;
  const [values, setValues] = useState(() => columns.map((c, ci) => toInput(cells?.[ci], c.kind)));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const isLong = (c, ci) => c.kind === 'text'
    && (/description|notes?|comments?|scope of work/i.test(c.label || '') || section.rows.some((r) => String(r.cells[ci] ?? '').length > 60));
  const submit = async (e) => {
    e.preventDefault();
    const out = [], bad = [];
    columns.forEach((c, ci) => {
      const r = fromInput(values[ci], c.kind);
      if (r.error) bad.push(`${c.label || `Column ${ci + 1}`} ${r.error}`);
      out.push(r.value ?? null);
    });
    if (bad.length) { setError(`${bad.join('. ')}.`); return; }
    if (out.every((v) => v == null)) { setError('Fill in at least one field.'); return; }
    setBusy(true); setError('');
    try { await onSave(out); } catch (err) { setError(err.message || 'Couldn\'t save'); }
    setBusy(false);
  };
  const field = 'w-full mt-1 px-3 py-2 rounded-lg border border-border bg-background text-sm outline-none focus:border-primary';
  return (
    <form onSubmit={submit} className="rounded-2xl border border-border bg-card p-4 space-y-3">
      <h3 className="text-sm font-semibold">{isNew ? `New ${noun}` : 'Edit line'}</h3>
      <div className="grid gap-3 sm:grid-cols-2">
        {columns.map((c, ci) => {
          const fid = `line-field-${ci}`;
          const v = values[ci];
          const set = (e) => { const x = e.target.value; setValues((all) => all.map((y, k) => (k === ci ? x : y))); };
          const long = isLong(c, ci);
          return (
            <div key={ci} className={long ? 'sm:col-span-2' : ''}>
              <label htmlFor={fid} className="text-xs font-medium">{c.label || `Column ${ci + 1}`}{c.kind === 'percent' ? ' (%)' : ''}</label>
              {long ? <textarea id={fid} rows={3} value={v} onChange={set} className={field} />
                : c.kind === 'date' && (v === '' || /^\d{4}-\d{2}-\d{2}$/.test(v)) ? <input id={fid} type="date" value={v} onChange={set} className={field} />
                  : alignRight(c.kind) ? <input id={fid} type="text" inputMode="decimal" value={v} onChange={set} placeholder={c.kind === 'currency' ? '$0.00' : ''} className={`${field} text-right tabular-nums`} />
                    : <input id={fid} type="text" value={v} onChange={set} className={field} />}
            </div>
          );
        })}
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <div className="flex items-center gap-2 flex-wrap">
        <button type="submit" disabled={busy} className="flex items-center gap-2 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50">
          {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} {isNew ? `Add ${noun}` : 'Save line'}
        </button>
        <button type="button" onClick={onCancel} className="px-4 py-2 rounded-lg border border-border text-sm hover:bg-secondary">Cancel</button>
        {!isNew && <button type="button" onClick={onDelete} className="ml-auto flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border text-sm text-destructive hover:bg-secondary"><Trash2 className="w-4 h-4" aria-hidden="true" /> Delete line</button>}
      </div>
      <p className="text-xs text-muted-foreground">Customers see changes as soon as they're saved. Totals update to match. Uploading a newer workbook replaces lines edited here.</p>
    </form>
  );
}

// Editors: replace the portal's content with a newer copy of the workbook.
function WorkbookUpload({ portal, onSaved }) {
  const inputRef = useRef(null);
  const [preview, setPreview] = useState(null); // { file, sections }
  const [busy, setBusy] = useState(false);
  // Lines edited or added in the portal, which a new workbook replaces.
  const editedBy = portal.sections.map((s) => [s.title, s.rows.filter((r) => r.edited).length]).filter(([, n]) => n);
  const edited = editedBy.reduce((n, [, k]) => n + k, 0);
  const editedTabs = editedBy.map(([t, n]) => `${t}: ${n}`).join(', ');
  const pick = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!/\.xlsx$/i.test(file.name)) { toast.error('Choose an .xlsx file (in Excel: File › Save As › Excel Workbook).'); return; }
    setBusy(true);
    try {
      const sections = sheetsToSections(await readXlsx(await file.arrayBuffer()));
      if (!sections.length) toast.error('No tables found in that workbook.');
      else setPreview({ file: file.name, sections });
    } catch (err) { toast.error(err.message || 'Couldn\'t read that workbook'); }
    setBusy(false);
  };
  const publish = async () => {
    setBusy(true);
    try {
      await base44.portal.update(portal.id, { sections: preview.sections, source_file: preview.file });
      toast.success('Portal updated');
      setPreview(null);
      onSaved();
    } catch (err) { toast.error(err.message || 'Couldn\'t update the portal'); }
    setBusy(false);
  };
  return (
    <div className="rounded-2xl border border-border bg-card p-4 space-y-3">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h2 className="text-sm font-semibold flex items-center gap-1.5"><FileSpreadsheet className="w-4 h-4" aria-hidden="true" /> Project workbook</h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            {portal.source_file ? <>Showing <span className="text-foreground">{portal.source_file}</span>, updated {fmtDate(portal.updated_date)}{portal.updated_by ? ` by ${portal.updated_by}` : ''}.</> : 'No workbook uploaded yet.'}
            {' '}Upload a newer copy to replace what customers see; each sheet becomes a tab.
          </p>
        </div>
        <input ref={inputRef} type="file" accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={pick} className="hidden" id="portal-workbook" />
        <button type="button" onClick={() => inputRef.current?.click()} disabled={busy}
          className="flex items-center gap-2 px-3.5 py-2 rounded-lg border border-border text-sm hover:bg-secondary disabled:opacity-50">
          {busy && !preview ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <FileSpreadsheet className="w-4 h-4" aria-hidden="true" />} Upload .xlsx
        </button>
      </div>
      {preview && (
        <div className="rounded-xl border border-primary/50 bg-primary/5 p-3 space-y-3">
          <p className="text-sm"><span className="font-semibold">{preview.file}</span>: {preview.sections.length} tab{preview.sections.length === 1 ? '' : 's'} — {preview.sections.map((s) => `${s.title} (${s.rows.length} rows)`).join(', ')}. Check the preview below, then publish.</p>
          {edited > 0 && (
            <p role="alert" className="text-sm font-medium text-destructive">
              {edited} line{edited === 1 ? ' was' : 's were'} edited or added in the portal ({editedTabs}). Publishing replaces {edited === 1 ? 'it' : 'them'} with the workbook. Attached PDFs stay with lines whose number is also in the workbook.
            </p>
          )}
          <Sections sections={preview.sections} />
          <div className="flex gap-2 justify-end">
            <button type="button" onClick={() => setPreview(null)} className="px-4 py-2 rounded-lg border border-border text-sm hover:bg-secondary">Cancel</button>
            <button type="button" onClick={publish} disabled={busy} className="flex items-center gap-2 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50">
              {busy && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />} Publish to customers
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// Admins: the customer logins that can see this portal.
function CustomerLogins({ portal }) {
  const [logins, setLogins] = useState(null);
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [shown, setShown] = useState(null); // { email, password } — shown once
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => base44.portal.listLogins(portal.id).then(setLogins).catch(() => setLogins([])), [portal.id]);
  useEffect(() => { load(); }, [load]);

  const add = async (e) => {
    e.preventDefault();
    const password = generatePassword();
    setBusy(true);
    try {
      await base44.portal.addLogin(portal.id, { email: email.trim(), full_name: fullName.trim(), password });
      setShown({ email: email.trim().toLowerCase(), password, created: true });
      setEmail(''); setFullName(''); load();
    } catch (err) { toast.error(err.message || 'Couldn\'t add the login'); }
    setBusy(false);
  };
  const reset = async (u) => {
    if (!confirm(`Set a new password for ${u.email}? They'll be signed out everywhere.`)) return;
    const password = generatePassword();
    try { await base44.portal.resetLogin(portal.id, u.id, password); setShown({ email: u.email, password }); }
    catch (err) { toast.error(err.message || 'Couldn\'t reset the password'); }
  };
  const remove = async (u) => {
    if (!confirm(`Remove ${u.email}? They'll lose access to this portal immediately.`)) return;
    try { await base44.portal.removeLogin(portal.id, u.id); toast.success('Login removed'); load(); }
    catch (err) { toast.error(err.message || 'Couldn\'t remove the login'); }
  };
  const portalUrl = `${window.location.origin}/portal/login`;

  return (
    <div className="rounded-2xl border border-border bg-card p-4 space-y-3">
      <div>
        <h2 className="text-sm font-semibold flex items-center gap-1.5"><KeyRound className="w-4 h-4" aria-hidden="true" /> Customer logins</h2>
        <p className="text-xs text-muted-foreground mt-0.5">People outside the company who can view this portal (read-only, nothing else in 3PhaseApps). They sign in at <span className="text-foreground select-all">{portalUrl}</span>.</p>
      </div>
      {shown && (
        <div role="status" className="rounded-xl border border-primary/50 bg-primary/5 p-3 space-y-2 text-sm">
          <p className="font-medium">{shown.created ? 'Login created' : 'Password reset'} for {shown.email}. Send them this password privately; it won't be shown again.</p>
          <div className="flex flex-wrap items-center gap-2">
            <code className="px-3 py-1.5 rounded-md bg-background border border-border font-mono select-all">{shown.password}</code>
            <button type="button" onClick={() => copy(shown.password)} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs hover:bg-secondary"><Copy className="w-3.5 h-3.5" aria-hidden="true" /> Copy</button>
            <button type="button" onClick={() => copy(`Sign in at ${portalUrl}\nEmail: ${shown.email}\nPassword: ${shown.password}`)} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs hover:bg-secondary"><Copy className="w-3.5 h-3.5" aria-hidden="true" /> Copy sign-in details</button>
            <button type="button" onClick={() => setShown(null)} className="px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-semibold">Done</button>
          </div>
        </div>
      )}
      {logins == null ? <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" /> : logins.length === 0 ? (
        <p className="text-sm text-muted-foreground">No customer logins yet.</p>
      ) : (
        <ul className="divide-y divide-border">
          {logins.map((u) => (
            <li key={u.id} className="py-2 flex items-center gap-3 flex-wrap">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium truncate">{u.full_name || u.email}</div>
                {u.full_name && <div className="text-xs text-muted-foreground truncate">{u.email}</div>}
              </div>
              <button type="button" onClick={() => reset(u)} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs hover:bg-secondary"><KeyRound className="w-3.5 h-3.5" aria-hidden="true" /> Reset password</button>
              <button type="button" onClick={() => remove(u)} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs text-destructive hover:bg-secondary"><UserX className="w-3.5 h-3.5" aria-hidden="true" /> Remove</button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={add} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] items-end pt-1">
        <div>
          <label htmlFor="login-email" className="text-xs font-medium">Email</label>
          <input id="login-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required placeholder="name@customer.com"
            className="w-full mt-1 px-3 py-2 rounded-lg border border-border bg-background text-sm outline-none focus:border-primary" />
        </div>
        <div>
          <label htmlFor="login-name" className="text-xs font-medium">Name (optional)</label>
          <input id="login-name" value={fullName} onChange={(e) => setFullName(e.target.value)} placeholder="First Last"
            className="w-full mt-1 px-3 py-2 rounded-lg border border-border bg-background text-sm outline-none focus:border-primary" />
        </div>
        <button type="submit" disabled={busy || !email.trim()} className="flex items-center justify-center gap-2 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold disabled:opacity-50">
          {busy ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <UserPlus className="w-4 h-4" aria-hidden="true" />} Add login
        </button>
      </form>
    </div>
  );
}

// Editors: rename; admins: delete.
function PortalSettings({ portal, isAdmin, onSaved }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(portal.name);
  const [customer, setCustomer] = useState(portal.customer || '');
  const save = async (e) => {
    e.preventDefault();
    try { await base44.portal.update(portal.id, { name, customer }); toast.success('Saved'); setOpen(false); onSaved(); }
    catch (err) { toast.error(err.message || 'Couldn\'t save'); }
  };
  const del = async () => {
    if (!confirm(`Delete the portal "${portal.name}" and remove all its customer logins? This can't be undone.`)) return;
    try { await base44.portal.delete(portal.id); toast.success('Portal deleted'); window.location.href = '/portal'; }
    catch (err) { toast.error(err.message || 'Couldn\'t delete'); }
  };
  if (!open) return <button type="button" onClick={() => setOpen(true)} className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground"><Pencil className="w-3.5 h-3.5" aria-hidden="true" /> Edit name</button>;
  return (
    <form onSubmit={save} className="rounded-2xl border border-border bg-card p-4 grid gap-2 sm:grid-cols-[1fr_1fr_auto_auto] items-end">
      <div><label htmlFor="ps-name" className="text-xs font-medium">Project name</label>
        <input id="ps-name" value={name} onChange={(e) => setName(e.target.value)} required className="w-full mt-1 px-3 py-2 rounded-lg border border-border bg-background text-sm outline-none focus:border-primary" /></div>
      <div><label htmlFor="ps-customer" className="text-xs font-medium">Customer</label>
        <input id="ps-customer" value={customer} onChange={(e) => setCustomer(e.target.value)} className="w-full mt-1 px-3 py-2 rounded-lg border border-border bg-background text-sm outline-none focus:border-primary" /></div>
      <button type="submit" className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-sm font-semibold">Save</button>
      <button type="button" onClick={() => setOpen(false)} className="px-4 py-2 rounded-lg border border-border text-sm">Cancel</button>
      {isAdmin && <button type="button" onClick={del} className="sm:col-span-4 justify-self-start flex items-center gap-1.5 text-xs text-destructive"><Trash2 className="w-3.5 h-3.5" aria-hidden="true" /> Delete this portal</button>}
    </form>
  );
}

export default function Portal() {
  usePortalLight();
  const { id } = useParams();
  const { user, isLoadingAuth } = useAuth();
  const [portal, setPortal] = useState(undefined);
  const isCustomer = user?.role === 'customer';
  const load = useCallback(() => base44.portal.get(id).then(setPortal).catch(() => setPortal(null)), [id]);
  const [pdfs, setPdfs] = useState({}); // row_key -> PDF
  const loadPdfs = useCallback(() => base44.portal.listCoPdfs(id).then((list) => setPdfs(Object.fromEntries(list.map((x) => [x.row_key, x])))).catch(() => setPdfs({})), [id]);
  const [approvals, setApprovals] = useState({}); // row_key -> approval
  const loadApprovals = useCallback(() => base44.portal.listApprovals(id).then((list) => setApprovals(Object.fromEntries(list.map((x) => [x.row_key, x])))).catch(() => setApprovals({})), [id]);
  const [line, setLine] = useState(null);
  useEffect(() => { if (user) { load(); loadPdfs(); loadApprovals(); } }, [user, load, loadPdfs, loadApprovals]);
  const dropApproval = (key) => setApprovals((m) => { const n = { ...m }; delete n[key]; return n; });
  const approveLine = async (l) => {
    const a = await base44.portal.approveLine(portal.id, l.key);
    setApprovals((m) => ({ ...m, [l.key]: a }));
    setLine({ ...l, approval: a, edit: false });
  };
  const unapproveLine = async (l) => {
    await base44.portal.unapproveLine(portal.id, l.approval.id);
    dropApproval(l.key);
    setLine({ ...l, approval: undefined, edit: false });
  };
  const pdfChanged = (l, saved) => {
    setPdfs((m) => { const n = { ...m }; if (saved) n[l.key] = saved; else delete n[l.key]; return n; });
    setLine({ ...l, pdf: saved || undefined, edit: false });
  };
  // Editors open a line with no PDF straight into its form.
  const openLine = (l) => setLine({ ...l, edit: !!portal?.can_edit && !l.pdf });
  const addLine = (si) => {
    const noun = PDF_KINDS[pdfSectionKind(portal.sections[si])].noun;
    setLine({ isNew: true, edit: true, si, ri: null, key: null, label: `New ${noun}`, noun });
  };

  // Save the portal with one tab changed. Refused if the portal changed since
  // it was loaded (another editor, or a newer workbook): reload and say so.
  const saveSections = async (sections) => {
    try {
      const saved = await base44.portal.update(portal.id, { sections, base_updated_date: portal.updated_date });
      setPortal((p) => ({ ...p, ...saved }));
    } catch (err) {
      if (err.status === 409) { toast.error(err.message); setLine(null); load(); loadPdfs(); loadApprovals(); err.shown = true; }
      throw err;
    }
  };
  const saveLine = async (l, cells) => {
    const s0 = portal.sections[l.si];
    const lineOf = pdfLine(s0);
    const probe = lineOf({ cells, total: false }, l.isNew ? s0.rows.length : l.ri);
    if (lineOf.idLabel && !probe.key) throw new Error(`Fill in ${lineOf.idLabel}.`);
    if (probe.key && s0.rows.some((r, ri) => ri !== l.ri && lineOf(r, ri)?.key === probe.key)) throw new Error(`Another line is already ${probe.label}.`);
    // An approved line whose approved content changes (anything but notes or
    // status) loses its approval, so it can be approved again as it now reads.
    const old = l.isNew ? null : s0.rows[l.ri].cells;
    const same = (a, b) => (typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) < 0.005 : String(a ?? '').trim() === String(b ?? '').trim());
    const voids = !!l.approval && s0.columns.some((c, ci) => !isNoteColumn(c) && !same(old[ci], cells[ci]));
    if (voids && !confirm(`${l.label} was ${approvedText(l.approval).replace(/^A/, 'a')}. Saving these changes removes the approval so it can be approved again.`)) return;
    let at = l.ri;
    const s1 = editSection(s0, (rows) => {
      const row = { cells, total: false, edited: true };
      if (l.isNew) { at = newLineIndex(rows); rows.splice(at, 0, row); } else rows[at] = row;
    });
    await saveSections(portal.sections.map((s, k) => (k === l.si ? s1 : s)));
    // Keep the line's PDF with it when its number changes.
    let pdf = l.pdf;
    if (pdf && probe.key !== l.key) {
      try {
        pdf = await base44.portal.moveCoPdf(portal.id, pdf.id, probe.key);
        setPdfs((m) => { const n = { ...m }; delete n[l.key]; n[probe.key] = pdf; return n; });
      } catch (err) {
        toast.error(`Line saved, but its PDF stayed with the old number: ${err.message || 'couldn\'t move it'}`);
        pdf = undefined;
        loadPdfs();
      }
    }
    let approval = voids ? undefined : l.approval;
    if (voids) {
      try { await base44.portal.unapproveLine(portal.id, l.approval.id); dropApproval(l.key); }
      catch (err) { toast.error(`Line saved, but its approval couldn't be removed: ${err.message || 'try Undo approval'}`); approval = l.approval; }
    }
    toast.success(l.isNew ? `${probe.label} added` : voids ? 'Line saved; approval removed' : 'Line saved');
    setLine({
      ...lineOf(s1.rows[at], at), si: l.si, ri: at, edit: false,
      pdf: pdf || (probe.key && pdfs[probe.key]) || undefined,
      approval: approval || (probe.key && !voids && approvals[probe.key]) || undefined,
      canApprove: approvable(s1) && !!probe.key,
    });
  };
  const deleteLine = async (l) => {
    const s0 = portal.sections[l.si];
    const s1 = editSection(s0, (rows) => { rows.splice(l.ri, 1); });
    await saveSections(portal.sections.map((s, k) => (k === l.si ? s1 : s)));
    setLine(null);
    if (l.pdf) {
      try { await base44.portal.deleteCoPdf(portal.id, l.pdf.id); } catch { /* left over; harmless */ }
      setPdfs((m) => { const n = { ...m }; delete n[l.key]; return n; });
    }
    if (l.approval) {
      try { await base44.portal.unapproveLine(portal.id, l.approval.id); } catch { /* left over; harmless */ }
      dropApproval(l.key);
    }
  };

  if (isLoadingAuth) return null;
  if (!user) return <Navigate to="/portal/login" replace />;

  const header = isCustomer ? (
    <header className="sticky top-0 z-40 bg-card/90 backdrop-blur border-b border-border" style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}>
      <div className="max-w-[1680px] mx-auto px-4 sm:px-5 h-14 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <img src={logo} alt="3 Phase Conveyor" className="h-7 sm:h-8 w-auto shrink-0" />
          <span className="text-sm font-semibold text-muted-foreground border-l border-border pl-2.5 truncate">Customer Portal</span>
        </div>
        <button type="button" onClick={() => base44.auth.logout('/portal/login')} className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"><LogOut className="w-4 h-4" aria-hidden="true" /> Sign out</button>
      </div>
    </header>
  ) : (
    <header className="sticky top-0 z-40 bg-card/80 backdrop-blur border-b border-border">
      <div className="max-w-[1680px] mx-auto px-4 sm:px-5 h-14 flex items-center justify-between">
        <Link to="/portal" className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="w-4 h-4" aria-hidden="true" /> All portals</Link>
        <AppSwitcher currentKey="portal" />
      </div>
    </header>
  );

  return (
    <div className="min-h-screen bg-background text-foreground">
      {header}
      <main className="max-w-[1680px] mx-auto px-4 sm:px-5 py-6 space-y-6">
        {portal === undefined ? (
          <div className="flex items-center gap-2 text-muted-foreground py-16 justify-center"><Loader2 className="w-5 h-5 animate-spin" /> Loading…</div>
        ) : portal === null ? (
          <div className="text-center py-16 text-sm text-muted-foreground">This portal doesn't exist or you don't have access to it.</div>
        ) : (
          <>
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div>
                <p className="text-xs font-medium uppercase tracking-wider text-primary flex items-center gap-1.5"><Building2 className="w-3.5 h-3.5" aria-hidden="true" /> {portal.customer ? `Prepared for ${portal.customer}` : 'Project portal'}</p>
                <h1 className="text-2xl font-bold tracking-tight mt-1">{portal.name}</h1>
                <p className="text-sm text-muted-foreground mt-0.5">Updated {fmtDate(portal.updated_date)}</p>
              </div>
              {portal.can_edit && <PortalSettings portal={portal} isAdmin={portal.can_manage_logins} onSaved={load} />}
            </div>
            {portal.can_edit && <WorkbookUpload portal={portal} onSaved={load} />}
            {portal.sections.length ? <Sections sections={portal.sections} pdfs={pdfs} approvals={approvals} canEdit={portal.can_edit} onOpenLine={openLine} onAddLine={addLine} /> : (
              <div className="text-center py-14 rounded-2xl border border-dashed border-border text-sm text-muted-foreground">
                {portal.can_edit ? 'Upload the project workbook above to fill this portal.' : 'Project information will appear here soon.'}
              </div>
            )}
            {portal.can_manage_logins && <CustomerLogins portal={portal} />}
            <CoPdfPanel portal={portal} line={line} section={line ? portal.sections[line.si] : null} userId={user.id}
              onClose={() => setLine(null)} onChanged={pdfChanged} onSaveLine={saveLine} onDeleteLine={deleteLine}
              onApprove={approveLine} onUnapprove={unapproveLine} />
          </>
        )}
      </main>
    </div>
  );
}
