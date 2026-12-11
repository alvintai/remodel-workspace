import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { historicalService } from './historical.mjs';
import { googleSnapshot, googleScopes } from './google.mjs';
import { contractService } from './contracts.mjs';
import { uploadLimit, types } from './agreements.mjs';
import { cents, phases, suggestions, totals, transitions } from './domain.mjs';

const dbPath = process.env.REMODEL_DB ?? fileURLToPath(new URL('./data/workspace.sqlite', import.meta.url));
if (!process.env.REMODEL_DB) mkdirSync(new URL('./data/', import.meta.url), { recursive: true, mode: 0o700 });
const db = new DatabaseSync(dbPath);
db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, phase TEXT NOT NULL, timezone TEXT NOT NULL,
    contractor TEXT NOT NULL, rooms TEXT NOT NULL, target TEXT, currency TEXT NOT NULL DEFAULT 'USD'
  );
  CREATE TABLE IF NOT EXISTS memberships (
    project TEXT REFERENCES projects(id), actor TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY(project, actor)
  );
  CREATE TABLE IF NOT EXISTS records (
    id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), kind TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, data TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS records_by_project ON records(project, kind);
  CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), actor TEXT NOT NULL,
    record TEXT NOT NULL, event TEXT NOT NULL, recorded TEXT NOT NULL, before TEXT, after TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS commands (
    actor TEXT NOT NULL, id TEXT NOT NULL, scope TEXT NOT NULL, request TEXT NOT NULL,
    result TEXT NOT NULL, PRIMARY KEY(actor, id)
  );
`);

const actor = 'local-owner';
const json = JSON.stringify;
const clean = (value, max = 4000) => String(value ?? '').trim().slice(0, max);
function required(value, label) {
  const result = clean(value);
  if (!result) throw new Error(`Enter ${label}.`);
  return result;
}
function date(value) {
  if (!value) return null;
  const parsed = new Date(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== value) {
    throw new Error('Enter a valid calendar date.');
  }
  return value;
}
function put(project, kind, data, event = 'Created') {
  const id = randomUUID();
  db.prepare('INSERT INTO records(id,project,kind,data) VALUES (?,?,?,?)').run(id, project, kind, json(data));
  audit(project, id, event, null, data);
  return id;
}
function audit(project, record, event, before, after) {
  db.prepare('INSERT INTO audit(project,actor,record,event,recorded,before,after) VALUES (?,?,?,?,?,?,?)')
    .run(project, actor, record, event, new Date().toISOString(), before && json(before), json(after));
}
function records(project, kind) {
  return db.prepare('SELECT id, version, data FROM records WHERE project=? AND kind=? ORDER BY rowid')
    .all(project, kind).map(({ id, version, data }) => ({ ...JSON.parse(data), id, version }));
}
function projectFor(id) {
  return db.prepare('SELECT p.* FROM projects p JOIN memberships m ON m.project=p.id WHERE p.id=? AND m.actor=?')
    .get(id, actor);
}
function snapshot(project) {
  const { id, timezone } = project;
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }).format(new Date());
  const money = records(id, 'cost');
  const payments = records(id, 'payment');
  const budgets = records(id, 'budget');
  return {
    project: { ...project, rooms: JSON.parse(project.rooms) }, today, ...contracts.snapshot(id, today), imports: historical.metadata(id), intakeLinks: historical.links(id),
    decisions: records(id, 'decision'), milestones: records(id, 'milestone'), checklist: records(id, 'checklist'),
    money, payments, budgets, totals: totals(money, payments, budgets.at(-1)?.amount ?? null, today),
    history: db.prepare('SELECT record,event,recorded,before,after FROM audit WHERE project=? ORDER BY id DESC').all(id)
      .map(entry => ({ ...entry, before: JSON.parse(entry.before), after: JSON.parse(entry.after) }))
  };
}
function createProject(body) {
  const id = randomUUID();
  const name = required(body.name, 'a project name');
  const timezone = required(body.timezone, 'a time zone');
  new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  if (!phases.includes(body.phase)) throw new Error('Choose a project phase.');
  const rooms = [...new Set(clean(body.rooms).split(',').map(room => room.trim()).filter(Boolean))];
  const contractor = clean(body.contractor);
  db.prepare('INSERT INTO projects(id,name,phase,timezone,contractor,rooms,target) VALUES (?,?,?,?,?,?,?)')
    .run(id, name, body.phase, timezone, contractor, json(rooms), date(body.target));
  db.prepare("INSERT INTO memberships VALUES (?,?,'owner')").run(id, actor);
  audit(id, id, 'Project created', null, { title: name });
  for (const item of suggestions(rooms)) put(id, 'checklist', item);
  if (clean(body.budget)) put(id, 'budget', { amount: cents(body.budget), reserve: 0, title: 'Original budget' });
  return { id };
}
function changeRecord(project, kind, body) {
  const id = project.id;
  if (kind === 'agreement') return contracts.agreement(id, body);
  if (kind === 'amendment') return contracts.amendment(id, body);
  if (kind === 'retry') return contracts.retry(id, body.id);
  if (kind === 'budget') {
    const amount = cents(body.amount);
    const reserve = cents(body.reserve, true) ?? 0;
    if (reserve > amount) throw new Error('The reserve cannot exceed the budget.');
    return put(id, kind, { amount, reserve, title: required(body.title, 'the budget rationale') });
  }
  if (kind === 'payment') {
    const cost = records(id, 'cost').find(item => item.id === body.costId);
    if (!cost) throw new Error('Choose a project cost.');
    const paidDate = date(required(body.date, 'a settlement date'));
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: project.timezone }).format(new Date());
    if (paidDate > today) throw new Error('Settlement dates must be today or earlier.');
    const amount = cents(body.amount);
    if (!amount) throw new Error('Enter a positive settlement amount.');
    if (!['Payment', 'Refund'].includes(body.type)) throw new Error('Choose a transaction type.');
    const scheduleId = clean(body.scheduleId);
    if (scheduleId && !records(id, 'agreement').some(item => item.costId === cost.id &&
      item.schedule.some(line => line.milestoneId === scheduleId))) throw new Error('Choose a schedule line belonging to this cost.');
    return put(id, kind, { title: cost.title, costId: cost.id, scheduleId, amount: body.type === 'Refund' ? -amount : amount, date: paidDate, detail: clean(body.detail) });
  }
  if (kind === 'cost') {
    if (!['Estimated', 'Committed', 'Standalone expense'].includes(body.status)) throw new Error('Choose a cost status.');
    return put(id, kind, {
      title: required(body.title, 'a description'), status: body.status,
      amount: body.status === 'Standalone expense' ? null : cents(body.amount, true),
      room: clean(body.room), vendor: clean(body.vendor), category: required(body.category, 'a category'), date: date(body.date)
    });
  }
  if (!Object.hasOwn(transitions, kind)) throw new Error('Unknown record type.');
  if (!body.id) {
    if (kind === 'checklist') throw new Error('Choose a checklist suggestion.');
    return put(id, kind, { title: required(body.title, 'a title'), detail: clean(body.detail),
      room: clean(body.room), owner: clean(body.owner) || 'Homeowner', date: date(body.date),
      status: kind === 'decision' ? 'Open' : 'Planned' });
  }
  const record = records(id, kind).find(item => item.id === body.id);
  if (!record) throw new Error('This record is unavailable.');
  const { version, id: recordId, ...before } = record;
  if (version !== body.version) throw Object.assign(new Error('The record changed. Refresh and review the latest version.'), { status: 409 });
  const { status } = body;
  if (!transitions[kind][before.status].includes(status)) throw new Error('That status change is unavailable.');
  const after = { ...before, status };
  if (status === 'Decided') {
    after.outcome = required(body.outcome, 'the decision outcome');
    after.actualBy = clean(body.actualBy);
    after.effective = date(body.effective);
  }
  if (status === 'Verified complete') {
    after.completed = date(required(body.effective, 'the completion date'));
    after.verification = required(body.outcome, 'the verification details');
  }
  if (status === 'Skipped') after.skipReason = required(body.outcome, 'a reason for skipping');
  db.prepare('UPDATE records SET data=?,version=version+1 WHERE id=? AND project=?').run(json(after), recordId, id);
  audit(id, recordId, status, before, after);
  return recordId;
}
function command(scope, body, handler) {
  if (!/^[a-f0-9-]{36}$/.test(body.commandId ?? '')) throw new Error('Missing command identifier.');
  db.exec('BEGIN IMMEDIATE');
  try {
    const previous = db.prepare('SELECT scope,request,result FROM commands WHERE actor=? AND id=?').get(actor, body.commandId);
    const request = json(body);
    if (previous && (previous.scope !== scope || previous.request !== request)) throw new Error('This command identifier was already used.');
    const result = previous ? JSON.parse(previous.result) : handler();
    if (!previous) db.prepare('INSERT INTO commands VALUES (?,?,?,?,?)').run(actor, body.commandId, scope, request, json(result));
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const contracts = contractService({ db, actor, clean, date, required, records, put, audit });
const historical = historicalService({ db, actor, clean, date, required, records, put, audit });
const googleClientId = process.env.REMODEL_GOOGLE_CLIENT_ID ?? '';
const assets = {
  '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'], '/contracts.js': ['contracts.js', 'text/javascript'], '/imports.js': ['imports.js', 'text/javascript']
};
const port = Number(process.env.PORT ?? 4173);
const server = createServer(async (req, res) => {
  const respond = (status, data, type = 'application/json') => {
    res.writeHead(status, {
      'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      ...(googleClientId && type === 'text/html' ? { 'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
        'Referrer-Policy': 'strict-origin-when-cross-origin' } : {}),
      'Content-Security-Policy': "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'" + (googleClientId ?
        "; script-src 'self' https://accounts.google.com/gsi/client; frame-src https://accounts.google.com/gsi/; connect-src 'self' https://accounts.google.com/gsi/; style-src 'self' https://accounts.google.com/gsi/style" : '')
    });
    res.end(type === 'application/json' ? json(data) : data);
  };
  try {
    const address = server.address();
    const origins = [`http://127.0.0.1:${address.port}`, `http://localhost:${address.port}`];
    if (!origins.includes(`http://${req.headers.host}`) || (req.headers.origin && !origins.includes(req.headers.origin))) {
      return respond(403, { error: 'Open the workspace from its local address.' });
    }
    const url = new URL(req.url, origins[0]);
    const { pathname: path, searchParams } = url;
    if (req.method === 'GET' && path === '/api/import-config') return respond(200, {
      clientId: googleClientId, scopes: googleScopes
    });
    async function readBody(limit) {
      if (Number(req.headers['content-length']) > limit) throw Object.assign(new Error('This submission is too large.'), { status: 413 });
      let size = 0;
      const parts = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) throw Object.assign(new Error('This submission is too large.'), { status: 413 });
        parts.push(chunk);
      }
      return Buffer.concat(parts);
    }
    const importPath = path.match(/^\/api\/projects\/([\w-]+)\/intake(?:\/([\w-]+)(?:\/(file|sheet))?)?$/);
    if (importPath) {
      const [, projectId, endpoint, sub] = importPath;
      const project = projectFor(projectId);
      if (!project) return respond(404, { error: 'Project unavailable.' });
      if (req.method === 'GET' && endpoint) {
        if (sub === 'file') {
          const version = historical.lookup(projectId, endpoint);
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store', 'Content-Disposition': "attachment; filename*=UTF-8''" +
              encodeURIComponent(version.name + (version.format === 'json' ? '.snapshot.json' : '')).replaceAll("'", '%27') });
          return res.end(version.original);
        }
        if (sub === 'sheet') return respond(200, historical.sheetView(projectId, endpoint, searchParams.get('tab'),
          Number(searchParams.get('header') ?? 1), Number(searchParams.get('last') ?? 5000)));
        return respond(200, historical.view(projectId, endpoint, Math.max(1, Math.floor(Number(searchParams.get('page'))) || 1),
          searchParams.get('filter') ?? 'Pending'));
      }
      if (req.method !== 'POST' || !origins.includes(req.headers.origin)) return respond(403, { error: 'Submit imports from the local workspace.' });
      if (!endpoint && req.headers['content-type'] === 'application/octet-stream') {
        const data = await readBody(uploadLimit);
        const { conversation, order, timezone, source, mode } = Object.fromEntries(searchParams);
        return respond(200, historical.upload(projectId, searchParams.get('kind'), searchParams.get('name'), data,
          { conversation, order, timezone, source, mode }));
      }
      if (req.headers['content-type'] !== 'application/json') return respond(415, { error: 'Choose a supported import request.' });
      const body = JSON.parse((await readBody(128000)).toString('utf8'));
      if (endpoint === 'google') {
        if (!googleClientId) return respond(503, { error: 'Google sign-in is not configured. Upload an exported copy.' });
        const snapshot = await googleSnapshot(body.url, body.token);
        return respond(200, historical.google(projectId, snapshot));
      }
      if (endpoint === 'preview') return respond(200, historical.mapRows(projectId, body, false));
      const operations = {
        stage: () => historical.mapRows(projectId, body, true),
        review: () => historical.review(projectId, { ...body, projectTimezone: project.timezone }),
        retry: () => historical.retry(projectId, body.id)
      };
      if (!Object.hasOwn(operations, endpoint)) return respond(404, { error: 'Import action unavailable.' });
      return respond(200, command(path, body, operations[endpoint]));
    }
    const sourcePath = path.match(/^\/api\/projects\/([\w-]+)\/sources(?:\/([\w-]+)(\/file)?)?$/);
    if (sourcePath) {
      const [, projectId, versionId, download] = sourcePath;
      if (!projectFor(projectId)) return respond(404, { error: 'Project unavailable.' });
      if (req.method === 'GET' && versionId) {
        const source = download ? contracts.storedVersion(projectId, versionId) : contracts.sourceView(projectId, versionId);
        if (!source) return respond(404, { error: 'Source unavailable.' });
        if (!download) return respond(200, source);
        res.writeHead(200, {
          'Content-Type': types[source.type], 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(source.name).replaceAll("'", '%27')
        });
        return res.end(source.bytes);
      }
      if (req.method !== 'POST' || versionId || req.headers['content-type'] !== 'application/octet-stream' || !origins.includes(req.headers.origin)) {
        return respond(403, { error: 'Upload from the local workspace.' });
      }
      if (Number(req.headers['content-length']) > uploadLimit) return respond(413, { error: 'Choose a file no larger than 25 MB.' });
      const parts = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > uploadLimit) return respond(413, { error: 'Choose a file no larger than 25 MB.' });
        parts.push(chunk);
      }
      return respond(200, contracts.upload(projectId, searchParams.get('name'), searchParams.get('purpose'), searchParams.get('source'), parts));
    }
    if (req.method === 'GET' && Object.hasOwn(assets, path)) {
      const [file, type] = assets[path];
      return respond(200, readFileSync(new URL('./public/' + file, import.meta.url)), type);
    }
    const match = path.match(/^\/api\/projects(?:\/([\w-]+)(?:\/([a-z]+))?)?$/);
    if (!match) return respond(404, { error: 'Page unavailable.' });
    const [, id, kind] = match;
    const project = id && projectFor(id);
    if (id && !project) return respond(404, { error: 'Project unavailable.' });
    if (req.method === 'GET' && !kind) {
      return respond(200, project ? snapshot(project) : db.prepare('SELECT p.id,p.name FROM projects p JOIN memberships m ON m.project=p.id WHERE m.actor=? ORDER BY p.rowid').all(actor));
    }
    if (req.method !== 'POST' || (id && !kind)) return respond(405, { error: 'Action unavailable.' });
    if (req.headers['content-type'] !== 'application/json' || !origins.includes(req.headers.origin)) {
      return respond(403, { error: 'Submit actions from the local workspace.' });
    }
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 128000) return respond(413, { error: 'This submission is too large.' });
    }
    const body = JSON.parse(raw);
    const result = command(path, body, () => project ? { id: changeRecord(project, kind, body) } : createProject(body));
    respond(200, result);
  } catch (error) {
    if (error.code?.startsWith('ERR_SQLITE')) return respond(500, { error: 'The workspace could not save the operation.' });
    respond(error.status ?? 400, { error: error.message });
  }
});
server.listen(port, '127.0.0.1', () => console.log(`Remodel Workspace at http://127.0.0.1:${server.address().port}`));
