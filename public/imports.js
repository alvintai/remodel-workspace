const names = {
  spreadsheet: 'Cost spreadsheet', whatsapp: 'WhatsApp conversation', design: 'Presentation export',
  'google-docs': 'Google Docs', 'google-slides': 'Google Slides', 'google-sheets': 'Google Sheets'
};
const fields = { amount: 'Amount', description: 'Description', payee: 'Payee', category: 'Category', room: 'Room',
  status: 'Payment status', paidDate: 'Paid date', links: 'Links', notes: 'Notes' };
let googleScript;

export function importViews({ state, project, request, heading, panel, row, button, empty, field, editor, cash, safe, load, status }) {
  const path = (suffix = '') => '/' + project() + '/intake' + suffix;
  const text = (label, key, value, required = false) => field(label, key, { value, required });
  const area = (label, key, value) => field(label, key, { type: 'textarea', value });
  const select = (label, key, choices, value) => field(label, key, { choices, value });
  const check = (label, key) => field(label, key, { type: 'checkbox' });
  const link = id => '#imports/' + id;
  const go = id => { location.hash = link(id); };
  const note = value => `<p class="review-note">${safe(value)}</p>`;
  const currency = amount => amount == null ? '' : (amount / 100).toFixed(2);
  const options = args => new URLSearchParams(args).toString();
  const labels = { matched: 'Matched', new: 'New', conflicting: 'Conflicting', skipped: 'Skipped', proposed: 'For review',
    collisions: 'Repeated identical messages kept', removed: 'Removed excerpts' };
  const countSummary = data => Object.entries(labels).filter(([key]) => Object.hasOwn(data, key))
    .map(([key, label]) => label + ' ' + data[key]).join(' · ');
  const versionLink = (id, label) => `<a href="${link(id)}">${safe(label)}</a>`;

  function upload(kind, version, paste = false) {
    const chat = kind === 'whatsapp';
    const conversation = version?.options.conversation;
    const accepts = chat ? '.txt' : kind === 'spreadsheet' ? '.csv,.xlsx' : '.pdf,.pptx';
    editor(paste ? 'Paste WhatsApp history' : 'Upload ' + (version ? 'a new version' : names[kind].toLowerCase()), [
      ...(chat ? [
        text('Conversation name (reuse for overlapping exports)', 'conversation', conversation, true),
        select('Source date order', 'order', [['MDY', 'Month / day / year'], ['DMY', 'Day / month / year'], ['YMD', 'Year / month / day']], version?.options.order),
        text('Source time zone (IANA)', 'timezone', version?.options.timezone ?? state().project.timezone, true)
      ] : []),
      paste ? area('Timestamped transcript', 'transcript', '') : field('Source file', 'file', { type: 'file', accept: accepts, required: true }),
      ...(kind === 'spreadsheet' && !version ? [select('Import as', 'mode', [['auto', 'Match an existing filename'], ['new', 'Separate source']])] : []),
      ...(kind === 'spreadsheet' ? [note('Limits are 25 MB, 20 tabs, 5,000 rows, and 100 columns per tab.')] : [])
    ], data => new Promise((resolve, reject) => {
      if (paste && !data.transcript.trim()) return reject(new Error('Paste a timestamped transcript.'));
      const source = paste ? new Blob([data.transcript], { type: 'text/plain' }) : data.file;
      const query = options({ kind, name: paste ? data.conversation + '.txt' : source.name,
        ...(version ? { source: version.source } : {}), ...(data.mode ? { mode: data.mode } : {}),
        ...(chat ? { conversation: data.conversation, order: data.order, timezone: data.timezone } : {}) });
      const upload = new XMLHttpRequest();
      upload.open('POST', '/api/projects' + path() + '?' + query);
      upload.responseType = 'json';
      upload.setRequestHeader('Content-Type', 'application/octet-stream');
      upload.upload.onprogress = event => {
        if (event.lengthComputable) status('Uploading · ' + Math.floor(100 * event.loaded / event.total) + '%');
      };
      upload.onerror = () => reject(new Error('Upload interrupted. Try again.'));
      upload.onload = () => {
        if (upload.status !== 200) return reject(new Error(upload.response?.error ?? 'Upload failed.'));
        resolve(async () => {
          go(upload.response.id);
          await load(upload.response.reused ? 'This version was already imported.' : 'Import queued.');
        });
      };
      upload.send(source);
    }));
  }

  function loadGoogleScript() {
    if (!googleScript) googleScript = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client';
      script.onload = resolve;
      script.onerror = () => { googleScript = null; script.remove(); reject(new Error('Google sign-in could not load.')); };
      document.head.append(script);
    });
    return googleScript;
  }
  function authorize(config, url, kind) {
    return new Promise((resolve, reject) => {
      const client = window.google.accounts.oauth2.initTokenClient({
        client_id: config.clientId, scope: config.scopes[kind], include_granted_scopes: false,
        callback: result => {
          if (result.error || !result.access_token) return reject(new Error('Google did not authorize the snapshot.'));
          request(path('/google'), { url, token: result.access_token }).then(snapshot => resolve(async () => {
            go(snapshot.id);
            await load(snapshot.reused ? 'This Google snapshot is already saved.' : 'Google snapshot imported.');
          }), reject);
        },
        error_callback: () => reject(new Error('Google sign-in was closed or could not open. Allow the sign-in popup and retry.'))
      });
      client.requestAccessToken();
    });
  }
  function google(version) {
    const documentPath = { 'google-docs': 'document', 'google-slides': 'presentation', 'google-sheets': 'spreadsheets' };
    const url = version ? 'https://docs.google.com/' + documentPath[version.kind] + '/d/' + version.identity + '/edit' : '';
    editor('Choose a Google file', [
      text('Google Docs, Slides, or Sheets link', 'url', url, true),
      note('OAuth grants read access to that file type in your account. This workspace reads only the file you enter and keeps a snapshot.')
    ], async data => {
      const match = /^https:\/\/docs\.google\.com\/(document|presentation|spreadsheets)\/(?:u\/\d+\/)?d\/[\w-]+(?:\/|$)/i.exec(data.url.trim());
      if (!match) throw new Error('Paste a valid Google Docs, Slides, or Sheets link.');
      const config = await (await fetch('/api/import-config')).json();
      if (!config.clientId) throw new Error('Google sign-in needs a client ID. Use a CSV, XLSX, PDF, or PPTX export in the meantime.');
      await loadGoogleScript();
      const kind = { document: 'docs', presentation: 'slides', spreadsheets: 'sheets' }[match[1].toLowerCase()];
      return () => editor('Authorize read-only access', [note('Continue with Google to import one ' + kind + ' snapshot.')],
        () => authorize(config, data.url.trim(), kind));
    });
  }

  function chooseMapping(version) {
    const mostRecent = version.mappings[0];
    const selected = version.sheets.find(item => item.name === mostRecent?.tab) ?? version.sheets[0];
    editor('Choose the sheet and range', [
      select('Tab', 'tab', version.sheets.map(tab => [tab.name, tab.name + ' · last populated row ' + tab.last]), selected.name),
      text('Header row', 'header', mostRecent?.header ?? 1, true),
      text('First data row', 'first', mostRecent?.first ?? 2, true),
      text('Last data row (blank uses the selected tab’s last populated row)', 'last', mostRecent?.last ?? ''),
      select('Ambiguous paid date format', 'dateOrder', [['', 'Ask on ambiguous dates'], ['MDY', 'Month / day / year'], ['DMY', 'Day / month / year']], mostRecent?.dateOrder)
    ], async data => {
      const tab = version.sheets.find(item => item.name === data.tab);
      const details = { id: version.id, tab: data.tab, header: Number(data.header), first: Number(data.first),
        last: Number(data.last || tab.last), dateOrder: data.dateOrder };
      const preview = await request(path('/' + version.id + '/sheet?') + options(details));
      return () => mappingForm(details, preview, mostRecent?.tab === data.tab ? mostRecent.mapping : null);
    });
  }
  function mappingForm(details, preview, previous) {
    const cols = preview.columns;
    const choices = [['', 'Unmapped'], ...cols.map(column => [String(column.index), column.label + (column.title ? ' · ' + column.title : '')])];
    const shown = cols.filter(column => column.title || preview.samples.some(row => row.cells[column.index]?.value));
    const samples = shown.length ? `<div class="sheet-scroll"><table><caption>Sample cells from the selected range</caption><thead><tr><th scope="col">Row</th>
      ${shown.map(column => `<th scope="col">${safe(column.label)}</th>`).join('')}</tr></thead><tbody>
      ${preview.samples.map(row => `<tr><th scope="row">${row.number}</th>${shown.map(column => `<td>${safe(row.cells[column.index]?.display || row.cells[column.index]?.value)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : '';
    editor('Map spreadsheet columns', [
      samples,
      ...Object.entries(fields).map(([key, label]) => select(label, key, choices, previous?.[key] ?? preview.mapping[key]))
    ], async mapping => {
      const data = { ...details, mapping };
      const preview = await request(path('/preview'), data);
      return () => editor('Review spreadsheet preview', [
        note(countSummary(preview)), note('Source rows total ' + cash(preview.sourceTotal)),
        ...Object.entries(preview.exclusions).map(([key, number]) => note(key + ' · ' + number)),
        ...preview.sample.map(item => note([item.locator, item.values.description, item.skip || item.issues.join('; '), cash(item.amount)].filter(Boolean).join(' · '))),
        note('Saving stages candidates for review.')
      ], path('/stage'), data);
    });
  }

  function review(version, item) {
    const data = item.data;
    const cost = data.type === 'cost';
    const records = state();
    const groups = [['cost', records.money], ...(!cost ?
      [['decision', records.decisions], ['milestone', records.milestones], ['agreement', records.agreements], ['amendment', records.amendments]] : [])];
    const choices = [['', 'Choose an existing record'], ...groups.flatMap(([kind, list]) => list.map(entry =>
      [kind + ':' + entry.id, kind + ' · ' + entry.title]))];
    editor(cost ? 'Reconcile spreadsheet row' : 'Review evidence', [
      note(data.locator), note(cost ? Object.entries(data.values).filter(([, item]) => item).map(([key, item]) => fields[key] + ': ' + item).join(' · ') : data.text),
      ...(data.issues ?? []).map(issue => note(issue)),
      ...(data.previous ? [note(typeof data.previous === 'string' ? 'Prior excerpt · ' + data.previous :
        'Prior source row · ' + Object.values(data.previous).filter(Boolean).join(' · '))] : []),
      select('Review action', 'action', [['Accepted', 'Accept edited values'], ['Linked', 'Link as evidence only'], ['Deferred', 'Defer'], ['Ignored', 'Ignore']]),
      text('Title', 'title', cost ? data.values.description : (data.label + ' · ' + (data.text.match(/[^\r\n]+/)?.[0] ?? '').slice(0, 110))),
      ...(cost ? [
        select('Classification for acceptance', 'classification', [['', 'Choose classification'], ['paid', 'Settled payment'],
          ['obligation', 'Unpaid obligation'], ['estimate', 'Estimate']], data.status === 'paid' ? 'paid' : ''),
        text('Amount (USD)', 'amount', currency(data.amount)),
        text('Payee', 'vendor', data.values.payee), text('Category', 'category', data.values.category),
        text('Room', 'room', data.values.room),
        field('Settled date', 'date', { type: 'date', value: data.paidDate }),
        text('Confirmed expected recovery for a standalone deposit (USD)', 'recoverable'),
        check('I reviewed the duplicate or changed row before recording an additional entry', 'acknowledged'),
        check('An identical recorded payment is a separate settlement', 'confirmRepeated')
      ] : [
        select('Create on acceptance', 'classification', [['evidence', 'Reviewed evidence only'],
          ...(['Selection evidence', 'Question or due date', 'Document excerpt'].includes(data.label) ? [['decision', 'Open decision']] : []),
          ...(data.label === 'Selection evidence' ? [['decided', 'Confirm a decision outcome']] : [])]),
        text('Room', 'room', ''),
        field('Decision due date (optional)', 'dueDate', { type: 'date' }),
        ...(data.label === 'Selection evidence' ? [
          text('Confirmed outcome', 'outcome', ''), text('Actual decision maker', 'actualBy', ''),
          field('Confirmed decision date (leave blank if unknown)', 'effective', { type: 'date' })
        ] : [])
      ]),
      select(cost ? 'Existing cost (applies a settled payment to that cost when accepting)' : 'Link to this record', 'recordTarget', choices,
        data.suggestedCost ? 'cost:' + data.suggestedCost : ''),
      ...(cost ? [select('Schedule line for a matched payment (optional)', 'scheduleId', [['', 'None'], ...records.agreements
        .flatMap(item => item.schedule.filter(line => line.milestoneId).map(line => [line.milestoneId, item.title + ' · ' + line.title]))])] : [])
    ], path('/review'), { versionId: version.id, id: item.id, revisions: { [item.id]: item.revision } });
  }
  function batch(version, items) {
    editor('Accept reviewed paid rows', [
      note(items.length + ' settled rows · ' + cash(items.reduce((sum, item) => sum + item.data.amount, 0))),
      ...items.map(item => note(item.data.locator + ' · ' + item.data.values.description + ' · ' + cash(item.data.amount))),
      note('Each row creates one expense and one settled payment.')
    ], path('/review'), { versionId: version.id, ids: items.map(item => item.id),
      revisions: Object.fromEntries(items.map(item => [item.id, item.revision])), action: 'Accepted', classification: 'paid' });
  }

  function index() {
    return panel('Historical imports', `<div class="source-links">
      ${button('Upload cost spreadsheet', () => upload('spreadsheet'))}
      ${button('Upload WhatsApp TXT', () => upload('whatsapp'))}
      ${button('Paste WhatsApp transcript', () => upload('whatsapp', null, true))}
      ${button('Import Google file', () => google())}
      ${button('Upload PDF or PPTX deck', () => upload('design'))}</div>` +
      (state().imports.map(item => row(item.name, [names[item.kind], 'Version ' + item.number, countSummary(item.summary)].filter(Boolean).join(' · '),
        item.status, versionLink(item.id, 'Review import'))).join('') || empty('Import a file or paste a timestamped conversation to start reviewing records.')));
  }

  function detail(version, page, filter) {
    const pending = ['Queued', 'Processing'].includes(version.status);
    const sheet = version.sheets.length > 0;
    const chat = version.kind === 'whatsapp';
    const provider = version.kind.startsWith('google-');
    const groups = new Map();
    for (const item of version.review.filter(({ status, data }) => ['Pending', 'Deferred'].includes(status) &&
        data.type === 'cost' && data.status === 'paid' && !data.issues.length)) {
      const key = JSON.stringify([item.data.mappingId, item.data.values.category, item.data.values.room]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    const max = Math.max(1, Math.ceil(Math.max(version.evidenceCount, version.reviewCount) / 40));
    const nav = (page, filter) => link(version.id) + '/' + page + '/' + filter;
    const pageNav = '<div class="source-links">' +
      (page > 1 ? `<a href="${nav(page - 1, filter)}">Previous page</a>` : '') +
      note('Page ' + page + ' of ' + max) + (page < max ? `<a href="${nav(page + 1, filter)}">Next page</a>` : '') + '</div>';
    return '<p><a href="#sources">Back to Sources</a></p>' +
      heading(version.name, names[version.kind] + ' · Version ' + version.number + ' · ' + version.status,
        sheet ? button('Map rows', () => chooseMapping(version), true) : '') +
      `<div class="source-links">${provider ? button('Capture latest Google version', () => google(version)) :
        button('Upload new version', () => upload(version.kind, version))}
        ${chat ? button('Paste newer transcript', () => upload('whatsapp', version, true)) : ''}
        <a href="/api/projects${path('/' + version.id + '/file')}">${provider ? 'Download snapshot' : 'Download original'}</a></div>` +
      (pending ? panel('Import progress', empty('Processing this source. This view updates automatically.')) : '') +
      (version.error ? panel('Recovery', empty(version.error) + button('Retry parser', () => editor('Retry import',
        [note('Run the parser again on the stored version.')], path('/retry'), { id: version.id }))) : '') +
      (countSummary(version.summary) ? panel('Import counts', note(countSummary(version.summary))) : '') +
      (version.mappings.length ? panel('Reconciliation', version.mappings.map(item =>
        row(item.tab + ' · Rows ' + item.first + '–' + item.last,
          [countSummary(item), 'Source ' + cash(item.sourceTotal), 'Accepted ' + cash(item.acceptedTotal), item.unresolved + ' unresolved',
            ...Object.entries(item.exclusions).map(([reason, count]) => count + ' ' + reason.toLowerCase()),
            ...item.controls.map(control => 'Control ' + control.locator + ' · ' + cash(control.amount) + ' · open difference ' +
              cash(control.amount - item.acceptedTotal))].join(' · '), '')).join('')) : '') +
      panel('Review queue', '<div class="source-links">' + ['Pending', 'Deferred', 'Accepted', 'Linked', 'Ignored', 'All']
        .map(name => name === filter ? `<strong>${name}</strong>` : `<a href="${nav(1, name)}">${name}</a>`).join(' ') + '</div>' +
        [...groups.values()].filter(group => group.length > 1).map(group => button('Preview ' + group.length + ' compatible paid rows',
          () => batch(version, group))).join(' ') +
        (version.review.map(item => {
          const { data } = item;
          const text = data.type === 'cost' ? [data.values.payee, cash(data.amount), ...data.issues] : [data.sender, data.text, data.previous && 'Prior: ' + data.previous,
            data.repeated && 'Repeated at ' + data.repeated, ...(data.links ?? [])];
          return row(data.values?.description || data.label || 'Source row', [data.locator, ...text].filter(Boolean).join(' · '), item.status,
            ['Pending', 'Deferred'].includes(item.status) ? button('Review', () => review(version, item)) : item.result ? 'Recorded' : '');
        }).join('') || empty('No candidates in this view.')) + pageNav) +
      (version.evidenceCount ? panel(chat ? 'Transcript evidence' : 'Snapshot excerpts', version.evidence.map(item =>
        `<article class="row"><div><h3>${safe(item.locator)}</h3><p class="preserve">${safe([item.sender, item.text].filter(Boolean).join(' · '))}</p>
          ${item.matched ? '<span class="tag">Matched earlier message</span>' : ''}</div></article>`).join('') + pageNav) : '');
  }
  return { index, detail };
}
