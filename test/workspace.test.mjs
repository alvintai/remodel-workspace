import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cents, totals } from '../domain.mjs';

test('AT-06 arithmetic treats a deposit as cash against its existing cost', () => {
  const costs = [
    { id: 'contract', amount: cents('103500'), status: 'Committed' },
    { id: 'appliances', amount: cents('12000'), status: 'Committed' },
    { id: 'storage', amount: cents('2000'), status: 'Estimated' }
  ];
  const payments = [
    { costId: 'contract', amount: cents('10000'), date: '2026-01-01' },
    { costId: 'appliances', amount: cents('5000'), date: '2026-01-01' }
  ];
  assert.deepEqual(totals(costs, payments, cents('120000'), '2026-01-01'), {
    paid: cents('15000'), forecast: cents('117500'), committed: cents('115500'),
    outstanding: cents('100500'), headroom: cents('2500'), unknown: 0, discrepancies: 0
  });
  assert.throws(() => cents('2.345'));
  assert.equal(cents('0.29'), 29);
});

test('manual workspace and contract workflows preserve project boundaries, history and exact-once effects', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'remodel-test-'));
  let child;
  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
  t.after(async () => { await stop(); await rm(directory, { recursive: true, force: true }); });
  async function start() {
    child = spawn(process.execPath, ['server.mjs'], {
      env: { ...process.env, PORT: '0', REMODEL_DB: join(directory, 'workspace.sqlite') },
      stdio: ['ignore', 'pipe', 'inherit']
    });
    const [output] = await Promise.race([
      once(child.stdout, 'data'),
      once(child, 'exit').then(([code]) => { throw new Error(`Server exited before listening (code ${code}).`); })
    ]);
    return String(output).trim().split(' ').at(-1);
  }
  let host = await start();
  async function request(path, payload, status = 200) {
    const response = await fetch(host + '/api/projects' + path, payload && {
      method: 'POST', headers: { Origin: host, 'Content-Type': 'application/json' },
      body: JSON.stringify({ commandId: randomUUID(), ...payload })
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  assert.match(await (await fetch(host)).text(), /Remodel Workspace/);
  const projectInput = { name: 'Synthetic remodel', timezone: 'America/Los_Angeles', phase: 'Rough-in', rooms: 'Kitchen, Bath', budget: '120000' };
  const { id } = await request('', projectInput);
  const other = await request('', { ...projectInput, name: 'Other project' });
  const project = '/' + id;
  const get = () => request(project);
  const apply = (kind, body, status) => request(project + '/' + kind, body, status);

  assert.ok((await get()).checklist.some(item => item.room === 'Kitchen' && item.phase === 'Rough-in'));
  const decision = await apply('decision', { title: 'Choose an appliance model' });
  await apply('decision', { ...decision, version: 1, status: 'Decided', outcome: 'Model A', actualBy: 'Owner' });
  await apply('decision', { ...decision, version: 1, status: 'Canceled' }, 409);
  await apply('decision', { ...decision, version: 2, status: 'Reopened' });
  await apply('decision', { ...decision, version: 3, status: 'Decided', outcome: 'Model B' });
  const milestone = await apply('milestone', { title: 'Inspection' });
  await apply('milestone', { ...milestone, version: 1, status: 'Ready for verification' });
  await apply('milestone', { ...milestone, version: 2, status: 'Verified complete', effective: '2026-01-02', outcome: 'Inspection logged' });
  assert.equal((await get()).totals.paid, 0);
  const cost = await apply('cost', { title: 'Contract work', category: 'Contract', status: 'Committed', amount: '100000' });
  const payment = { commandId: randomUUID(), costId: cost.id, type: 'Payment', amount: '10000', date: '2026-01-01' };
  await request('/' + other.id + '/payment', payment, 400);
  const [first, duplicate] = await Promise.all([apply('payment', payment), apply('payment', payment)]);
  assert.deepEqual(first, duplicate);
  await apply('payment', { costId: cost.id, type: 'Refund', amount: '500', date: '2026-01-02' });

  await stop();
  host = await start();
  const reopened = await get();
  assert.equal(reopened.totals.paid, cents('9500'));
  assert.equal(reopened.totals.outstanding, cents('90500'));
  assert.equal(reopened.totals.forecast, cents('100000'));
  assert.equal(reopened.payments.length, 2);
  assert.deepEqual(reopened.history.filter(event => event.event === 'Decided').map(event => event.after.outcome), ['Model B', 'Model A']);
  assert.equal(reopened.decisions[0].effective, null);
  assert.equal((await request('/' + other.id)).money.length, 0);
  const upload = async (name, body, purpose = 'Agreement', extra = {}) => {
    const query = new URLSearchParams({ name, purpose, ...extra });
    const response = await fetch(host + '/api/projects' + project + '/sources?' + query, {
      method: 'POST', headers: { Origin: host, 'Content-Type': 'application/octet-stream' }, body
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const document = 'Contract total: $100,000\nExclusions: owner supplies finish materials\nDeposit: $10,000\nMilestone: 90%';
  const version = await upload('agreement.txt', document);
  assert.equal(version.reused, false);
  assert.deepEqual(await upload('same-bytes.txt', document), { id: version.id, reused: true });
  const review = await request(project + '/sources/' + version.id);
  assert.equal(review.status, 'Ready');
  assert.deepEqual(review.candidates.map(item => [item.field, item.locator]), [
    ['Total', 'Line 1'], ['Scope', 'Line 2'], ['Payment', 'Line 3'], ['Payment', 'Line 4']
  ]);
  await request('/' + other.id + '/sources/' + version.id, undefined, 404);
  assert.equal(await (await fetch(host + '/api/projects' + project + '/sources/' + version.id + '/file')).text(), document);
  const contract = {
    title: 'Kitchen build', vendor: 'Synthetic builder', room: 'Kitchen', trade: 'Contractor',
    exclusions: 'Owner supplies finish materials', sourceId: version.id, evidence: '1,2,3,4',
    total: '100000', schedule: 'Deposit | 10000 | Due 2026-01-01 |\nFinal draw | 90% | | 2027-03-10'
  };
  const draft = await apply('agreement', { ...contract, action: 'draft' });
  assert.equal((await get()).totals.committed, cents('100000'));
  assert.match((await get()).agreements[0].warnings.join(' '), /missing trigger/);
  await apply('agreement', { ...draft, ...contract, version: 1, action: 'confirm', unknownEffective: 'yes' }, 400);
  const confirmation = { ...draft, ...contract, version: 1, action: 'confirm', acknowledged: 'yes', unknownEffective: 'yes',
    schedule: 'Deposit | 10000 | Due 2026-01-01 |\nFinal draw | 90% | Inspection and punch-list sign-off | 2027-03-10' };
  await apply('agreement', confirmation);
  await apply('agreement', { ...confirmation, id: undefined, version: undefined }, 400);
  const baseline = (await get()).agreements[0];
  assert.equal(baseline.status, 'Confirmed');
  assert.equal(baseline.schedule[0].eligible, true);
  const draw = baseline.schedule[1].milestoneId;
  assert.equal(baseline.schedule[1].eligible, false);
  await apply('milestone', { id: draw, version: 1, status: 'Ready for verification' });
  await apply('milestone', { id: draw, version: 2, status: 'Verified complete', effective: '2026-01-03', outcome: 'Inspection and punch list verified' });
  assert.equal((await get()).agreements[0].schedule[1].eligible, true);
  assert.equal((await get()).agreements[0].paid, 0);
  await apply('payment', { costId: baseline.costId, scheduleId: baseline.schedule[0].milestoneId,
    type: 'Payment', amount: '10000', date: '2026-01-01' });
  assert.equal((await get()).agreements[0].remaining, cents('90000'));

  const revisedUpload = await upload('renamed.txt', document + '\nScope: garage', 'Agreement', { source: review.source });
  const revision = await request(project + '/sources/' + revisedUpload.id);
  assert.equal(revision.version, 2);
  assert.deepEqual(revision.differences, { added: 1, removed: 0 });
  assert.equal((await get()).agreements[0].source.sourceId, version.id);

  const input = { title: 'Garage addition', packageId: baseline.id, type: 'Addition', scope: 'Garage trim',
    adds: '4000', milestone: draw, newDate: '2027-03-14', status: 'Proposed' };
  const change = await apply('amendment', input);
  assert.equal((await get()).agreements[0].pendingDelta, cents('4000'));
  assert.equal((await get()).agreements[0].revised, cents('100000'));
  const approval = { ...input, ...change, version: 1, status: 'Approved', unknownEffective: 'yes', commandId: randomUUID() };
  const outcomes = await Promise.all([apply('amendment', approval), apply('amendment', approval)]);
  assert.deepEqual(outcomes[0], outcomes[1]);
  await apply('amendment', { ...approval, commandId: randomUUID() }, 409);
  assert.equal((await get()).agreements[0].revised, cents('104000'));
  assert.equal((await get()).agreements[0].schedule[1].forecastDate, '2027-03-14');
  const replacement = { title: 'Revised garage work', packageId: baseline.id, scope: 'Repriced trim', type: 'Substitution',
    adds: '3500', supersedes: change.id, status: 'Approved', unknownEffective: 'yes' };
  await apply('amendment', replacement, 400);
  assert.equal((await get()).agreements[0].revised, cents('104000'));
  await apply('amendment', { ...replacement, acknowledged: 'yes' });
  const final = await get();
  assert.equal(final.agreements[0].total, cents('100000'));
  assert.equal(final.agreements[0].revised, cents('103500'));
  assert.equal(final.agreements[0].schedule[1].forecastDate, '2027-03-10');
  assert.equal(final.amendments[0].status, 'Superseded');
  assert.equal(final.history.filter(event => event.event === 'Baseline confirmed').length, 1);
  assert.equal(final.history.filter(event => event.event === 'Amendment approved').length, 2);

  const historicalUpload = async (kind, name, body, options = {}) => {
    const query = new URLSearchParams({ kind, name, ...options });
    const response = await fetch(host + '/api/projects' + project + '/intake?' + query, {
      method: 'POST', headers: { Origin: host, 'Content-Type': 'application/octet-stream' }, body
    });
    assert.equal(response.status, 200, await response.clone().text());
    const result = await response.json();
    for (let attempt = 0; attempt < 30; attempt++) {
      const view = await request(project + '/intake/' + result.id);
      if (!['Queued', 'Processing'].includes(view.status)) return { result, view };
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Import timed out');
  };
  const sheet = [
    'Description,Amount,Payee,Category,Room,Paid,Date paid,Notes',
    'Applied deposit,1500,Synthetic builder,Contract,Kitchen,Yes,2026-01-05,applies to contract',
    'Vendor installment,800,Vendor,Fixtures,Bath,No,,',
    'Permit deposit,600,City,Permits,Kitchen,Yes,2026-01-06,Refundable',
    'Subtotal,2900,,,,,,'
  ].join('\n');
  const initial = await historicalUpload('spreadsheet', 'costs.csv', sheet);
  assert.equal(initial.view.status, 'Ready');
  await request('/' + other.id + '/intake/' + initial.view.id, undefined, 404);
  const map = { id: initial.view.id, tab: 'CSV', header: 1, first: 2, last: 5, dateOrder: '',
    mapping: { description: '0', amount: '1', payee: '2', category: '3', room: '4', status: '5', paidDate: '6', notes: '7' } };
  const preview = await apply('intake/preview', map);
  assert.equal(preview.sourceTotal, cents('2900'));
  assert.equal(preview.skipped, 1);
  const staged = await apply('intake/stage', map);
  assert.deepEqual(await apply('intake/stage', map), { id: staged.id, reused: true });
  const candidates = (await request(project + '/intake/' + initial.view.id)).review;
  const reviewRow = (item, extra, expected) => apply('intake/review', { versionId: item.version, id: item.id,
    revisions: { [item.id]: item.revision }, action: 'Accepted', ...extra }, expected);
  await reviewRow(candidates[0], { title: 'Applied deposit', classification: 'paid', date: '2026-01-05', amount: '1500',
    recordTarget: 'cost:' + baseline.costId, scheduleId: baseline.schedule[0].milestoneId });
  await reviewRow(candidates[1], { title: 'Vendor installment', amount: '800' }, 400);
  await reviewRow(candidates[1], { title: 'Vendor installment', amount: '800', classification: 'obligation' });
  const beforeDeposit = (await get()).totals;
  const refundable = { title: 'Permit deposit', amount: '600', classification: 'paid', date: '2026-01-06', recoverable: '600', commandId: randomUUID() };
  const approvals = await Promise.all([reviewRow(candidates[2], refundable), reviewRow(candidates[2], refundable)]);
  assert.deepEqual(approvals[0], approvals[1]);
  const afterDeposit = (await get()).totals;
  assert.equal(afterDeposit.paid - beforeDeposit.paid, cents('600'));
  assert.equal(afterDeposit.forecast, beforeDeposit.forecast);
  const reconciled = (await request(project + '/intake/' + initial.view.id)).mappings[0];
  assert.equal(reconciled.acceptedTotal, cents('2900'));
  assert.equal(reconciled.unresolved, 0);
  assert.equal((await historicalUpload('spreadsheet', 'costs.csv', sheet)).result.reused, true);
  const changedSheet = await historicalUpload('spreadsheet', 'costs.csv', sheet.replace('installment,800', 'installment,900'));
  const diff = await apply('intake/preview', { ...map, id: changedSheet.view.id });
  assert.equal(diff.matched, 2);
  assert.equal(diff.conflicting, 1);

  const firstChat = '[1/7/26, 2:02:03 PM] Builder: Deposit reminder\nI will pay the invoice\n[1/7/26, 2:04 PM] Owner: We selected model D123';
  const settings = { conversation: 'Kitchen group', order: 'MDY', timezone: 'America/Los_Angeles' };
  const chat = await historicalUpload('whatsapp', 'chat.txt', firstChat, settings);
  assert.equal(chat.view.evidence[0].text, 'Deposit reminder\nI will pay the invoice');
  assert.match(chat.view.evidence[0].locator, /lines 1–2/);
  const newer = await historicalUpload('whatsapp', 'export2.txt', firstChat +
    '\n[1/7/26, 2:05 PM] Owner: Can you confirm the fit?\n[1/7/26, 2:05 PM] Owner: Can you confirm the fit?', settings);
  assert.equal(newer.view.summary.matched, 2);
  assert.equal(newer.view.summary.new, 2);
  assert.equal(newer.view.summary.collisions, 1);
  const snapshotBefore = await get();
  await reviewRow(chat.view.review[0], { title: 'Payment claim in chat', classification: 'evidence' });
  await reviewRow(chat.view.review[1], { title: 'Lighting model', classification: 'decided', outcome: 'Model D123',
    actualBy: 'Owner', effective: '2026-01-07' });
  const snapshotAfter = await get();
  assert.equal(snapshotAfter.totals.paid, snapshotBefore.totals.paid);
  const acceptedDecision = snapshotAfter.decisions.find(item => item.title === 'Lighting model');
  assert.equal(acceptedDecision.effective, '2026-01-07');
  assert.equal(acceptedDecision.source.intakeVersion, chat.view.id);

});
