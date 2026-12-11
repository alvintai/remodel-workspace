import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cents } from './domain.mjs';

const run = promisify(execFile);
export const fields = ['amount', 'description', 'payee', 'category', 'room', 'status', 'paidDate', 'links', 'notes'];
const aliases = {
  amount: ['amount', 'cost', 'total', 'price', 'actualcost', 'usd'], description: ['description', 'item', 'expense', 'name', 'memo'],
  payee: ['payee', 'vendor', 'supplier', 'contractor'], category: ['category', 'type', 'trade'], room: ['room', 'area', 'location'],
  status: ['status', 'paid', 'paidflag', 'paidstatus', 'paymentstatus'], paidDate: ['paiddate', 'datepaid', 'paymentdate'],
  links: ['link', 'url', 'receipt'], notes: ['notes', 'note', 'comment']
};
const normalized = value => String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
export const a1 = index => {
  let label = '';
  for (let n = index + 1; n; n = Math.floor((n - 1) / 26)) label = String.fromCharCode(65 + (n - 1) % 26) + label;
  return label;
};

function csvRows(input) {
  const rows = [];
  let cells = [];
  let value = '';
  let quoted = false;
  let closed = false;
  const finishCell = () => {
    if (cells.length >= 100 || value.length > 4000) throw new Error('CSV exceeds 100 columns or 4,000 characters per cell.');
    cells.push({ value });
    value = '';
    closed = false;
  };
  const finishRow = () => {
    finishCell();
    if (rows.length >= 5000) throw new Error('CSV exceeds 5,000 rows.');
    rows.push({ number: rows.length + 1, cells });
    cells = [];
  };
  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (quoted) {
      if (char === '"' && input[index + 1] === '"') { value += '"'; index++; }
      else if (char === '"') { quoted = false; closed = true; }
      else value += char;
    } else if (char === ',') finishCell();
    else if (char === '\r' || char === '\n') {
      if (char === '\r' && input[index + 1] === '\n') index++;
      finishRow();
    } else if (char === '"' && !value && !closed) quoted = true;
    else if (closed || char === '"') throw new Error('Malformed CSV quoting. Export a fresh CSV and retry.');
    else value += char;
  }
  if (quoted) throw new Error('The CSV contains an unclosed quoted field.');
  if (cells.length || value || closed) finishRow();
  if (!rows.some(row => row.cells.some(cell => cell.value.trim()))) throw new Error('No populated CSV rows were found.');
  return rows;
}
export const utf8 = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');

export async function spreadsheet(type, bytes) {
  if (type === 'csv') return [{ name: 'CSV', rows: csvRows(utf8(bytes)) }];
  const temp = await mkdtemp(join(tmpdir(), 'remodel-workbook-'));
  try {
    const input = join(temp, 'source.xlsx');
    await writeFile(input, bytes, { mode: 0o600 });
    const { stdout } = await run('python3', [fileURLToPath(new URL('./workbook.py', import.meta.url)), input, type],
      { timeout: 30000, maxBuffer: 24 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch {
    throw new Error(type === 'pptx' ? 'This PPTX could not be read. Export an unlocked deck with at most 150 slides, or use PDF.' :
      'Workbook could not be read. Export an unlocked XLSX or CSV within the tab and row limits.');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
export function infer(header) {
  return Object.fromEntries(fields.map(key => [key, Object.entries(header?.cells ?? {})
    .find(([, cell]) => aliases[key].includes(normalized(cell.value)))?.[0] ?? '']));
}
function isoDate(year, month, day) {
  const value = [String(year).padStart(4, '0'), String(month).padStart(2, '0'), String(day).padStart(2, '0')].join('-');
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === value ? value : null;
}
function sheetDate(cell, epoch, order) {
  const raw = cell?.value?.trim();
  if (!raw) return null;
  if (cell.serialDate && /^\d+(?:\.\d+)?$/.test(raw)) {
    const serial = Math.floor(Number(raw));
    if (serial > 2950000 || (epoch !== '1904' && serial === 60)) return null;
    return new Date(Date.UTC(epoch === '1904' ? 1904 : 1899, epoch === '1904' ? 0 : 11,
      (epoch === '1904' ? 1 : serial < 60 ? 31 : 30) + serial)).toISOString().slice(0, 10);
  }
  const iso = raw.match(/^(\d{4})-(\d\d)-(\d\d)$/);
  if (iso) return isoDate(iso[1], iso[2], iso[3]);
  const match = raw.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/);
  if (!match) return null;
  const [, a, b, year] = match;
  if (order === 'MDY' || (!order && +b > 12)) return isoDate(year, a, b);
  if (order === 'DMY' || (!order && +a > 12)) return isoDate(year, b, a);
  return +a === +b ? isoDate(year, a, b) : null;
}
function sourceAmount(raw) {
  const match = String(raw ?? '').trim().match(/^\$?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)$/);
  if (!match) return null;
  try { return cents(match[1].replaceAll(',', '')); } catch { return null; }
}
export function spreadsheetPreview(sheet, input) {
  const { header, first, last, mapping, dateOrder } = input;
  if (![header, first, last].every(number => Number.isInteger(number) && number >= 1 && number <= 5000) || first > last || first <= header) {
    throw new Error('Choose a header row and a range after it, within rows 1–5000.');
  }
  const mapped = Object.fromEntries(fields.map(key => {
    const value = String(mapping?.[key] ?? '');
    if (value && (!/^\d{1,2}$/.test(value) || Number(value) >= 100)) throw new Error('Choose valid column mappings.');
    return [key, value];
  }));
  if (!mapped.amount || !mapped.description || new Set(Object.values(mapped).filter(Boolean)).size !== Object.values(mapped).filter(Boolean).length) {
    throw new Error('Map different columns for amount and description and for any optional fields.');
  }
  if (!['', 'MDY', 'DMY'].includes(dateOrder ?? '')) throw new Error('Choose a date convention.');
  const headings = sheet.rows.find(row => row.number === header);
  const byNumber = new Map(sheet.rows.map(row => [row.number, row.cells]));
  const selected = [];
  for (let number = first; number <= last; number++) {
    const cells = byNumber.get(number) ?? {};
    const cell = key => mapped[key] ? cells[mapped[key]] : undefined;
    const values = Object.fromEntries(fields.map(key => [key, (key === 'links' && cell(key)?.link) || cell(key)?.value?.trim() || '']));
    const raw = Object.values(cells).map(item => item.value).filter(Boolean);
    const rawStatus = normalized(values.status);
    const status = ['yes', 'true', 'paid', 'y', '1', 'cleared'].includes(rawStatus) ? 'paid' :
      ['no', 'false', 'unpaid', 'n', '0', 'outstanding', 'pending'].includes(rawStatus) ? 'unpaid' : 'unknown';
    const amount = sourceAmount(values.amount);
    const paidDate = sheetDate(cell('paidDate'), sheet.epoch, dateOrder);
    const issues = [];
    let skip = '';
    let control = null;
    if (!raw.length && !Object.values(cells).some(item => item.formula !== null && item.formula !== undefined)) skip = 'Blank row';
    else if (/^(?:grand\s+total|sub\s*total|total(?:\s+(?:paid|cost|expenses?))?)$/i.test(values.description) ||
      /^\s*(?:=\s*)?(?:SUM|SUBTOTAL)\s*\(/i.test(cell('amount')?.formula ?? '')) { skip = 'Control total or subtotal'; control = amount; }
    else if (headings && ['amount', 'description'].every(key =>
      normalized(values[key]) && normalized(values[key]) === normalized(headings.cells[mapped[key]]?.value))) skip = 'Repeated header';
    else {
      if (Object.values(mapped).some(index => index && (cells[index]?.error ||
        (cells[index]?.formula != null && !cells[index].value)))) issues.push('A mapped formula has no usable cached value');
      if (!values.description) issues.push('Description missing');
      if (amount === null) issues.push('Amount missing or invalid');
      if (values.paidDate && !paidDate) issues.push('Paid date ambiguous or invalid');
      if (status === 'unknown') issues.push('Payment status unknown');
      if (status === 'paid' && !paidDate) issues.push('Paid date requires confirmation');
      if (status === 'unpaid') issues.push('Choose obligation or estimate');
    }
    const indices = Object.values(mapped).filter(Boolean).map(Number);
    selected.push({ number, values, amount, paidDate, status, issues, skip, control,
      locator: `'${sheet.name.replaceAll("'", "''")}'!${a1(Math.min(...indices))}${number}:${a1(Math.max(...indices))}${number}` });
  }
  return selected;
}

export function whatsapp(input, order, timezone) {
  if (!['MDY', 'DMY', 'YMD'].includes(order)) throw new Error('Set the conversation’s date order (MDY, DMY, or YMD).');
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }); } catch { throw new Error('Enter an IANA source time zone.'); }
  if (!timezone) throw new Error('Enter the source time zone.');
  const messages = [];
  const lines = input.replace(/[\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '').split(/\r?\n/);
  const marker = /^(?:\[)?(\d{1,4}[\/.\-]\d{1,2}[\/.\-]\d{1,4}),?\s+(\d{1,2}):(\d\d)(?::(\d\d))?\s*(AM|PM)?(?:\]\s*|\s+-\s+)/i;
  function finish() {
    const message = messages.at(-1);
    if (!message) return;
    message.text = message.text.trimEnd();
    message.locator = `${message.rawTimestamp} · lines ${message.start}–${message.end}`;
  }
  for (const [index, line] of lines.entries()) {
    const match = marker.exec(line);
    if (!match) {
      if (messages.length) {
        messages.at(-1).text += '\n' + line;
        messages.at(-1).end = index + 1;
      }
      continue;
    }
    finish();
    const [, rawDate, hour, minute, second, meridiem] = match;
    const [a, b, c] = rawDate.split(/[\/.\-]/);
    const year = order === 'YMD' ? a : c;
    const day = order === 'MDY' ? b : order === 'DMY' ? a : c;
    const month = order === 'MDY' ? a : b;
    const normalizedDate = isoDate(year.length === 2 ? 2000 + Number(year) : year, month, day);
    const h = meridiem ? Number(hour) % 12 + (meridiem.toUpperCase() === 'PM' ? 12 : 0) : Number(hour);
    if (!normalizedDate || h > 23 || Number(minute) > 59 || Number(second ?? 0) > 59 ||
      (meridiem && (Number(hour) < 1 || Number(hour) > 12))) throw new Error('Check the source date order and time near line ' + (index + 1) + '.');
    const tail = line.slice(match[0].length);
    const sender = /^([^:\n]{1,120}):\s*/.exec(tail);
    messages.push({ rawTimestamp: match[0].trim(), timestamp: normalizedDate + 'T' + String(h).padStart(2, '0') + ':' + minute + (second ? ':' + second : ''),
      timezone, precision: second ? 'second' : 'minute', sender: sender?.[1] ?? '',
      text: sender ? tail.slice(sender[0].length) : tail, start: index + 1, end: index + 1 });
    if (messages.length > 20000) throw new Error('Import at most 20,000 messages at a time.');
  }
  finish();
  if (!messages.length) throw new Error('No WhatsApp timestamps recognized. Export the chat as TXT or paste a timestamped transcript.');
  return { messages, preambleLines: messages[0].start - 1 };
}

export function messageKind({ text, sender }) {
  if (!sender || /^(?:<media omitted>|\u200e?<attached:|image omitted|video omitted)/i.test(text)) return '';
  if (/\b(?:deposit|payment|invoice|reimburse|paid|pay|receipt)\b/i.test(text)) return 'Payment evidence';
  if (/\b(?:change order|amendment|additional scope|extra work|add to the contract)\b/i.test(text)) return 'Scope change';
  if (/\b(?:ordered|delivered|received|installed|purchased|will arrive)\b/i.test(text)) return 'Status claim';
  if (/\b(?:approve|approved|we selected|we chose|confirmed|go with|prefer|option|finish|model|SKU)\b/i.test(text)) return 'Selection evidence';
  if (/\?|\b(?:due|deadline|by (?:monday|tuesday|wednesday|thursday|friday))\b/i.test(text)) return 'Question or due date';
  return '';
}
