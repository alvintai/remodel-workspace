export function contractViews({ state, project, heading, panel, row, button, empty, field, editor, cash, safe, dateLabel, load, status }) {
  const path = kind => '/' + project() + '/' + kind;
  const dollars = amount => amount == null ? '' : (amount / 100).toFixed(2);
  const link = (id, label, index) => `<a href="#sources/${encodeURIComponent(id)}${index === undefined ? '' : '/' + index}">${safe(label)}</a>`;
  const evidence = source => !source ? '' : `<div class="source-links">${link(source.sourceId, source.name + ' · version ' + source.version)}
    ${source.excerpts.map(excerpt => link(source.sourceId, excerpt.locator, excerpt.index)).join(' ')}</div>`;
  const date = (label, key, value) => field(label, key, { type: 'date', value });
  const area = (label, key, value) => field(label, key, { type: 'textarea', value });
  const text = (label, key, value, required = false) => field(label, key, { value, required });
  const check = (label, key) => field(label, key, { type: 'checkbox' });
  const select = (label, key, choices, value) => field(label, key, { choices, value });
  const sourceFields = source => [
    select('Evidence version', 'sourceId', [['', 'Manual entry'], ...state().sources.map(item => [item.id, item.name + ' · version ' + item.version])], source?.sourceId),
    text('Evidence excerpt numbers (comma separated)', 'evidence', source?.excerpts.map(item => item.index + 1).join(', '))
  ];

  function agreement(record, source) {
    const proposals = source?.candidates ?? [];
    const totals = [...new Set(proposals.filter(item => item.field === 'Total').map(item => item.value))];
    const scope = proposals.filter(item => item.field === 'Scope' && !/^(?:exclusions?|excluded|owner[- ]supplied|allowance|elected option)/i.test(item.text));
    const excerpts = pattern => proposals.filter(item => item.field === 'Scope' && pattern.test(item.text)).map(item => item.text).join('\n');
    const schedule = record?.schedule.map(line => [
      line.title, line.percentage !== null ? line.percentage / 100 + '%' : dollars(line.amount), line.trigger, line.date ?? ''
    ].join(' | ')).join('\n') ?? proposals.filter(item => item.field === 'Payment')
      .map(item => [item.text.split(/[:|]/)[0].slice(0, 150), item.value, '', ''].join(' | ')).join('\n');
    const defaults = source ? { sourceId: source.id, excerpts: proposals.map(item => ({ index: item.evidenceIndex })) } : null;
    editor(record ? 'Review contract package' : 'Record contract terms', [
      text('Package or agreement name', 'title', record?.title ?? source?.name, true),
      text('Contractor or trade company', 'vendor', record?.vendor ?? state().project.contractor, true),
      select('Room', 'room', [['', 'Project-wide'], ...state().project.rooms], record?.room),
      text('Trade', 'trade', record?.trade),
      area('Agreed scope and inclusions', 'scope', record?.scope ?? scope.map(item => item.text).join('\n')),
      area('Exclusions and owner-supplied items', 'exclusions', record?.exclusions ?? excerpts(/^(?:exclusions?|excluded|owner[- ]supplied)/i)),
      area('Allowances', 'allowances', record?.allowances ?? excerpts(/^allowance/i)),
      area('Elected or pending options', 'options', record?.options ?? excerpts(/^elected option/i)),
      area('Taxes and fees', 'fees', record?.fees ?? proposals.filter(item => item.field === 'Taxes and fees').map(item => item.text).join('\n')),
      area('Open decisions to add when confirmed (one per line)', 'decisions', record?.decisions?.join('\n')),
      text('Agreed total (USD)', 'total', record ? dollars(record.total) : totals.length === 1 ? totals[0] : ''),
      date('Effective date', 'effective', record?.effective),
      check('The effective date is unknown', 'unknownEffective'),
      '<p class="review-note">Use “Due YYYY-MM-DD” for fixed dates or “N days after effective date” for calendar offsets. For a draw due after verification, use “N days after verification” and include the conditions in the line label. Verify event conditions on Timeline before treating a draw as eligible.</p>',
      area('Payment schedule · label | amount or % | agreed trigger | estimated YYYY-MM-DD', 'schedule', schedule),
      ...sourceFields(record?.source ?? defaults),
      ...(proposals.length ? [`<details><summary>Read imported clauses</summary>${proposals.map(item =>
        row(item.locator, item.text, item.field)).join('')}</details>`] : []),
      ...(record?.warnings.length ? [`<p class="review-note">${safe(record.warnings.join(' '))}</p>`] : []),
      check('I reviewed the schedule gaps, exclusions, options, and any overlapping scope', 'acknowledged'),
      select('Action', 'action', [['draft', 'Save draft'], ['confirm', 'Confirm original baseline']])
    ], path('agreement'), record ? { id: record.id, version: record.version } : {});
  }

  function amendment(record, source, packageId) {
    const confirmed = state().agreements.filter(item => item.status === 'Confirmed');
    const selected = record?.packageId ?? packageId;
    if (!confirmed.length) return;
    const current = confirmed.find(item => item.id === selected) ?? confirmed[0];
    const prior = state().amendments.filter(item => item.status === 'Approved' && item.packageId === current.id);
    const stages = record?.status === 'Proposed' ? ['Proposed', 'Approved', 'Rejected', 'Withdrawn'] :
      record ? ['Draft', 'Proposed', 'Approved', 'Withdrawn'] : ['Draft', 'Proposed', 'Approved'];
    const defaults = source ? { sourceId: source.id, excerpts: [] } : null;
    editor(record ? 'Review amendment' : 'Record amendment', [
      `<p class="review-note">Contract package · ${safe(current.title)}</p>`,
      text('Amendment title', 'title', record?.title ?? source?.name, true),
      select('Change type', 'type', ['Addition', 'Deletion', 'Substitution', 'Credit', 'Schedule only'], record?.type),
      area('What changed?', 'scope', record?.scope),
      text('Reason', 'reason', record?.reason),
      select('Affected baseline line', 'baselineLineId', [['', 'No specific line'], ...(current.baselineLines ?? [])
        .map(line => [line.id, line.text.slice(0, 180)])], record?.baselineLineId),
      text('Additional clause reference', 'baselineLine', record?.baselineLineId ? '' : record?.baselineLine),
      text('Gross additions (USD)', 'adds', record ? dollars(record.adds) : ''),
      text('Gross credits (USD)', 'credits', record ? dollars(record.credits) : ''),
      select('Pricing', 'pricing', [['known', 'Known or no cost'], ['pending', 'Pending pricing']], record?.pending ? 'pending' : 'known'),
      date('Proposed date', 'proposed', record?.proposed),
      date('Approval date', 'approved', record?.approved),
      date('Effective date', 'effective', record?.effective),
      check('The effective date is unknown', 'unknownEffective'),
      text('External approval · name and reference', 'externalApproval', record?.externalApproval),
      area('Timing impact and dependencies to verify', 'timing', record?.timing),
      select('Affected schedule milestone', 'milestone', [['', 'None selected'], ...current.schedule.map(line => [line.milestoneId, line.title])], record?.milestoneId),
      date('Confirmed new milestone date', 'newDate', record?.newDate),
      select('Supersedes', 'supersedes', [['', 'New change'], ...prior.map(item => [item.id, item.title])], record?.supersedes),
      ...sourceFields(record?.source ?? defaults),
      check('I reviewed the impact on settled payments', 'acknowledged'),
      select('Status', 'status', stages, record?.status)
    ], path('amendment'), { packageId: current.id, ...(record ? { id: record.id, version: record.version } : {}) });
  }
  function choosePackage(source) {
    const confirmed = state().agreements.filter(item => item.status === 'Confirmed');
    if (confirmed.length === 1) return amendment(null, source, confirmed[0].id);
    editor('Choose the contract package', [
      select('Confirmed package', 'packageId', confirmed.map(item => [item.id, item.title]))
    ], data => amendment(null, source, data.packageId));
  }
  function upload(source) {
    editor(source ? 'Upload a new version' : 'Upload evidence', [
      `<p class="review-note">PDF, DOCX, PNG, JPEG or UTF-8 text · up to 25 MB</p>`,
      field('Agreement or amendment file', 'file', { type: 'file', required: true }),
      select('Document type', 'purpose', ['Agreement', 'Amendment'], source?.purpose)
    ], data => new Promise((resolve, reject) => {
      const { file, purpose } = data;
      const query = new URLSearchParams({ name: file.name, purpose: source?.purpose ?? purpose });
      if (source) query.set('source', source.source);
      const upload = new XMLHttpRequest();
      upload.open('POST', '/api/projects' + path('sources') + '?' + query);
      upload.responseType = 'json';
      upload.setRequestHeader('Content-Type', 'application/octet-stream');
      upload.upload.onprogress = event => {
        if (event.lengthComputable) status('Uploading evidence · ' + Math.floor(100 * event.loaded / event.total) + '%');
      };
      upload.onerror = () => reject(new Error('Upload interrupted. Try again.'));
      upload.onload = () => {
        if (upload.status !== 200) return reject(new Error(upload.response?.error ?? 'Could not upload this file.'));
        resolve(async () => {
          location.hash = '#sources/' + upload.response.id;
          await load(upload.response.reused ? 'This version was already imported.' : 'Evidence received. Extraction is queued.');
        });
      };
      upload.send(file);
    }));
  }
  function packageView(item) {
    const draft = item.status === 'Draft';
    const money = draft ? 'Draft total ' + cash(item.total) :
      `Baseline ${cash(item.total)} · Approved changes ${cash(item.approvedDelta)} · Revised ${cash(item.revised)} · Paid ${cash(item.paid)} · Remaining ${cash(item.remaining)}`;
    const terms = [['Scope and inclusions', item.scope], ['Exclusions and owner-supplied items', item.exclusions],
      ['Allowances', item.allowances], ['Options', item.options], ['Taxes and fees', item.fees]];
    const changes = state().amendments.filter(change => change.packageId === item.id);
    return panel(item.title, row(item.vendor, [item.room, item.trade, item.effective ? 'Effective ' + dateLabel(item.effective) : 'Effective date unknown', money].filter(Boolean).join(' · '),
      item.status, draft ? button('Review terms', () => agreement(item)) : button('Add amendment', () => amendment(null, null, item.id))) +
      evidence(item.source) +
      `<details><summary>Contract terms</summary>${terms.filter(([, value]) => value)
        .map(([label, value]) => `<h3>${label}</h3><p class="preserve">${safe(value)}</p>`).join('') ||
        empty('No scope details recorded.')}</details>` +
      (item.warnings.length ? empty(item.warnings.join(' ')) : '') +
      `<h3>Payment schedule</h3>` +
      (item.schedule.map(line => row(line.title, [line.trigger || 'Agreed trigger unknown',
        line.forecastDate && 'Forecast ' + dateLabel(line.forecastDate),
        line.percentage !== null && line.percentage / 100 + '% of baseline',
        line.paid > 0 && 'Applied ' + cash(line.paid)].filter(Boolean).join(' · '),
        (line.amount === null ? 'Amount unknown' : cash(line.amount)) + (draft ? '' : line.eligible ? ' · Eligible' : ' · Awaiting verification'))).join('') ||
        empty('No payment schedule recorded.')) +
      (draft ? '' : `<h3>Amendments</h3>` +
        empty(`${item.unresolved} unresolved · Proposed change scenario ${cash(item.pendingDelta)}`) +
        changes.map(change => row(change.title,
          [change.type, change.scope, change.reason, change.baselineLine, change.externalApproval && 'Approval: ' + change.externalApproval,
            change.timing, change.newDate && 'Milestone moves to ' + dateLabel(change.newDate), change.effective && 'Effective ' + dateLabel(change.effective),
            change.pending ? 'Pricing pending' : cash(change.net)].filter(Boolean).join(' · '),
          change.status, ['Draft', 'Proposed'].includes(change.status) ? button('Review', () => amendment(change)) : '') + evidence(change.source)).join('')));
  }
  function sources() {
    return heading('Sources', 'Import agreements and amendments, then verify the terms against the original evidence.',
      button('Upload evidence', () => upload(), true)) +
      panel('Agreement review', button('Enter terms manually', () => agreement()) +
        (state().agreements.length ? state().agreements.map(packageView).join('') : empty('Add an agreement or enter terms manually to get started.'))) +
      panel('Evidence versions', state().sources.map(item => `<div class="evidence-row">${row(item.name,
        item.purpose + ' · Version ' + item.version, item.status, button('View evidence', () => { location.hash = '#sources/' + item.id; }))}</div>`).join('') ||
        empty('Uploaded evidence will appear here.'));
  }
  function sourceDetail(source, index) {
    const pending = ['Queued', 'Processing'].includes(source.status);
    const same = state().sources.find(item => item.id === source.id);
    const confirmation = state().agreements.some(item => item.status === 'Confirmed');
    const existing = state().agreements.find(item => item.source?.sourceId === source.id);
    const adopt = same?.purpose === 'Amendment'
      ? confirmation && button('Draft amendment', () => choosePackage(source), true)
      : !existing && button('Review agreement terms', () => agreement(null, source), true);
    return `<p><a href="#sources">Back to sources</a></p>` +
      heading(source.name, 'Version ' + source.version + ' · ' + source.status, adopt || '') +
      `<div class="source-links">${button('Upload new version', () => upload(same))}
      <a href="/api/projects${path('sources')}/${encodeURIComponent(source.id)}/file">Download original</a></div>` +
      (source.error ? panel('Recovery', empty(source.error) +
        button('Retry extraction', () => editor('Retry extraction', [empty('Run the parser again on this same version.')], path('retry'), { id: source.id }))) : '') +
      (pending ? panel('Import progress', empty('Extraction runs in the background. This view updates when the result is ready.')) : '') +
      (source.differences ? panel('Changes from prior version', empty(`${source.differences.added} added excerpts · ${source.differences.removed} removed excerpts`)) : '') +
      (source.candidates.length ? panel('Proposed values', source.candidates.map(item => row(item.field + (item.value ? ' · ' + item.value : ' · Verify terms'),
        item.text, item.locator, button('Read excerpt', () => { location.hash = '#sources/' + source.id + '/' + item.evidenceIndex; }))).join('')) : '') +
      (source.evidence.length ? panel('Original excerpts', source.evidence.map((line, i) => `<article id="excerpt-${i}" tabindex="-1" class="row ${Number(index) === i ? 'highlight' : ''}">
      <div><h3>${i + 1}. ${safe(line.locator)}</h3><p class="preserve">${safe(line.text)}</p></div></article>`).join('')) : '');
  }
  return { sources, sourceDetail, packageView };
}
