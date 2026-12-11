import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { googleFile, googleSnapshot } from '../google.mjs';
import { historicalService } from '../historical.mjs';
import { spreadsheetPreview } from '../intake.mjs';

const fakeToken = 'synthetic-oauth-token';
const id = 'synthetic-file-id';

test('Google snapshot adapters use GET, preserve native locators and save versioned evidence', async () => {
  const calls = [];
  const google = async (url, options) => {
    calls.push(new URL(url));
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer ' + fakeToken);
    assert.equal(options.redirect, 'error');
    const endpoint = new URL(url);
    if (endpoint.hostname === 'docs.googleapis.com') return Response.json({
      title: 'Synthetic decisions', revisionId: 'revision-a', tabs: [{ tabProperties: { title: 'Kitchen' },
        documentTab: { body: { content: [{ startIndex: 1, paragraph: { elements: [{ textRun: { content: 'Choose model D123' } }] } }] } } }]
    });
    if (endpoint.hostname === 'slides.googleapis.com') return Response.json({
      title: 'Synthetic deck', slides: [{ pageElements: [{ objectId: 'object1',
        shape: { text: { textElements: [{ textRun: { content: 'Model B' } }, { textRun: { content: ' — preferred' } }] } } }] }]
    });
    if (!endpoint.searchParams.has('ranges')) return Response.json({ properties: { title: 'Synthetic ledger' },
      sheets: [{ properties: { title: 'Costs', gridProperties: { rowCount: 10, columnCount: 5 } } }] });
    return Response.json({ sheets: [{ properties: { title: 'Costs' }, data: [{ rowData: [
      { values: [{ effectiveValue: { stringValue: 'Expense' } }, { effectiveValue: { stringValue: 'Amount' } }] },
      { values: [{ effectiveValue: { stringValue: 'Vendor' } }, { userEnteredValue: { formulaValue: '=10+10' } }] }
    ] }] }] });
  };
  assert.throws(() => googleFile('https://example.com/document/d/' + id));
  const docs = await googleSnapshot('https://docs.google.com/document/d/' + id + '/edit', fakeToken, google);
  assert.equal(docs.evidence[0].locator, 'Kitchen · paragraph 1 · offset 1');
  const slides = await googleSnapshot('https://docs.google.com/presentation/d/' + id + '/edit', fakeToken, google);
  assert.equal(slides.evidence[0].locator, 'Slide 1 · object object1');
  assert.equal(slides.evidence[0].text, 'Model B — preferred');
  const sheets = await googleSnapshot('https://docs.google.com/spreadsheets/d/' + id + '/edit', fakeToken, google);
  assert.equal(calls[3].searchParams.get('ranges'), "'Costs'");
  assert.match(spreadsheetPreview(sheets.sheets[0], { header: 1, first: 2, last: 2, dateOrder: '',
    mapping: { description: '0', amount: '1' } })[0].issues[0], /no usable cached value/);
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY); INSERT INTO projects VALUES ('project-a'), ('project-b');");
  const service = historicalService({ db, actor: 'owner', clean: String, audit() {} });
  const first = service.google('project-a', docs);
  assert.deepEqual(service.google('project-a', docs), { id: first.id, reused: true });
  const updated = { ...docs, revision: 'revision-b', evidence: [{ ...docs.evidence[0], text: 'Choose model D124' }] };
  const next = service.google('project-a', updated);
  assert.notEqual(first.id, next.id);
  assert.equal(service.view('project-a', next.id).review[0].data.previous, 'Choose model D123');
  assert.equal(service.view('project-a', first.id).evidence[0].text, 'Choose model D123');
  assert.throws(() => service.view('project-b', next.id), { status: 404 });
  assert.equal(service.lookup('project-a', next.id).original.includes(Buffer.from(fakeToken)), false);
});
