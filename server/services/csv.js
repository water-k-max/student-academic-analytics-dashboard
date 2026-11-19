/**
 * Minimal RFC4180 CSV reader - no dependency, because the upload feature in FR3/FR5/FR7 has
 * to survive quoted commas, Windows line endings and a spreadsheet byte-order mark.
 */
export function parseCsv(text) {
  let input = String(text ?? '');
  if (input.charCodeAt(0) === 0xFEFF) input = input.slice(1);
  if (!input.trim()) return { headers: [], rows: [], lineErrors: [] };

  const records = [];
  let field = '';
  let record = [];
  let inQuotes = false;
  let rowNumber = 1;
  const lineErrors = [];

  const endField = () => { record.push(field); field = ''; };
  const endRecord = () => {
    endField();
    records.push({ values: record, rowNumber });
    record = [];
    rowNumber++;
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        if (ch === '\n') rowNumber++;
        field += ch;
      }
      continue;
    }
    if (ch === '"') { inQuotes = true; continue; }
    if (ch === ',') { endField(); continue; }
    if (ch === '\r') {
      if (input[i + 1] === '\n') i++;
      endRecord();
      continue;
    }
    if (ch === '\n') { endRecord(); continue; }
    field += ch;
  }
  if (field !== '' || record.length) endRecord();
  if (inQuotes) lineErrors.push({ rowNumber, message: 'An unquoted closing quote is missing; the file ends inside a quoted field.' });

  const headerRecord = records.shift();
  if (!headerRecord) return { headers: [], rows: [], lineErrors };
  const headers = headerRecord.values.map(h => normaliseHeader(h));

  // rowNumber already counts file lines from 1, so it is the row a spreadsheet shows: header on
  // row 1, the first record on row 2. A blank line keeps its number here and is dropped below,
  // so later rows still point at the right line.
  const rows = records
    .map(r => ({ rowNumber: r.rowNumber, values: r.values }))
    // A completely blank line in the middle of a sheet is not a record.
    .filter(r => r.values.some(v => String(v).trim() !== ''));

  return { headers, rows, lineErrors };
}

export function normaliseHeader(header) {
  return String(header ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/[^a-z0-9_]/g, '');
}

/** Maps the several spellings a real spreadsheet header might use onto one canonical key. */
export function resolveColumn(headers, aliases) {
  for (const alias of aliases) {
    const normalised = normaliseHeader(alias);
    const index = headers.indexOf(normalised);
    if (index !== -1) return index;
  }
  return null;
}

export function rowObject(row, headers) {
  const out = {};
  headers.forEach((h, i) => { out[h] = row.values[i] === undefined ? '' : String(row.values[i]).trim(); });
  return out;
}

export function toCsv(rows, columns) {
  const escape = v => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = columns.map(c => escape(c.header)).join(',');
  const body = rows.map(r => columns.map(c => escape(c.get(r))).join(',')).join('\r\n');
  return `${head}\r\n${body}\r\n`;
}
