// RFC 4180 CSV writer (Node side). Sibling of the extension's popup/csv.js —
// keep the column set in sync by hand (no shared build step by design).
// The popup sibling also has generic buildCsv/downloadTable helpers (used by
// its live-region log export) — those are popup-only, intentionally not here.

export const COLUMNS = [
  'tool',
  'wcag',
  'severity',
  'selector',
  'snippet',
  'details',
  'url',
  'timestamp',
  'status',
];

// A cell that starts with = + - @ (or a tab or CR) is run as a formula by
// Excel, LibreOffice Calc and Google Sheets, quoted or not. Page text can
// start a cell (the message and role columns of the popup's live-region log;
// a selector, if a page replaces this scanner's in-page helper), so a page
// could put a formula in the tester's export. Such a cell gets a leading
// apostrophe, which a spreadsheet shows as text (OWASP "CSV injection").
// Text that only looks like a number ("-3 items", "+1") gets the apostrophe
// too, and some spreadsheets show it: that is deliberate (no cell is safe to
// guess). Keep the two csv.js siblings' field() the same.
function field(value) {
  let s = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function toCsv(findings, meta = {}) {
  const rows = [];
  // Header block naming the run before the column row (Excel reads it fine).
  if (meta.url) rows.push(`URL:,${field(meta.url)}`);
  if (meta.exported) rows.push(`Exported:,${field(meta.exported)}`);
  if (rows.length) rows.push('');
  rows.push(COLUMNS.join(','));
  for (const f of findings) {
    rows.push(COLUMNS.map((c) => field(f[c])).join(','));
  }
  // UTF-8 BOM so Excel opens it with correct encoding.
  return '﻿' + rows.join('\r\n') + '\r\n';
}
