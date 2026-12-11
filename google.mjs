const specifications = {
  docs: { scope: 'https://www.googleapis.com/auth/documents.readonly', host: 'docs.googleapis.com' },
  slides: { scope: 'https://www.googleapis.com/auth/presentations.readonly', host: 'slides.googleapis.com' },
  sheets: { scope: 'https://www.googleapis.com/auth/spreadsheets.readonly', host: 'sheets.googleapis.com' }
};
export const googleScopes = Object.fromEntries(Object.entries(specifications).map(([kind, spec]) => [kind, spec.scope]));

export function googleFile(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Paste a Google Docs, Slides, or Sheets link.'); }
  const match = /^\/(document|presentation|spreadsheets)\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{10,150})(?:\/|$)/.exec(url.pathname);
  if (url.origin !== 'https://docs.google.com' || !match) throw new Error('Paste a Google Docs, Slides, or Sheets link.');
  return { kind: { document: 'docs', presentation: 'slides', spreadsheets: 'sheets' }[match[1]], id: match[2] };
}

async function get(host, path, token, fetcher) {
  let result;
  try {
    result = await fetcher('https://' + host + path, {
      method: 'GET', headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(25000)
    });
  } catch {
    throw new Error('Could not reach Google. Try again or upload an exported copy.');
  }
  if ([401, 403, 404].includes(result.status)) throw new Error('Google did not grant access to this file. Check the link and account, then reconnect.');
  if (!result.ok) throw new Error('Google could not return the file. Try again or upload an exported copy.');
  const limit = 25 * 1024 * 1024;
  const reader = result.body.getReader();
  const parts = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > limit) throw new Error('The Google snapshot exceeds 25 MB. Import a smaller copy.');
      parts.push(value);
    }
  } finally { await reader.cancel(); }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

function docsEvidence(document) {
  const result = [];
  function elements(items, location) {
    let paragraph = 0;
    let table = 0;
    for (const item of items ?? []) {
      if (item.paragraph) {
        paragraph++;
        const runs = item.paragraph.elements ?? [];
        const text = runs.map(run => run.textRun?.content ?? (run.inlineObjectElement ? '[Inline object]' : '')).join('').trim();
        const links = [...new Set(runs.map(run => run.textRun?.textStyle?.link?.url).filter(Boolean))];
        if (text) result.push({ locator: `${location} · paragraph ${paragraph}${item.startIndex == null ? '' : ' · offset ' + item.startIndex}`, text, links });
      }
      if (item.table) {
        table++;
        for (const [r, row] of (item.table.tableRows ?? []).entries()) {
          for (const [c, cell] of (row.tableCells ?? []).entries()) elements(cell.content, `${location} · table ${table}, row ${r + 1}, cell ${c + 1}`);
        }
      }
    }
  }
  function visit(tabs) {
    for (const tab of tabs ?? []) {
      const key = tab.tabProperties?.title ?? 'Untitled tab';
      const tabDoc = tab.documentTab;
      elements(tabDoc?.body?.content, key);
      for (const [id, section] of Object.entries(tabDoc?.headers ?? {})) elements(section.content, key + ' · header ' + id);
      for (const [id, section] of Object.entries(tabDoc?.footers ?? {})) elements(section.content, key + ' · footer ' + id);
      for (const [id, section] of Object.entries(tabDoc?.footnotes ?? {})) elements(section.content, key + ' · footnote ' + id);
      visit(tab.childTabs);
    }
  }
  if (document.tabs?.length) visit(document.tabs);
  else elements(document.body?.content, 'Document');
  return result;
}
function slidesEvidence(document) {
  const result = [];
  const add = (elements, locator) => {
    const runs = elements?.map(item => item.textRun).filter(Boolean) ?? [];
    const text = runs.map(run => run.content).join('').trim();
    const links = [...new Set(runs.map(run => run.style?.link?.url).filter(Boolean))];
    if (text) result.push({ locator, text, links });
  };
  function objects(items, location) {
    for (const [index, item] of (items ?? []).entries()) {
      const locator = `${location} · object ${item.objectId ?? index + 1}`;
      add(item.shape?.text?.textElements, locator);
      if (item.description || item.title) result.push({ locator, text: [item.title, item.description].filter(Boolean).join(' · '), links: [] });
      for (const [r, row] of (item.table?.tableRows ?? []).entries()) {
        for (const [c, cell] of (row.tableCells ?? []).entries()) add(cell.text?.textElements, `${locator} · row ${r + 1}, cell ${c + 1}`);
      }
      objects(item.elementGroup?.children, locator);
    }
  }
  for (const [index, slide] of (document.slides ?? []).entries()) {
    const location = 'Slide ' + (index + 1);
    objects(slide.pageElements, location);
    const notes = slide.slideProperties?.notesPage;
    if (notes) objects(notes.pageElements?.filter(item => item.objectId === notes.notesProperties?.speakerNotesObjectId), location + ' · speaker notes');
  }
  return result;
}

function sheetsData(document) {
  return (document.sheets ?? []).map(sheet => {
    const rows = new Map();
    for (const block of sheet.data ?? []) {
      for (const [offset, row] of (block.rowData ?? []).entries()) {
        const number = (block.startRow ?? 0) + offset + 1;
        const cells = rows.get(number) ?? {};
        for (const [index, cell] of (row.values ?? []).entries()) {
          const effective = cell.effectiveValue ?? {};
          const formula = cell.userEnteredValue?.formulaValue;
          const value = effective.numberValue ?? effective.stringValue ?? effective.boolValue ?? cell.formattedValue;
          if (value !== undefined || formula !== undefined) cells[(block.startColumn ?? 0) + index] = {
            value: String(value ?? ''), formula: formula ?? null,
            serialDate: ['DATE', 'DATE_TIME'].includes(cell.effectiveFormat?.numberFormat?.type) && typeof value === 'number',
            error: !!effective.errorValue, display: cell.formattedValue ?? '', link: cell.hyperlink ?? ''
          };
        }
        if (Object.keys(cells).length) rows.set(number, cells);
      }
    }
    return { name: sheet.properties.title, epoch: '1900', rows: [...rows].map(([number, cells]) => ({ number, cells })) };
  });
}

export async function googleSnapshot(value, token, fetcher = fetch) {
  if (typeof token !== 'string' || !/^[\w.\-~+/=]{15,4096}$/.test(token)) throw new Error('Connect your Google account again.');
  const { id, kind } = googleFile(value);
  const { host } = specifications[kind];
  if (kind === 'docs') {
    const document = await get(host, '/v1/documents/' + id + '?includeTabsContent=true', token, fetcher);
    return { kind, id, title: document.title, revision: document.revisionId ?? null, evidence: docsEvidence(document) };
  }
  if (kind === 'slides') {
    const document = await get(host, '/v1/presentations/' + id, token, fetcher);
    return { kind, id, title: document.title, revision: document.revisionId ?? null, evidence: slidesEvidence(document) };
  }
  const meta = await get(host, '/v4/spreadsheets/' + id + '?fields=properties(title,locale,timeZone),sheets(properties(title,gridProperties(rowCount,columnCount)))', token, fetcher);
  const tabs = meta.sheets?.filter(item => item.properties?.gridProperties) ?? [];
  if (!tabs.length || tabs.length > 20) throw new Error('Use a sheet with 1–20 grid tabs.');
  const query = new URLSearchParams({
    fields: 'sheets(properties(title),data(startRow,startColumn,rowData(values(effectiveValue,userEnteredValue(formulaValue),effectiveFormat(numberFormat(type)),formattedValue,hyperlink))))'
  });
  for (const { properties } of tabs) {
    const { rowCount, columnCount } = properties.gridProperties;
    if (rowCount > 5000 || columnCount > 100) throw new Error('A Google Sheets tab exceeds 5,000 grid rows or 100 columns. Resize an import copy or export a CSV range.');
    query.append('ranges', "'" + properties.title.replaceAll("'", "''") + "'");
  }
  const document = await get(host, '/v4/spreadsheets/' + id + '?' + query, token, fetcher);
  const sheetData = sheetsData(document);
  return { kind, id, title: meta.properties.title, locale: meta.properties.locale, timezone: meta.properties.timeZone, sheets: sheetData };
}
