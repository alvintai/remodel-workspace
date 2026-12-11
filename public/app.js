import { importViews } from '/imports.js';
import { contractViews } from '/contracts.js';

const $ = id => document.getElementById(id);
const screen = $('screen');
const dialog = $('editor');
const phases = ['Planning', 'Rough-in', 'Fabrication & install', 'Closeout'];
const cash = value => value === null ? '—' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value / 100);
const safe = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const dateLabel = value => value ? new Date(value + 'T12:00:00').toLocaleDateString('en-US', { dateStyle: 'medium' }) : 'No date';
const actions = new Map();
let projectId = localStorage.getItem('remodel-project');
let state;
let pendingCommand;
let submitAction;
let sourceTimer;
let renderVersion = 0;

async function request(path, data) {
  const response = await fetch('/api/projects' + path, data && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function button(label, action, primary = false) {
  const id = String(actions.size);
  actions.set(id, action);
  return `<button class="${primary ? '' : 'quiet'}" data-action="${id}">${safe(label)}</button>`;
}
function heading(title, description, action = '') {
  return `<header><div><h1>${safe(title)}</h1><p>${safe(description)}</p></div>${action}</header>`;
}
function panel(title, content) {
  return `<section class="panel"><h2>${safe(title)}</h2>${content}</section>`;
}
function empty(message) {
  return `<p class="empty">${safe(message)}</p>`;
}
function row(title, detail, status, controls = '') {
  return `<article class="row"><div><h3>${safe(title)}</h3><p>${safe(detail)}</p></div><div class="controls">${status ? `<span class="tag">${safe(status)}</span>` : ''}${controls}</div></article>`;
}
function field(label, name, options = {}) {
  const { choices, type = 'text', required = false, value = '', accept } = options;
  if (type === 'checkbox') return `<label class="checkbox"><input type="checkbox" name="${name}" value="yes">${safe(label)}</label>`;
  if (type === 'textarea') return `<label>${safe(label)}<textarea name="${name}" ${required ? 'required' : ''}>${safe(value)}</textarea></label>`;
  const control = choices
    ? `<select name="${name}" ${required ? 'required' : ''}>${choices.map(choice => {
      const [key, text] = Array.isArray(choice) ? choice : [choice, choice];
      return `<option value="${safe(key)}" ${key === value ? 'selected' : ''}>${safe(text)}</option>`;
    }).join('')}</select>`
    : `<input name="${name}" type="${type}" ${type === 'file' ? 'accept="' + safe(accept ?? '.pdf,.docx,.png,.jpg,.jpeg,.txt') + '"' : ''} value="${safe(value)}" ${required ? 'required' : ''} ${name === 'amount' || name === 'budget' || name === 'reserve' ? 'inputmode="decimal"' : ''}>`;
  return `<label>${safe(label)}${control}</label>`;
}
function editor(title, fields, path, fixed = {}) {
  $('editor-title').textContent = title;
  $('fields').innerHTML = fields.join('');
  $('error').textContent = '';
  pendingCommand = null;
  submitAction = { path, fixed };
  if (!dialog.open) dialog.showModal();
}
function createProject() {
  editor('New project', [
    field('Project name', 'name', { required: true }),
    field('Selected contractor', 'contractor'),
    field('Rooms (comma separated)', 'rooms'),
    field('Phase', 'phase', { choices: phases }),
    field('Project time zone', 'timezone', {
      choices: [['America/New_York', 'Eastern'], ['America/Chicago', 'Central'], ['America/Denver', 'Mountain'],
        ['America/Phoenix', 'Arizona'], ['America/Los_Angeles', 'Pacific'], ['America/Anchorage', 'Alaska'], ['Pacific/Honolulu', 'Hawaii']],
      value: Intl.DateTimeFormat().resolvedOptions().timeZone
    }),
    field('Target completion', 'target', { type: 'date' }),
    field('Target budget (USD)', 'budget')
  ], '');
}
function add(kind) {
  if (kind === 'decision') {
    if ($('decision-new')) $('decision-new').focus();
    else location.hash = '#decisions/new';
    return;
  }
  const rooms = [['', 'Project-wide'], ...state.project.rooms];
  const path = '/' + projectId + '/' + kind;
  const title = field('Title', 'title', { required: true });
  if (kind === 'cost') return editor('Add cost', [
    title, field('Status', 'status', { choices: ['Estimated', 'Committed', 'Standalone expense'] }),
    field('Amount (USD)', 'amount'), field('Vendor', 'vendor'), field('Category', 'category', { required: true }),
    field('Room', 'room', { choices: rooms }), field('Expected date', 'date', { type: 'date' })
  ], path);
  if (kind === 'payment') return editor('Record cash activity', [
    field('Cost', 'costId', { choices: state.money.map(cost => [cost.id, cost.title]), required: true }),
    field('Schedule line (optional)', 'scheduleId', { choices: [['', 'Apply to cost only'], ...state.agreements
      .flatMap(item => item.schedule.filter(line => line.milestoneId).map(line => [line.milestoneId, item.title + ' · ' + line.title]))] }),
    field('Type', 'type', { choices: ['Payment', 'Refund'] }), field('Amount (USD)', 'amount', { required: true }),
    field('Settlement date', 'date', { type: 'date', value: state.today, required: true }), field('Reference or note', 'detail')
  ], path);
  if (kind === 'budget') return editor('Approve budget', [
    field('Rationale', 'title', { required: true }), field('Approved amount (USD)', 'amount', { required: true }),
    field('Contingency reserve (USD)', 'reserve')
  ], path);
  editor('Add milestone', [
    title, field('Details', 'detail'), field('Room', 'room', { choices: rooms }),
    field('Responsible person', 'owner'),
    field('Planned date', 'date', { type: 'date' })
  ], path);
}
function transition(kind, item) {
  const next = {
    Open: ['Done', 'Skipped'], Reopened: ['Ready for verification'],
    Planned: ['Ready for verification'], 'Ready for verification': ['Verified complete', 'Planned'],
    'Verified complete': ['Reopened'], Suggested: ['Open', 'Skipped'], Skipped: ['Suggested'], Done: ['Open']
  }[item.status];
  if (!next) return '';
  return button('Update', () => editor(item.title, [
    field('New status', 'status', { choices: next }),
    field('Outcome, verification details or skip reason', 'outcome'),
    field('Actual decision maker', 'actualBy'),
    field('Effective or completion date', 'effective', { type: 'date' })
  ], '/' + projectId + '/' + kind, { id: item.id, version: item.version }));
}
function intakeEvidence(kind, item) {
  const refs = [item.source, ...(state.intakeLinks ?? []).filter(link => link.kind === kind && link.id === item.id).map(link => link.source)]
    .filter(source => source?.intakeVersion);
  const unique = [...new Map(refs.map(source => [source.candidateId, source])).values()];
  return unique.map(source => `<p><a href="#imports/${encodeURIComponent(source.intakeVersion)}/1/All">${safe(source.name + ' · ' + source.locator)}</a></p>`).join('');
}
const recordRow = (kind, item) => row(item.title,
  [item.room, item.owner, item.phase, item.date && dateLabel(item.date), item.detail,
    item.status === 'Decided' && item.outcome, item.status === 'Verified complete' && item.verification,
    item.status === 'Skipped' && item.skipReason].filter(Boolean).join(' · '),
  item.status, transition(kind, item)) + intakeEvidence(kind, item);
function decisionRow(item) {
  const complete = item.status === 'Decided';
  const closed = complete || item.status === 'Canceled';
  const details = [item.room, item.owner, item.date && dateLabel(item.date), item.detail].filter(Boolean).join(' · ');
  const status = complete ? 'Completed' : item.status;
  return `<article class="row decision-row" aria-labelledby="decision-title-${safe(item.id)}">
    <div class="decision-heading">
      <h3 id="decision-title-${safe(item.id)}" tabindex="-1">${safe(item.title)}</h3>
      ${details ? `<p>${safe(details)}</p>` : ''}
    </div>
    ${closed ? `<span class="tag">${safe(status)}</span>` : ''}
    ${complete ? `<p class="decision-outcome preserve">${safe(item.outcome)}</p>` : ''}
    ${item.status !== 'Canceled' ? `<form data-decision-id="${safe(item.id)}" data-decision-version="${item.version}"
      data-decision-status="${complete ? 'Reopened' : 'Decided'}" class="decision-form">
      ${complete ? '' : field('Decision outcome', 'outcome', { required: true })}
      <button class="${complete ? 'quiet' : ''}">${complete ? 'Reopen' : 'Completed'}</button>
      <p class="decision-error" role="alert"></p>
    </form>` : ''}
    ${intakeEvidence('decision', item)}
  </article>`;
}

function decisionsPage() {
  return heading('Decisions', 'Record what you decided and mark it completed.') +
    panel('Add a decision', `<form data-decision-id="new" class="decision-create">
      <div class="decision-form"><label for="decision-new">Decision
        <input id="decision-new" name="title" required></label><button>Add decision</button></div>
      <details><summary>More details</summary>
        ${field('Details', 'detail')}
        ${field('Room', 'room', { choices: [['', 'Project-wide'], ...state.project.rooms] })}
        ${field('Responsible person', 'owner')}
        ${field('Due date', 'date', { type: 'date' })}
      </details>
      <p class="decision-error" role="alert"></p>
    </form>`) +
    panel('Project decisions', state.decisions.map(decisionRow).join('') || empty('Add a question that needs an answer.')) +
    panel('Remodel checklist', state.checklist.map(item => recordRow('checklist', item)).join(''));
}

function metrics() {
  const t = state.totals;
  return `<dl class="metrics">${[['Paid to date', t.paid], ['Forecast', t.forecast],
    ['Budget headroom', t.headroom], ['Unpaid commitments', t.outstanding]]
    .map(([label, value]) => `<div><dt>${label}</dt><dd>${cash(value)}</dd></div>`).join('')}</dl>`;
}
function home() {
  const p = state.project;
  const decisions = state.decisions.filter(item => ['Open', 'Under review', 'Reopened'].includes(item.status))
    .sort((a, b) => (a.date ?? '9999').localeCompare(b.date ?? '9999'));
  const milestone = state.milestones.filter(item => item.status !== 'Verified complete')
    .sort((a, b) => (a.date ?? '9999').localeCompare(b.date ?? '9999'))[0];
  const suggested = state.checklist.filter(item => item.phase === p.phase && ['Suggested', 'Open'].includes(item.status));
  return heading(p.name, [p.phase, p.contractor, p.target && 'Target ' + dateLabel(p.target)].filter(Boolean).join(' · '),
    button('Add record', () => editor('Add record', [
      field('Record type', 'kind', { choices: [['decision', 'Decision'], ['milestone', 'Milestone'], ['cost', 'Cost']] })
    ], null), true)) +
    panel('Needs attention', decisions.slice(0, 5).map(decisionRow).join('') ||
      empty('Add a decision or review this phase’s checklist.')) +
    (milestone ? panel('Next milestone', recordRow('milestone', milestone)) : '') +
    metrics() +
    panel('Current phase checklist', suggested.map(item => recordRow('checklist', item)).join('') || empty('This phase has no open suggestions.'));
}
function money() {
  const current = state.budgets.at(-1);
  const recovered = new Map();
  const grossPaid = new Map();
  for (const payment of state.payments) {
    const totals = payment.amount < 0 ? recovered : grossPaid;
    totals.set(payment.costId, (totals.get(payment.costId) ?? 0) + Math.abs(payment.amount));
  }
  const recoveries = state.money.filter(cost => cost.recoverable > 0);
  return heading('Money', 'Budget, commitments and settled cash', button('Add cost', () => add('cost'), true)) +
    metrics() + (state.agreements.some(item => item.status === 'Confirmed') ?
      panel('Contract baselines', '<p><a href="#sources">Review confirmed contracts and payment schedules</a></p>' +
        state.agreements.filter(item => item.status === 'Confirmed').map(item => row(item.title,
          'Baseline ' + cash(item.total) + ' · Revised ' + cash(item.revised), 'Confirmed')).join('')) : '') +
    panel('Approved budget', row('Original and current', `Original ${cash(state.budgets[0]?.amount ?? null)} · Current ${cash(current?.amount ?? null)} · Reserve ${cash(current?.reserve ?? null)}`, '', button('Approve budget', () => add('budget')))) +
    (recoveries.length ? panel('Refundable deposits', recoveries.map(cost => {
      const received = recovered.get(cost.id) ?? 0;
      const remaining = Math.max(0, cost.recoverable - received);
      return row(cost.title, 'Gross cash ' + cash(grossPaid.get(cost.id) ?? 0) + ' · Received ' + cash(received) + ' · Expected recovery remaining ' + cash(remaining),
        remaining ? 'Pending recovery' : 'Recovered');
    }).join('')) : '') +
    panel('Costs', state.money.map(cost => row(cost.title,
      [cost.vendor, cost.category, cost.room, cost.recoverable > 0 && 'Expected recovery ' + cash(cost.recoverable),
        cost.detail, cost.date && dateLabel(cost.date), cost.amount === null ? (cost.status === 'Standalone expense' ? 'Based on settled cash' : 'Amount unknown') : cash(cost.amount)].filter(Boolean).join(' · '),
      cost.status) + intakeEvidence('cost', cost)).join('') || empty('Add a cost to start the forecast.')) +
    (state.totals.discrepancies ? empty(`${state.totals.discrepancies} committed costs have settled spend above the recorded commitment.`) : '') +
    (state.money.length ? panel('Cash activity', button('Record payment or refund', () => add('payment')) +
      (state.payments.map(item => row(item.title, [dateLabel(item.date), item.detail].filter(Boolean).join(' · '), cash(item.amount)) + intakeEvidence('payment', item)).join('') || empty('No settled transactions yet.'))) : '');
}
const contracts = contractViews({ state: () => state, project: () => projectId,
  heading, panel, row, button, empty, field, editor, cash, safe, dateLabel, load,
  status: message => { $('status').textContent = message; } });

const imports = importViews({ state: () => state, project: () => projectId, request, heading, panel, row, button, empty, field, editor,
  cash, safe, load, status: message => { $('status').textContent = message; } });

function render() {
  clearTimeout(sourceTimer);
  const version = ++renderVersion;
  actions.clear();
  const [route = 'home', sourceId, index, filterQuery] = (location.hash.slice(1) || 'home').split('/');
  for (const link of document.querySelectorAll('nav a')) {
    if (link.hash === '#' + (route === 'imports' ? 'sources' : route)) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  if (!state) {
    screen.innerHTML = heading('Set up your remodel', 'Create a private local project to start tracking work and costs.', button('Create project', createProject, true));
    return;
  }
  if (route === 'sources' && sourceId) {
    screen.innerHTML = heading('Evidence', 'Loading source version…');
    const display = async () => {
      try {
        const source = await request('/' + projectId + '/sources/' + encodeURIComponent(sourceId));
        if (renderVersion !== version) return;
        actions.clear();
        screen.innerHTML = contracts.sourceDetail(source, index);
        if (index !== undefined && /^\d+$/.test(index)) $('excerpt-' + index)?.focus();
        if (['Queued', 'Processing'].includes(source.status)) sourceTimer = setTimeout(display, 1100);
      } catch (error) {
        if (renderVersion === version) screen.innerHTML = heading('Evidence unavailable', error.message, '<a href="#sources">Back to sources</a>');
      }
    };
    void display();
    return;
  }
  if (route === 'imports' && sourceId) {
    screen.innerHTML = heading('Import', 'Loading source version…');
    const page = Math.max(1, Math.floor(Number(index)) || 1);
    const filter = ['Pending', 'Deferred', 'Accepted', 'Linked', 'Ignored', 'All'].includes(filterQuery) ? filterQuery : 'Pending';
    const display = async () => {
      try {
        const source = await request('/' + projectId + '/intake/' + encodeURIComponent(sourceId) + '?' + new URLSearchParams({ page, filter }));
        if (renderVersion !== version) return;
        actions.clear();
        screen.innerHTML = imports.detail(source, page, filter);
        if (['Queued', 'Processing'].includes(source.status)) sourceTimer = setTimeout(display, 1000);
      } catch (error) {
        if (renderVersion === version) screen.innerHTML = heading('Import unavailable', error.message, '<a href="#sources">Back to Sources</a>');
      }
    };
    void display();
    return;
  }
  const views = {
    sources: () => contracts.sources() + imports.index(),
    home,
    decisions: decisionsPage,
    money,
    timeline: () => heading('Timeline', 'Review planned milestones and recorded activity.', button('Add milestone', () => add('milestone'), true)) +
      panel('Milestones', state.milestones.map(item => recordRow('milestone', item)).join('') || empty('Add the next milestone.')) +
      panel('Activity', state.history.filter(item => !item.after.templateVersion || item.event !== 'Created').map(item => row(
        item.after.title,
        [new Date(item.recorded).toLocaleString('en-US', { timeZone: state.project.timezone }),
          item.event === 'Decided' && item.after.outcome, item.event === 'Decided' && item.after.actualBy,
          item.event === 'Decided' && item.after.effective && dateLabel(item.after.effective),
          item.event === 'Verified complete' && dateLabel(item.after.completed),
          item.after.proposed && 'Proposed ' + dateLabel(item.after.proposed),
          item.after.approved && 'Approved ' + dateLabel(item.after.approved),
          item.after.effective && item.event !== 'Decided' && 'Effective ' + dateLabel(item.after.effective)].filter(Boolean).join(' · '),
        item.event)).join(''))
  };
  const previousForms = screen.dataset.project === state.project.id
    ? new Map([...screen.querySelectorAll('form[data-decision-id]')].map(form => [form.dataset.decisionId, form])) : new Map();
  screen.innerHTML = (Object.hasOwn(views, route) ? views[route] : home)();
  screen.dataset.project = state.project.id;
  for (const form of screen.querySelectorAll('form[data-decision-id]')) {
    const previous = previousForms.get(form.dataset.decisionId);
    if (!previous || previous.dataset.decisionVersion !== form.dataset.decisionVersion) continue;
    for (const [key, value] of new FormData(previous)) {
      const input = form.elements.namedItem(key);
      if (input) input.value = value;
    }
    if (previous.querySelector('details')?.open) form.querySelector('details').open = true;
  }
  if (route === 'decisions' && sourceId === 'new') $('decision-new').focus();
}
async function load(message) {
  const projects = await request('');
  if (!projects.some(project => project.id === projectId)) projectId = projects[0]?.id;
  if (projectId) localStorage.setItem('remodel-project', projectId);
  $('projects').innerHTML = projects.map(project => `<option value="${safe(project.id)}">${safe(project.name)}</option>`).join('');
  $('projects').value = projectId ?? '';
  $('projects').disabled = !projectId;
  state = projectId ? await request('/' + projectId) : null;
  if (message) $('status').textContent = message;
  render();
}
const showError = error => { $('status').textContent = error.message; };
$('projects').addEventListener('change', event => {
  projectId = event.target.value;
  if (location.hash.startsWith('#sources/') || location.hash.startsWith('#imports/')) history.replaceState(null, '', '#sources');
  load().catch(showError);
});
$('new-project').addEventListener('click', createProject);
$('cancel').addEventListener('click', () => dialog.close());
dialog.addEventListener('cancel', event => { if ($('save').disabled) event.preventDefault(); });
screen.addEventListener('click', event => actions.get(event.target.closest('button')?.dataset.action)?.());
const decisionCommands = new WeakMap();
screen.addEventListener('submit', async event => {
  const form = event.target;
  if (!form.matches('form[data-decision-id]')) return;
  event.preventDefault();
  const { decisionId, decisionVersion, decisionStatus } = form.dataset;
  const data = Object.fromEntries(new FormData(form));
  if (decisionId !== 'new') Object.assign(data, { id: decisionId, version: Number(decisionVersion), status: decisionStatus });
  const signature = JSON.stringify(data);
  if (decisionCommands.get(form)?.signature !== signature) decisionCommands.set(form, { signature, id: crypto.randomUUID() });
  const error = form.querySelector('.decision-error');
  const submit = form.querySelector('button');
  const project = state.project.id;
  const route = location.hash;
  submit.disabled = true;
  error.textContent = '';
  try {
    const result = await request('/' + project + '/decision', { ...data, commandId: decisionCommands.get(form).id });
    form.reset();
    if (projectId !== project) return;
    await load(decisionStatus === 'Decided' ? 'Decision completed.' : decisionStatus === 'Reopened' ? 'Decision reopened.' : 'Decision added.');
    if (location.hash === route && projectId === project && document.activeElement === document.body) {
      (decisionId === 'new' ? $('decision-new') : $('decision-title-' + result.id))?.focus();
    }
  } catch (failure) {
    if (form.isConnected) error.textContent = failure.message;
    else showError(failure);
  } finally {
    submit.disabled = false;
  }
});
window.addEventListener('hashchange', render);
$('form').addEventListener('submit', async event => {
  event.preventDefault();
  const { path, fixed } = submitAction;
  const data = { ...Object.fromEntries(new FormData(event.currentTarget)), ...fixed };
  if (path === null) { dialog.close(); add(data.kind); return; }
  if (typeof path === 'function') {
    $('save').disabled = true;
    $('cancel').disabled = true;
    $('error').textContent = '';
    try {
      const result = path(data);
      if (result instanceof Promise) {
        const complete = await result;
        dialog.close();
        await complete();
      }
    } catch (error) {
      $('error').textContent = error.message;
      $('status').textContent = '';
    } finally {
      $('save').disabled = false;
      $('cancel').disabled = false;
    }
    return;
  }
  const signature = JSON.stringify(data);
  if (pendingCommand?.signature !== signature) pendingCommand = { signature, id: crypto.randomUUID() };
  $('save').disabled = true;
  $('cancel').disabled = true;
  $('error').textContent = '';
  try {
    const result = await request(path, { ...data, commandId: pendingCommand.id });
    if (!path) projectId = result.id;
    dialog.close();
    $('status').textContent = 'Saved.';
    await load().catch(showError);
    const focusTarget = screen.querySelector('header button') ?? $('new-project');
    if (!document.activeElement || document.activeElement === document.body) focusTarget.focus();
  } catch (error) {
    $('error').textContent = error.message;
  } finally {
    $('save').disabled = false;
    $('cancel').disabled = false;
  }
});
load().catch(showError);
