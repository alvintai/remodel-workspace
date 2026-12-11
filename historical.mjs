import { createHash, randomUUID } from 'node:crypto';
import { a1, infer, messageKind, spreadsheet, spreadsheetPreview, utf8, whatsapp } from './intake.mjs';
import { extract, checkUpload, uploadLimit } from './agreements.mjs';
import { cents } from './domain.mjs';

const hash = input => createHash('sha256').update(input).digest('hex');
const json = JSON.stringify;
const now = () => new Date().toISOString();
const normal = value => String(value ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
const formats = { spreadsheet: ['csv', 'xlsx'], whatsapp: ['txt'], design: ['pdf', 'pptx'] };
const saveStatus = ['Pending', 'Deferred', 'Accepted', 'Linked', 'Ignored'];

export function historicalService({ db, actor, clean, date, required, records, put, audit }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS intake_sources (
      id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), kind TEXT NOT NULL, identity TEXT NOT NULL,
      UNIQUE(project,kind,identity)
    );
    CREATE TABLE IF NOT EXISTS intake_versions (
      id TEXT PRIMARY KEY, source TEXT NOT NULL REFERENCES intake_sources(id), number INTEGER NOT NULL, fingerprint TEXT NOT NULL,
      name TEXT NOT NULL, format TEXT NOT NULL, captured TEXT NOT NULL, actor TEXT NOT NULL, status TEXT NOT NULL,
      original BLOB NOT NULL, options TEXT NOT NULL, payload TEXT, summary TEXT, error TEXT, parser INTEGER NOT NULL DEFAULT 1,
      UNIQUE(source,number)
    );
    CREATE INDEX IF NOT EXISTS intake_fingerprints ON intake_versions(source,fingerprint);
    CREATE TABLE IF NOT EXISTS intake_candidates (
      id TEXT PRIMARY KEY, version TEXT NOT NULL REFERENCES intake_versions(id), key TEXT NOT NULL, data TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Pending', revision INTEGER NOT NULL DEFAULT 1, result TEXT,
      UNIQUE(version,key)
    );
    CREATE TABLE IF NOT EXISTS intake_messages (
      source TEXT NOT NULL REFERENCES intake_sources(id), fingerprint TEXT NOT NULL, occurrence INTEGER NOT NULL,
      version TEXT NOT NULL REFERENCES intake_versions(id), PRIMARY KEY(source,fingerprint,occurrence)
    );
    CREATE TABLE IF NOT EXISTS intake_mappings (
      id TEXT PRIMARY KEY, version TEXT NOT NULL REFERENCES intake_versions(id), fingerprint TEXT NOT NULL, data TEXT NOT NULL,
      UNIQUE(version,fingerprint)
    );
    UPDATE intake_versions SET status='Queued' WHERE status='Processing';
  `);
  const scoped = db.prepare(`SELECT v.*,s.project,s.kind,s.identity FROM intake_versions v
    JOIN intake_sources s ON s.id=v.source WHERE s.project=? AND v.id=?`);
  const stage = db.prepare('INSERT OR IGNORE INTO intake_candidates(id,version,key,data) VALUES(?,?,?,?)');
  const parseRow = row => ({ ...row, data: JSON.parse(row.data), result: row.result ? JSON.parse(row.result) : null });
  const queue = version => db.prepare('SELECT * FROM intake_candidates WHERE version=? ORDER BY rowid').all(version).map(parseRow);
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function insert(project, kind, identity, name, type, bytes, options, ready = false) {
    const id = tx(() => {
      const source = db.prepare('SELECT id FROM intake_sources WHERE project=? AND kind=? AND identity=?').get(project, kind, identity)
        ?? { id: randomUUID() };
      db.prepare('INSERT OR IGNORE INTO intake_sources VALUES (?,?,?,?)').run(source.id, project, kind, identity);
      const fingerprint = hash(bytes);
      const recent = db.prepare('SELECT id,number,fingerprint FROM intake_versions WHERE source=? ORDER BY number DESC LIMIT 1').get(source.id);
      const exact = db.prepare('SELECT id,status,options FROM intake_versions WHERE source=? AND fingerprint=? ORDER BY number DESC')
        .all(source.id, fingerprint);
      const existing = kind.startsWith('google') ? (recent?.fingerprint === fingerprint ? recent : null) :
        kind === 'whatsapp' ? exact.find(item => {
          const settings = JSON.parse(item.options);
          return settings.order === options.order && settings.timezone === options.timezone;
        }) : exact[0];
      if (existing) return { id: existing.id, reused: true };
      const version = randomUUID();
      const number = (recent?.number ?? 0) + 1;
      db.prepare(`INSERT INTO intake_versions (id,source,number,fingerprint,name,format,captured,actor,status,original,options)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(version, source.id, number, fingerprint, name, type, now(), actor, 'Queued', bytes, json(options));
      audit(project, version, 'Source uploaded', null, { title: name, number, fingerprint, kind });
      if (ready) finish(scoped.get(project, version), JSON.parse(bytes.toString('utf8')));
      return { id: version, reused: false };
    });
    if (!ready && !id.reused) setImmediate(() => void work());
    return id;
  }
  function upload(project, kind, name, bytes, options) {
    if (!Object.hasOwn(formats, kind)) throw new Error('Choose a supported source type.');
    name = required(name, 'a filename');
    const type = name.split('.').at(-1).toLowerCase();
    if (!formats[kind].includes(type) || !bytes.length || bytes.length > uploadLimit) throw new Error('Use a supported, nonempty file up to 25 MB.');
    let identity = options.mode === 'new' ? randomUUID() : normal(name);
    const existingSource = options.source;
    const prior = existingSource && db.prepare('SELECT identity FROM intake_sources WHERE project=? AND kind=? AND id=?').get(project, kind, existingSource);
    if (existingSource && !prior) throw new Error('This source is unavailable.');
    if (kind === 'whatsapp') {
      const conversation = required(options.conversation, 'a stable conversation name');
      if (!['MDY', 'DMY', 'YMD'].includes(options.order) || !options.timezone) throw new Error('Confirm the conversation date order and time zone.');
      try { new Intl.DateTimeFormat('en-US', { timeZone: options.timezone }); } catch { throw new Error('Choose a valid IANA time zone.'); }
      identity = normal(conversation);
      const source = db.prepare('SELECT id FROM intake_sources WHERE project=? AND kind=? AND identity=?').get(project, kind, identity);
      if (source) {
        const version = db.prepare(`SELECT options FROM intake_versions WHERE source=? AND status='Ready' ORDER BY number DESC LIMIT 1`).get(source.id);
        const old = JSON.parse(version?.options ?? '{}');
        if (old.timezone && (old.timezone !== options.timezone || old.order !== options.order)) {
          throw new Error('Use the existing conversation’s date order and time zone, or choose a different conversation name.');
        }
      }
    } else if (prior) identity = prior.identity;
    return insert(project, kind, identity, name, type, bytes, options);
  }
  function google(project, snapshot) {
    const { kind, id, title, ...content } = snapshot;
    const bytes = Buffer.from(json({ title, ...content }));
    if (bytes.length > uploadLimit) throw new Error('The Google snapshot exceeds 25 MB.');
    return insert(project, 'google-' + kind, id, title || 'Untitled Google file', 'json', bytes,
      { provider: 'Google', revision: snapshot.revision ?? null }, true);
  }
  function finish(version, payload) {
    let summary = {};
    if (version.kind === 'whatsapp') {
      const seen = new Map();
      let matched = 0;
      let added = 0;
      let proposed = 0;
      let collisions = 0;
      for (const message of payload.messages) {
        const fingerprint = hash(json([message.timestamp, message.timezone, normal(message.sender), message.text.normalize('NFC').trim()]));
        const occurrence = (seen.get(fingerprint) ?? 0) + 1;
        seen.set(fingerprint, occurrence);
        const result = db.prepare('INSERT OR IGNORE INTO intake_messages VALUES (?,?,?,?)')
          .run(version.source, fingerprint, occurrence, version.id);
        message.matched = !result.changes;
        if (message.matched) { matched++; continue; }
        if (occurrence > 1) collisions++;
        added++;
        const label = messageKind(message);
        if (label) {
          proposed++;
          stage.run(randomUUID(), version.id, fingerprint + ':' + occurrence, json({ type: 'evidence', label,
            text: message.text, locator: message.locator, sender: message.sender, eventDate: message.timestamp.slice(0, 10),
            timestamp: message.timestamp, timezone: message.timezone, precision: message.precision }));
        }
      }
      summary = { matched, new: added, proposed, collisions, skipped: payload.preambleLines, conflicting: 0 };
    } else if (payload.evidence) {
      const prior = db.prepare(`SELECT payload FROM intake_versions WHERE source=? AND number<? AND status='Ready' ORDER BY number DESC LIMIT 1`).get(version.source, version.number);
      const previous = JSON.parse(prior?.payload ?? '{}').evidence ?? [];
      const before = new Map(previous.map(item => [item.locator, item]));
      const after = new Set(payload.evidence.map(item => item.locator));
      const earlierText = new Map(previous.map(item => [normal(item.text), item.locator]));
      let matched = 0;
      let added = 0;
      let conflicting = 0;
      for (const [index, excerpt] of payload.evidence.entries()) {
        const earlier = before.get(excerpt.locator);
        if (earlier && json(earlier) === json(excerpt)) { matched++; continue; }
        if (earlier) conflicting++;
        else added++;
        const repeated = earlierText.get(normal(excerpt.text));
        earlierText.set(normal(excerpt.text), excerpt.locator);
        stage.run(randomUUID(), version.id, String(index), json({ type: 'evidence', label: messageKind({ ...excerpt, sender: 'Design source' }) || 'Document excerpt',
          ...excerpt, previous: earlier?.text ?? null, repeated: repeated === excerpt.locator ? null : repeated ?? null }));
      }
      summary = { matched, new: added, conflicting, removed: previous.filter(item => !after.has(item.locator)).length };
    }
    db.prepare(`UPDATE intake_versions SET status='Ready',payload=?,summary=?,error=NULL WHERE id=?`)
      .run(json(payload), json(summary), version.id);
  }
  let busy = false;
  async function work() {
    if (busy) return;
    busy = true;
    try {
      const next = db.prepare(`SELECT v.*,s.kind,s.project FROM intake_versions v JOIN intake_sources s ON s.id=v.source
        WHERE v.status='Queued' ORDER BY v.rowid LIMIT 1`);
      let version;
      while ((version = next.get())) {
        db.prepare("UPDATE intake_versions SET status='Processing' WHERE id=?").run(version.id);
        try {
          let payload;
          if (version.kind === 'spreadsheet') payload = { sheets: await spreadsheet(version.format, version.original) };
          if (version.kind === 'whatsapp') {
            const options = JSON.parse(version.options);
            payload = whatsapp(utf8(version.original), options.order, options.timezone);
          }
          if (version.kind === 'design') {
            if (version.format === 'pdf') {
              checkUpload(version.name, version.original);
              payload = { evidence: await extract('pdf', version.original) };
            } else payload = { evidence: await spreadsheet('pptx', version.original) };
          }
          tx(() => finish(version, payload));
        } catch (error) {
          db.prepare("UPDATE intake_versions SET status='Needs attention',error=? WHERE id=?")
            .run(clean(error.code ? 'The parser could not read this file. Try a fresh export.' : error.message, 180), version.id);
        }
      }
    } finally { busy = false; }
  }
  setImmediate(() => void work());

  function metadata(project) {
    return db.prepare(`SELECT v.id,v.source,v.number,v.name,v.status,v.captured,v.error,v.summary,s.kind
      FROM intake_versions v JOIN intake_sources s ON s.id=v.source WHERE s.project=? ORDER BY v.rowid DESC`)
      .all(project).map(item => ({ ...item, summary: JSON.parse(item.summary ?? '{}') }));
  }
  function lookup(project, id) {
    const version = scoped.get(project, id);
    if (!version) throw Object.assign(new Error('Import version unavailable.'), { status: 404 });
    return version;
  }
  function view(project, id, page = 1, filter = 'Pending') {
    const version = lookup(project, id);
    const payload = JSON.parse(version.payload ?? '{}');
    const { original, payload: raw, options, summary, ...meta } = version;
    const statuses = ['Pending', 'Deferred', 'Accepted', 'Linked', 'Ignored', 'All'];
    if (!statuses.includes(filter)) filter = 'Pending';
    const offset = (page - 1) * 40;
    const match = item => filter === 'All' || item.status === filter;
    const all = queue(id);
    const mappings = db.prepare('SELECT id,data FROM intake_mappings WHERE version=? ORDER BY rowid DESC').all(id);
    return { ...meta, options: JSON.parse(options), summary: JSON.parse(summary ?? '{}'),
      review: all.filter(match).slice(offset, offset + 40), reviewCount: all.filter(match).length, reviewTotal: all.length,
      sheets: payload.sheets?.map(sheet => ({ name: sheet.name, rows: sheet.rows.length, last: sheet.rows.at(-1)?.number ?? 1 })) ?? [],
      evidence: (payload.messages ?? payload.evidence ?? []).slice(offset, offset + 40),
      evidenceCount: (payload.messages ?? payload.evidence ?? []).length,
      mappings: mappings.map(row => {
        const data = JSON.parse(row.data);
        const accepted = all.filter(item => item.data.mappingId === row.id && ['Accepted', 'Linked'].includes(item.status));
        return { id: row.id, ...data, acceptedTotal: data.acceptedTotal + accepted.reduce((sum, item) => sum + (item.result?.amount ?? 0), 0),
          unresolved: all.filter(item => item.data.mappingId === row.id && ['Pending', 'Deferred'].includes(item.status)).length };
      })
    };
  }
  function sheetFor(version, name) {
    const sheet = JSON.parse(version.payload ?? '{}').sheets?.find(sheet => sheet.name === name);
    if (!sheet) throw new Error('Choose an available spreadsheet tab.');
    return sheet;
  }
  function sheetView(project, id, name, header, end) {
    const sheet = sheetFor(lookup(project, id), name);
    const matching = sheet.rows.find(row => row.number === header);
    const index = new Set();
    const samples = sheet.rows.filter(row => row.number >= header && row.number <= end).slice(0, 8);
    for (const row of [...samples, ...(matching ? [matching] : [])]) Object.keys(row.cells).forEach(key => index.add(Number(key)));
    return {
      mapping: infer(matching), samples,
      columns: Array.from({ length: Math.max(10, ...index) + 1 }, (_, index) => ({ index, label: a1(index), title: matching?.cells[index]?.value ?? '' })),
      last: sheet.rows.at(-1)?.number ?? 1
    };
  }
  function mapRows(project, body, commit) {
    const version = lookup(project, body.id);
    const sheet = sheetFor(version, body.tab);
    const rows = spreadsheetPreview(sheet, body);
    const fingerprint = hash(json([body.tab, body.header, body.first, body.last, body.dateOrder,
      Object.entries(body.mapping).sort(([left], [right]) => left.localeCompare(right))]));
    const earlierMapped = db.prepare('SELECT id,data FROM intake_mappings WHERE version=? AND fingerprint=?').get(version.id, fingerprint);
    if (commit && earlierMapped) return { id: earlierMapped.id, reused: true };
    const before = db.prepare(`SELECT c.data,c.status,c.result,c.id,c.version FROM intake_candidates c JOIN intake_versions v ON v.id=c.version
      WHERE v.source=? AND v.number<=? ORDER BY v.number DESC,c.rowid DESC`).all(version.source, version.number).map(parseRow);
    const byFingerprint = new Map();
    const byLocation = new Map();
    const byValues = new Map();
    for (const item of before) {
      if (!byFingerprint.has(item.data.fingerprint)) byFingerprint.set(item.data.fingerprint, item);
      if (!byLocation.has(item.data.locator)) byLocation.set(item.data.locator, item);
      const key = hash(json(item.data.values));
      if (!byValues.has(key)) byValues.set(key, item);
    }
    const posted = records(project, 'cost');
    const matches = new Map();
    const selectedIdentities = new Set();
    for (const cost of posted) {
      const identifier = json([normal(cost.title), normal(cost.vendor), cost.amount]);
      if (!matches.has(identifier)) matches.set(identifier, cost.id);
    }
    let matched = 0;
    let conflicting = 0;
    let added = 0;
    let skipped = 0;
    let sourceTotal = 0;
    let acceptedTotal = 0;
    const controls = [];
    const exclusions = {};
    const mappingId = randomUUID();
    for (const row of rows) {
      if (row.skip) {
        exclusions[row.skip] = (exclusions[row.skip] ?? 0) + 1;
        if (row.control !== null) controls.push({ locator: row.locator, amount: row.control });
        skipped++;
        continue;
      }
      sourceTotal += row.amount ?? 0;
      row.fingerprint = hash(json([body.tab, row.locator, row.values]));
      const exact = byFingerprint.get(row.fingerprint);
      const location = byLocation.get(row.locator);
      const moved = !location && byValues.get(hash(json(row.values)));
      const rowIdentity = json([normal(row.values.description), normal(row.values.payee), row.amount]);
      const duplicateCost = matches.get(rowIdentity);
      const repeated = selectedIdentities.has(rowIdentity);
      selectedIdentities.add(rowIdentity);
      if (exact) {
        matched++;
        const existing = exact;
        if (['Accepted', 'Linked'].includes(existing.status)) acceptedTotal += existing.result?.amount ?? 0;
        continue;
      }
      if (location || moved || duplicateCost || repeated) {
        conflicting++;
        row.issues = [...row.issues, location ? 'This source row changed since a prior mapping' : moved ? 'Identical row values appeared at another location' : 'Possible duplicate cost'];
      } else added++;
      if (commit) stage.run(randomUUID(), version.id, row.fingerprint, json({ ...row, type: 'cost', mappingId,
        previous: (location || moved)?.data.values ?? null, previousStatus: (location || moved)?.status ?? null,
        previousCandidate: (location || moved)?.id ?? null,
        suggestedCost: (location || moved)?.result?.id ?? duplicateCost ?? null, repeated: repeated || !!moved }));
    }
    const summary = { matched, new: added, conflicting, skipped, sourceTotal, acceptedTotal, controls, exclusions,
      tab: body.tab, header: body.header, first: body.first, last: body.last, mapping: body.mapping, dateOrder: body.dateOrder };
    if (!commit) return { ...summary, sample: rows.slice(0, 12) };
    db.prepare('INSERT INTO intake_mappings VALUES (?,?,?,?)').run(mappingId, version.id, fingerprint, json(summary));
    audit(project, version.id, 'Spreadsheet rows staged', null, { title: version.name, ...summary });
    return { id: mappingId, reused: false };
  }
  function review(project, body) {
    if (body.recordTarget) {
      const [recordKind, recordId] = String(body.recordTarget).split(':');
      body = { ...body, recordKind, recordId };
    }
    const version = lookup(project, body.versionId);
    const ids = body.ids ?? [body.id];
    if (!Array.isArray(ids) || !ids.length || ids.length > 100 || new Set(ids).size !== ids.length) throw new Error('Choose up to 100 distinct candidates.');
    const candidates = ids.map(id => {
      const result = db.prepare('SELECT * FROM intake_candidates WHERE version=? AND id=?').get(version.id, id);
      if (!result) throw new Error('A candidate is unavailable.');
      const item = parseRow(result);
      if (!['Pending', 'Deferred'].includes(item.status) || body.revisions?.[id] !== item.revision) {
        throw Object.assign(new Error('Candidate changed. Reload and review the latest values.'), { status: 409 });
      }
      return item;
    });
    if (!saveStatus.includes(body.action) || body.action === 'Pending') throw new Error('Choose a review action.');
    if (candidates.length > 1) {
      const first = candidates[0].data;
      if (body.action !== 'Accepted' || body.classification !== 'paid' || candidates.some(({ data }) =>
        data.type !== 'cost' || data.status !== 'paid' || data.issues.length ||
        data.mappingId !== first.mappingId || data.values.category !== first.values.category || data.values.room !== first.values.room)) {
        throw new Error('Only unambiguous paid rows in the same mapping, room and category can be accepted together.');
      }
    }
    return candidates.map(candidate => {
      const { data } = candidate;
      const source = { intakeVersion: version.id, candidateId: candidate.id, locator: data.locator, name: version.name,
        raw: data.type === 'cost' ? data.values : { sender: data.sender, timestamp: data.timestamp, timezone: data.timezone, links: data.links } };
      let result = null;
      if (body.action === 'Linked') {
        const groups = { cost: ['cost'], evidence: ['decision', 'cost', 'milestone', 'agreement', 'amendment'] };
        if (!groups[data.type].includes(body.recordKind) || !records(project, body.recordKind).some(item => item.id === body.recordId)) {
          throw new Error('Choose a matching project record.');
        }
        result = { kind: body.recordKind, id: body.recordId, source };
      }
      if (body.action === 'Accepted' && data.type === 'evidence') {
        const title = required(body.title, 'a review title');
        const decided = body.classification === 'decided';
        if ((body.classification === 'decision' || decided) && ['Selection evidence', 'Question or due date', 'Document excerpt'].includes(data.label)) {
          if (decided && data.label !== 'Selection evidence') throw new Error('Confirm an outcome only from reviewed selection evidence.');
          const outcome = decided ? required(body.outcome, 'the approved outcome') : null;
          result = { kind: 'decision', id: put(project, 'decision', { title, detail: data.text.slice(0, 4000),
            status: decided ? 'Decided' : 'Open', room: clean(body.room), owner: 'Homeowner', date: date(body.dueDate), source,
            ...(decided ? { outcome, actualBy: clean(body.actualBy), effective: date(body.effective) } : {}) }, decided ? 'Decided' : 'Created'), source };
        } else {
          result = { kind: 'importEvidence', id: put(project, 'importEvidence', { title, detail: data.text.slice(0, 4000),
            label: data.label, eventDate: data.eventDate ?? null, source }), source };
        }
      }
      if (body.action === 'Accepted' && data.type === 'cost') {
        const batch = candidates.length > 1;
        if (!['paid', 'obligation', 'estimate'].includes(body.classification)) throw new Error('Classify this item as paid, obligation, or estimate.');
        const prior = data.previousCandidate && db.prepare('SELECT status FROM intake_candidates WHERE id=?').get(data.previousCandidate);
        const reviewedRevision = ['Accepted', 'Linked'].includes(prior?.status ?? data.previousStatus);
        if (!batch && (reviewedRevision || ((data.suggestedCost || data.repeated) && !body.recordId)) &&
          body.acknowledged !== 'yes') throw new Error('Link this evidence to the prior record or confirm it represents an additional transaction or cost.');
        const title = required(batch ? data.values.description : body.title, 'a cost description');
        const amount = batch ? data.amount : cents(body.amount);
        const vendor = clean(batch ? data.values.payee : body.vendor);
        const category = clean(batch ? data.values.category : body.category) || 'Uncategorized';
        const room = clean(batch ? data.values.room : body.room);
        const paid = body.classification === 'paid';
        const paymentDate = paid ? date(batch ? data.paidDate : body.date) : null;
        const today = new Intl.DateTimeFormat('sv-SE', { timeZone: body.projectTimezone }).format(new Date());
        if (paid && (!paymentDate || paymentDate > today || amount === 0)) throw new Error('Enter a positive amount and a settled date no later than today.');
        const matched = !batch && body.recordId && records(project, 'cost').find(cost => cost.id === body.recordId);
        if (!batch && body.recordId && (!matched || !paid)) throw new Error('Apply cash only to an existing project cost.');
        const recoverable = batch ? 0 : cents(body.recoverable, true) ?? 0;
        if (recoverable && (!paid || matched || recoverable > amount)) throw new Error('Expected recovery must be within a standalone paid amount.');
        const id = matched?.id ?? put(project, 'cost', { title, vendor, category, room, date: null,
          status: paid ? 'Standalone expense' : body.classification === 'obligation' ? 'Committed' : 'Estimated',
          amount: paid ? null : amount, recoverable, source, detail: [data.values.notes, data.values.links].filter(Boolean).join('\n') });
        const scheduleId = clean(body.scheduleId);
        if (scheduleId && (!matched || !records(project, 'agreement').some(agreement => agreement.costId === id &&
          agreement.schedule.some(line => line.milestoneId === scheduleId)))) throw new Error('Choose a schedule line for the matched cost.');
        if (paid) {
          if (matched && records(project, 'payment').some(payment => payment.costId === id &&
            payment.date === paymentDate && payment.amount === amount) && body.confirmRepeated !== 'yes') {
            throw new Error('An identical payment already exists. Link the candidate, or confirm it is a separate settled payment.');
          }
          put(project, 'payment', { title, costId: id, scheduleId, date: paymentDate, amount,
            detail: data.values.notes, source }, 'Imported payment posted');
        }
        result = { kind: 'cost', id, amount, source };
      }
      db.prepare('UPDATE intake_candidates SET status=?,revision=revision+1,result=? WHERE id=?')
        .run(body.action, result && json(result), candidate.id);
      audit(project, candidate.id, 'Import candidate ' + body.action.toLowerCase(), { status: candidate.status },
        { title: clean(body.title) || data.values?.description || data.label, status: body.action, result, source });
      return { id: candidate.id, result };
    });
  }
  function retry(project, id) {
    const version = lookup(project, id);
    if (version.status !== 'Needs attention') throw new Error('Only a failed import can be retried.');
    db.prepare("UPDATE intake_versions SET status='Queued',error=NULL WHERE id=?").run(id);
    setImmediate(() => void work());
    return id;
  }
  function links(project) {
    return db.prepare(`SELECT c.result FROM intake_candidates c JOIN intake_versions v ON v.id=c.version
      JOIN intake_sources s ON s.id=v.source WHERE s.project=? AND c.status='Linked' AND c.result IS NOT NULL`)
      .all(project).map(row => JSON.parse(row.result));
  }
  return { metadata, links, upload, google, view, lookup, sheetView, mapRows, review, retry };
}
