import { createHash, randomUUID } from 'node:crypto';
import { candidates, checkUpload, extract, parserVersion, scheduleLines } from './agreements.mjs';
import { cents } from './domain.mjs';

export function contractService({ db, actor, clean, date, required, records, put, audit }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agreement_sources (
      id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL, purpose TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agreement_versions (
      id TEXT PRIMARY KEY, source TEXT NOT NULL REFERENCES agreement_sources(id), version INTEGER NOT NULL,
      hash TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, bytes BLOB NOT NULL, captured TEXT NOT NULL,
      actor TEXT NOT NULL, parser INTEGER NOT NULL, status TEXT NOT NULL, evidence TEXT, error TEXT,
      UNIQUE(source, version), UNIQUE(source, hash)
    );
  `);
  const readVersion = db.prepare(`SELECT v.*,s.project FROM agreement_versions v
    JOIN agreement_sources s ON s.id=v.source WHERE s.project=? AND v.id=?`);
  const json = JSON.stringify;
  const now = () => new Date().toISOString();
  function offset(date, days) {
    if (!date) return null;
    const shifted = new Date(date + 'T00:00:00Z');
    shifted.setUTCDate(shifted.getUTCDate() + days);
    return shifted.toISOString().slice(0, 10);
  }
  let busy = false;
  db.exec("UPDATE agreement_versions SET status='Queued' WHERE status='Processing'");
  async function work() {
    if (busy) return;
    busy = true;
    try {
      const next = db.prepare("SELECT id,type,bytes FROM agreement_versions WHERE status='Queued' ORDER BY rowid LIMIT 1");
      let job;
      while ((job = next.get())) {
        db.prepare("UPDATE agreement_versions SET status='Processing' WHERE id=?").run(job.id);
        try {
          const evidence = await extract(job.type, job.bytes);
          db.prepare("UPDATE agreement_versions SET status='Ready',evidence=?,error=NULL WHERE id=?").run(json(evidence), job.id);
        } catch {
          db.prepare("UPDATE agreement_versions SET status='Needs attention',error=? WHERE id=?")
            .run('Extraction failed. Try a fresh, unlocked export within the format limits, retry, or enter terms manually.', job.id);
        }
      }
    } finally { busy = false; }
  }
  function upload(project, name, purpose, source, parts) {
    if (!['Agreement', 'Amendment'].includes(purpose)) throw new Error('Choose agreement or amendment.');
    const originalName = required(name, 'the filename');
    const bytes = Buffer.concat(parts);
    const type = checkUpload(originalName, bytes);
    const hash = createHash('sha256').update(bytes).digest('hex');
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = source
        ? db.prepare('SELECT id FROM agreement_sources WHERE id=? AND project=? AND purpose=?').get(source, project, purpose)
        : db.prepare('SELECT id FROM agreement_sources WHERE project=? AND purpose=? AND name=?').get(project, purpose, originalName);
      if (source && !existing) throw new Error('That source is unavailable.');
      const replay = source
        ? db.prepare('SELECT id FROM agreement_versions WHERE source=? AND hash=?').get(source, hash)
        : db.prepare(`SELECT v.id FROM agreement_versions v JOIN agreement_sources s ON s.id=v.source
          WHERE s.project=? AND s.purpose=? AND v.hash=?`).get(project, purpose, hash);
      if (replay) {
        db.exec('COMMIT');
        return { id: replay.id, reused: true };
      }
      const sourceId = existing?.id ?? randomUUID();
      if (!existing) db.prepare('INSERT INTO agreement_sources VALUES (?,?,?,?)').run(sourceId, project, originalName, purpose);
      const { version } = db.prepare('SELECT COALESCE(MAX(version),0)+1 AS version FROM agreement_versions WHERE source=?').get(sourceId);
      const id = randomUUID();
      db.prepare(`INSERT INTO agreement_versions (id,source,version,hash,name,type,bytes,captured,actor,parser,status)
        VALUES (?,?,?,?,?,?,?,?,?,?,'Queued')`).run(id, sourceId, version, hash, originalName, type, bytes, now(), actor, parserVersion);
      audit(project, id, 'Source uploaded', null, { title: originalName, version, hash });
      db.exec('COMMIT');
      void work();
      return { id, reused: false };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function evidenceRef(project, body) {
    if (!body.sourceId) return null;
    const source = readVersion.get(project, body.sourceId);
    if (!source) throw new Error('That evidence version is unavailable.');
    const lines = JSON.parse(source.evidence ?? '[]');
    const indices = String(body.evidence ?? '').split(',').map(value => value.trim()).filter(Boolean);
    return {
      sourceId: source.id, logicalSource: source.source, name: source.name, version: source.version,
      excerpts: [...new Set(indices)].map(value => {
        const index = Number(value) - 1;
        if (!/^\d+$/.test(value) || !lines[index]) throw new Error('Choose excerpt numbers shown in this source version.');
        return { locator: lines[index].locator, index };
      })
    };
  }
  function save(project, id, event, before, after) {
    const { id: ignoredId, version, ...previous } = before;
    db.prepare('UPDATE records SET data=?,version=version+1 WHERE project=? AND id=?').run(json(after), project, id);
    audit(project, id, event, previous, after);
  }
  function find(project, kind, id) {
    return records(project, kind).find(record => record.id === id);
  }
  function readEditable(project, kind, body) {
    const record = find(project, kind, body.id);
    if (!record) throw new Error('This record is unavailable.');
    if (record.version !== body.version) throw Object.assign(new Error('The record changed. Review the latest version.'), { status: 409 });
    return record;
  }
  function details(record) {
    const { id, version, ...data } = record;
    return data;
  }
  function agreement(project, body) {
    const prior = body.id && readEditable(project, 'agreement', body);
    if (prior && prior.status !== 'Draft') throw new Error('Confirmed baselines are frozen. Record an amendment to change agreed terms.');
    const total = cents(body.total, true);
    const schedule = scheduleLines(body.schedule, total, date);
    const terms = {
      title: required(body.title, 'a contract package name'),
      vendor: required(body.vendor, 'the contractor or trade'), room: clean(body.room), trade: clean(body.trade),
      scope: clean(body.scope, 16000), exclusions: clean(body.exclusions, 16000),
      allowances: clean(body.allowances, 16000), options: clean(body.options, 16000),
      fees: clean(body.fees, 16000), total, effective: date(body.effective),
      decisions: clean(body.decisions, 4000).split(/\r?\n/).map(line => line.trim()).filter(Boolean),
      schedule, source: evidenceRef(project, body), status: 'Draft'
    };
    if (terms.source && db.prepare('SELECT purpose FROM agreement_sources WHERE id=?').get(terms.source.logicalSource).purpose !== 'Agreement') {
      throw new Error('Select an agreement source for the original baseline.');
    }
    const warnings = issues(terms);
    const overlaps = records(project, 'agreement').filter(item => item.status === 'Confirmed' &&
      (!item.room || !terms.room || item.room === terms.room) &&
      (!item.trade || !terms.trade || item.trade.toLowerCase() === terms.trade.toLowerCase())).map(item => item.title);
    if (body.action === 'confirm') {
      const samePackage = records(project, 'agreement').some(item => item.status === 'Confirmed' &&
        item.title.toLowerCase() === terms.title.toLowerCase() && item.vendor.toLowerCase() === terms.vendor.toLowerCase() &&
        item.room === terms.room && item.trade.toLowerCase() === terms.trade.toLowerCase());
      if (samePackage) throw new Error('This package already has a confirmed baseline. Record an amendment to update its terms.');
      if (!terms.effective && body.unknownEffective !== 'yes') throw new Error('Enter an effective date or explicitly mark it unknown.');
      if ((warnings.length || overlaps.length) && body.acknowledged !== 'yes') {
        throw new Error([...warnings, ...(overlaps.length ? ['Review possible scope overlap with ' + overlaps.join(', ') + '.'] : []), 'Acknowledge these items to confirm.'].join(' '));
      }
      terms.status = 'Confirmed';
      terms.confirmed = now();
      terms.confirmedBy = actor;
      terms.warnings = warnings;
      terms.overlaps = overlaps;
      terms.baselineLines = ['scope', 'exclusions', 'allowances', 'options', 'fees'].flatMap(section =>
        terms[section].split(/\r?\n/).map(line => line.trim()).filter(Boolean)
          .map(text => ({ id: randomUUID(), section, text })));
      terms.costId = put(project, 'cost', { title: terms.title, status: 'Committed', vendor: terms.vendor,
        category: 'Contract work', room: terms.room, amount: total, date: null, agreement: true });
      terms.decisionIds = [...new Set(terms.decisions)].map(title => put(project, 'decision', {
        title, detail: 'From contract package ' + terms.title, source: terms.source, room: terms.room,
        owner: 'Homeowner', date: null, status: 'Open'
      }));
      terms.schedule = schedule.map(line => {
        const milestoneId = put(project, 'milestone', { title: line.title, owner: terms.vendor,
          detail: line.trigger, room: terms.room, date: line.fixedDue ?? line.date, status: 'Planned' });
        return { ...line, milestoneId };
      });
    }
    if (!prior) return put(project, 'agreement', terms, terms.status === 'Confirmed' ? 'Baseline confirmed' : 'Agreement drafted');
    save(project, prior.id, terms.status === 'Confirmed' ? 'Baseline confirmed' : 'Draft updated', prior, terms);
    return prior.id;
  }
  function amendment(project, body) {
    const prior = body.id && readEditable(project, 'amendment', body);
    const baseline = find(project, 'agreement', body.packageId);
    if (!baseline || baseline.status !== 'Confirmed') throw new Error('Choose a confirmed contract package.');
    if (prior && prior.packageId !== baseline.id) throw new Error('The amendment belongs to a different package.');
    const status = required(body.status, 'a change status');
    const allowed = { Draft: ['Draft', 'Proposed', 'Approved', 'Withdrawn'], Proposed: ['Proposed', 'Approved', 'Rejected', 'Withdrawn'] };
    if (prior ? !allowed[prior.status]?.includes(status) : !['Draft', 'Proposed', 'Approved'].includes(status)) {
      throw new Error('That amendment transition is unavailable.');
    }
    if (!['Addition', 'Deletion', 'Substitution', 'Credit', 'Schedule only'].includes(body.type)) throw new Error('Choose a change type.');
    const adds = cents(body.adds, true) ?? 0;
    const credits = cents(body.credits, true) ?? 0;
    const pending = body.pricing === 'pending';
    if (body.type === 'Schedule only' && (adds || credits || pending)) throw new Error('Use zero cost for a schedule-only change.');
    const effective = date(body.effective);
    const proposed = date(body.proposed);
    const approved = date(body.approved);
    const source = evidenceRef(project, body);
    const supersedes = body.supersedes && find(project, 'amendment', body.supersedes);
    if (body.supersedes && (!supersedes || supersedes.status !== 'Approved' || supersedes.packageId !== baseline.id)) {
      throw new Error('Select an approved change from the same package to supersede.');
    }
    const milestone = body.milestone && find(project, 'milestone', body.milestone);
    if (body.milestone && (!milestone || !baseline.schedule.some(line => line.milestoneId === milestone.id))) {
      throw new Error('Choose a milestone from this contract schedule.');
    }
    const baselineLine = body.baselineLineId && baseline.baselineLines?.find(line => line.id === body.baselineLineId);
    if (body.baselineLineId && !baselineLine) throw new Error('Choose a scope line from the confirmed baseline.');
    const newDate = date(body.newDate);
    if (newDate && !milestone) throw new Error('Choose the milestone affected by the date change.');
    const change = {
      title: required(body.title, 'an amendment title'), packageId: baseline.id, type: body.type,
      scope: required(body.scope, 'the change in scope or timing'), reason: clean(body.reason),
      baselineLine: baselineLine?.text ?? clean(body.baselineLine),
      baselineLineId: baselineLine?.id ?? null, adds, credits, pending, net: pending ? null : adds - credits,
      proposed, approved, effective, source, status, supersedes: supersedes?.id ?? null,
      milestoneId: milestone?.id ?? null, newDate, timing: clean(body.timing),
      approvedBy: null, externalApproval: clean(body.externalApproval), recorded: now()
    };
    if (status === 'Approved') {
      if (!effective && body.unknownEffective !== 'yes') throw new Error('Enter an effective date or explicitly mark it unknown.');
      if (!pending && body.type !== 'Schedule only' && !clean(body.adds) && !clean(body.credits)) {
        throw new Error('Enter the approved cost change, zero for no cost, or mark pricing pending.');
      }
      const cost = find(project, 'cost', baseline.costId);
      const previousNet = supersedes?.net ?? 0;
      const delta = (change.net ?? 0) - previousNet;
      const next = cost.amount === null ? null : cost.amount + delta;
      if (next !== null && next < 0) throw new Error('This credit would make the contract value negative.');
      const paid = records(project, 'payment').filter(payment => payment.costId === cost.id).reduce((sum, payment) => sum + payment.amount, 0);
      if ((next !== null && next < paid) || (delta < 0 && paid > 0)) {
        if (body.acknowledged !== 'yes') throw new Error('The change affects a package with settled payments. Review and acknowledge the impact.');
      }
      if (supersedes) save(project, supersedes.id, 'Amendment superseded', supersedes, { ...details(supersedes), status: 'Superseded' });
      for (const milestoneId of new Set([supersedes?.milestoneId, newDate ? milestone?.id : null].filter(Boolean))) {
        const current = find(project, 'milestone', milestoneId);
        const baseLine = baseline.schedule.find(line => line.milestoneId === milestoneId);
        const nextApproved = records(project, 'amendment').filter(item => item.status === 'Approved' &&
          item.milestoneId === milestoneId && item.newDate).sort((a, b) => (a.approvalSequence ?? 0) - (b.approvalSequence ?? 0)).at(-1);
        const target = milestoneId === milestone?.id && newDate ? newDate : nextApproved?.newDate ?? baseLine.fixedDue ?? baseLine.date;
        if (current.date !== target) save(project, milestoneId, 'Amendment schedule revised', current, { ...details(current), date: target });
      }
      change.approvalSequence = db.prepare('SELECT COALESCE(MAX(id), 0)+1 AS next FROM audit').get().next;
      if (delta && next !== null) save(project, cost.id, 'Commitment revised', cost, { ...details(cost), amount: next });
      change.approvedBy = actor;
      change.approvedRecorded = now();
    }
    if (!prior) return put(project, 'amendment', change, status === 'Approved' ? 'Amendment approved' : 'Amendment ' + status.toLowerCase());
    save(project, prior.id, 'Amendment ' + status.toLowerCase(), prior, change);
    return prior.id;
  }

  function issues(terms) {
    const result = [];
    if (terms.total === null) result.push('Contract total is unknown.');
    if (terms.schedule.some(line => line.relative?.event === 'effective date') && !terms.effective) result.push('An effective-date payment has no known effective date.');
    if (terms.schedule.some(line => line.amount === null || !line.trigger)) result.push('A payment line has an unknown amount or missing trigger.');
    if (terms.total !== null && terms.schedule.reduce((sum, line) => sum + (line.amount ?? 0), 0) !== terms.total) result.push('Payment schedule does not match the contract total.');
    if (terms.options) result.push('Review elected or unconfirmed options.');
    if (terms.exclusions) result.push('Review exclusions and owner-supplied items.');
    return result;
  }
  function sourceView(project, id) {
    const source = readVersion.get(project, id);
    if (!source) return null;
    const evidence = JSON.parse(source.evidence ?? '[]');
    const older = db.prepare('SELECT evidence FROM agreement_versions WHERE source=? AND version<? AND status=\'Ready\' ORDER BY version DESC LIMIT 1').get(source.source, source.version);
    const previous = JSON.parse(older?.evidence ?? '[]');
    const evidenceKey = line => line.text;
    const old = new Set(previous.map(evidenceKey));
    const current = new Set(evidence.map(evidenceKey));
    const differences = evidence.length && older ? {
      added: evidence.filter(line => !old.has(evidenceKey(line))).length,
      removed: previous.filter(line => !current.has(evidenceKey(line))).length
    } : null;
    const { bytes, evidence: raw, ...metadata } = source;
    return { ...metadata, evidence, candidates: candidates(evidence), differences };
  }
  function snapshot(project, today) {
    const sources = db.prepare(`SELECT v.id,v.source,v.version,v.name,v.status,v.captured,v.error,s.purpose
      FROM agreement_versions v JOIN agreement_sources s ON s.id=v.source WHERE s.project=? ORDER BY v.rowid DESC`).all(project);
    const milestones = records(project, 'milestone');
    const costs = records(project, 'cost');
    const payments = records(project, 'payment');
    const amendments = records(project, 'amendment');
    const agreements = records(project, 'agreement').map(item => {
      const changes = amendments.filter(change => change.packageId === item.id);
      const approved = changes.filter(change => change.status === 'Approved');
      const cost = costs.find(cost => cost.id === item.costId);
      const settlements = payments.filter(payment => payment.costId === item.costId);
      const paid = settlements.reduce((sum, payment) => sum + payment.amount, 0);
      return { ...item, warnings: issues(item), paid, revised: cost?.amount ?? null,
        remaining: cost?.amount == null ? null : Math.max(0, cost.amount - paid),
        approvedDelta: approved.reduce((sum, change) => sum + (change.net ?? 0), 0),
        pendingDelta: changes.filter(change => change.status === 'Proposed').reduce((sum, change) => sum + (change.net ?? 0) -
          (approved.find(item => item.id === change.supersedes)?.net ?? 0), 0),
        unresolved: changes.filter(change => ['Draft', 'Proposed'].includes(change.status) || (change.status === 'Approved' && change.pending)).length,
        schedule: item.schedule.map(line => {
          const milestone = milestones.find(entry => entry.id === line.milestoneId);
          const schedulePaid = settlements.filter(payment => payment.scheduleId === line.milestoneId).reduce((sum, payment) => sum + payment.amount, 0);
          const milestoneDate = milestone?.date ?? line.fixedDue ?? line.date;
          const verified = milestone?.status === 'Verified complete';
          const relativeBase = line.relative?.event === 'effective date' ? item.effective : verified ? milestone.completed : null;
          const contractualDate = line.relative ? offset(relativeBase, line.relative.days) : line.fixedDue && milestoneDate;
          const forecastDate = contractualDate ?? (line.relative?.event === 'verification' ? offset(milestoneDate, line.relative.days) : milestoneDate);
          const eligible = line.fixedDue || line.relative ? !!contractualDate && contractualDate <= today : !!line.trigger && verified;
          return { ...line, forecastDate, eligible, paid: schedulePaid };
        }) };
    });
    return { sources, agreements, amendments };
  }
  function retry(project, id) {
    const source = readVersion.get(project, id);
    if (!source || source.status !== 'Needs attention') throw new Error('This import is unavailable for retry.');
    db.prepare("UPDATE agreement_versions SET status='Queued',error=NULL WHERE id=?").run(id);
    setImmediate(() => void work());
    return id;
  }
  setImmediate(() => void work());
  return { upload, sourceView, storedVersion: (project, id) => readVersion.get(project, id), snapshot, agreement, amendment, retry };
}
