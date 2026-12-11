import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cents } from './domain.mjs';

export const uploadLimit = 25 * 1024 * 1024;
export const parserVersion = 1;
const executable = promisify(execFile);
const file = name => fileURLToPath(new URL(name, import.meta.url));
export const types = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', txt: 'text/plain'
};
export function checkUpload(name, bytes) {
  const type = name.split('.').at(-1).toLowerCase();
  if (!Object.hasOwn(types, type)) throw new Error('Upload PDF, DOCX, PNG, JPEG or plain text, or enter terms manually.');
  if (!bytes.length) throw new Error('Choose a file with content.');
  if (bytes.length > uploadLimit) throw new Error('Choose a file no larger than 25 MB.');
  const prefix = Buffer.from(bytes.subarray(0, 8));
  if ((type === 'pdf' && !prefix.toString().startsWith('%PDF-')) ||
      (type === 'docx' && (prefix.length < 4 || prefix.readUInt32LE(0) !== 0x04034b50)) ||
      (type === 'png' && prefix.toString('hex') !== '89504e470d0a1a0a') ||
      (['jpg', 'jpeg'].includes(type) && !prefix.toString('hex').startsWith('ffd8ff'))) {
    throw new Error('The file contents do not match the extension. Export a fresh copy or enter terms manually.');
  }
  return type;
}
export async function extract(type, bytes) {
  let lines;
  if (type === 'txt') {
    lines = new TextDecoder('utf-8', { fatal: true }).decode(bytes).split(/\r?\n/).map((text, i) => ({ locator: 'Line ' + (i + 1), text }));
  } else {
    const directory = await mkdtemp(join(tmpdir(), 'remodel-document-'));
    try {
      const path = join(directory, 'input.' + type);
      await writeFile(path, bytes, { mode: 0o600 });
      const options = { timeout: 150000, maxBuffer: 8 * 1024 * 1024 };
      let command = 'python3';
      let args = [file('document.py'), path];
      if (type !== 'docx') {
        command = join(directory, 'document-parser');
        await executable('clang', ['-fobjc-arc', '-framework', 'AppKit', '-framework', 'PDFKit',
          '-framework', 'Vision', '-framework', 'CoreML', '-framework', 'ImageIO', file('document.m'), '-o', command], options);
        args = [path, type];
      }
      const { stdout } = await executable(command, args, options);
      lines = JSON.parse(stdout);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  const evidence = lines.filter(line => line.text.trim()).slice(0, 10000)
    .map(line => ({ locator: line.locator, text: line.text.trim().slice(0, 2000) }));
  if (!evidence.length) throw new Error('No text could be read.');
  return evidence;
}

const amountPattern = String.raw`\$\s*(\d[\d,]*(?:\.\d{1,2})?)(?![\d.])`;
export function candidates(evidence) {
  return evidence.flatMap(({ locator, text }, index) => {
    const match = text.match(new RegExp(amountPattern));
    let field = '';
    let value = '';
    if (/^(?:grand |contract |agreed )?total\s*[:\-]/i.test(text) && match) {
      field = 'Total';
      value = match[1].replaceAll(',', '');
    } else if (/^(?:exclusions?|excluded|owner[- ]supplied|allowance|inclusions?|scope|elected option)\b/i.test(text)) {
      field = 'Scope';
      value = text;
    } else if (/^(?:tax(?:es)?|fees?|permit fees?)\s*[:\-]/i.test(text)) {
      field = 'Taxes and fees';
      value = text;
    } else if (/^\s*(?:deposit|draw|milestone|progress payment|final payment|payment)\b/i.test(text) || /\d\s*%/.test(text)) {
      field = 'Payment';
      const rate = text.match(/\b(\d+(?:\.\d{1,2})?)\s*%/);
      value = match ? match[1].replaceAll(',', '') : rate ? rate[1] + '%' : '';
    }
    return field ? [{ field, value, locator, text, evidenceIndex: index }] : [];
  });
}

export function scheduleLines(input, total, parseDate) {
  return String(input ?? '').split(/\r?\n/).filter(line => line.trim()).map(line => {
    const [title, raw, trigger, planned, extra] = line.split('|').map(part => part.trim());
    if (!title || extra !== undefined) throw new Error('Use one schedule line per payment: label | amount or % | agreed trigger | estimated date.');
    const percentage = raw?.endsWith('%') ? cents(raw.slice(0, -1)) : null;
    if (percentage !== null && percentage > 10000) throw new Error('Payment percentages must be at most 100%.');
    const amount = percentage === null ? cents(raw, true) : total === null ? null : Number((BigInt(total) * BigInt(percentage) + 5000n) / 10000n);
    const fixed = /^due (\d{4}-\d{2}-\d{2})$/i.exec(trigger ?? '');
    const relative = /^(\d{1,3}) days? after (effective date|verification)$/i.exec(trigger ?? '');
    return { title, amount, percentage, trigger: trigger || '', fixedDue: fixed ? parseDate(fixed[1]) : null,
      relative: relative ? { days: Number(relative[1]), event: relative[2].toLowerCase() } : null, date: parseDate(planned) };

  });
}
