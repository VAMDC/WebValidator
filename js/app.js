import { TextViewer } from './viewer.js';
import { BLOCKS, buildLineIndex, scanDocument, findElementSpan, lineOf } from './xmlscan.js';
import { loadSchemaSet, addLocalFiles, clearSchemaCache, LOCAL_ORIGIN } from './schemas.js';
import { prettyPrint, validate } from './validate.js';
import { fetchCapabilities, fetchAvailability, fetchDocument, previewQuery, queryURL, normalizeQuery, NetError } from './node.js';
import { buildReport } from './report.js';

const $ = (id) => document.getElementById(id);

// ---------- settings ----------
const DEFAULTS = {
  tapSuffix: 'sync?LANG=VSS2&REQUEST=doQuery&FORMAT=XSAMS&QUERY=',
  prettyPrint: true,
  connectTimeout: 15000,
  dataTimeout: 60000,
  schemas: [
    { ns: 'http://vamdc.org/xml/xsams/1.0', url: 'schemas/xsams-1.0/xsams.xsd' },
    { ns: 'http://vamdc.org/xml/xsams/0.3', url: 'schemas/xsams-0.3/xsams.xsd' },
  ],
  noNsSchema: '',
  nodesURL: 'data/nodes.json',
  consumersURL: 'data/consumers.json',
  searchIgnoreCase: false,
};
const settings = loadSettings();
function loadSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem('tapvalidator.settings') || '{}') };
  } catch {
    return { ...DEFAULTS };
  }
}
function saveSettings() {
  localStorage.setItem('tapvalidator.settings', JSON.stringify(settings));
}
const store = {
  get(key) {
    try { return JSON.parse(localStorage.getItem('tapvalidator.' + key) || '[]'); } catch { return []; }
  },
  push(key, value, max = 10) {
    const list = [value, ...this.get(key).filter((v) => v !== value)].slice(0, max);
    localStorage.setItem('tapvalidator.' + key, JSON.stringify(list));
    return list;
  },
};

// ---------- state ----------
const S = {
  nodes: [],
  nodesMeta: null,
  consumers: [],
  node: null, // {capsURL, tapURL, caps, capsFrom, availability, snapshot}
  doc: null, // {text, starts, origin, fileName, scan, errors, schemaLabel, bytes}
  abort: null,
  activeBlock: null,
  blockIndex: {},
  selectedError: -1,
  batchAbort: null,
  batchRows: [],
};

const viewer = new TextViewer($('viewer'), {
  onDblClick: (line) => viewer.scrollToLine(line),
});

// ---------- logging / messages ----------
function log(msg, level = '') {
  const t = new Date().toTimeString().slice(0, 8);
  const span = document.createElement('span');
  if (level) span.className = level;
  span.textContent = `${t}  ${msg}\n`;
  $('log').append(span);
  $('log').parentElement.scrollTop = 1e9;
  if (level === 'e') console.error(msg);
}
function message(title, body) {
  $('msgTitle').textContent = title;
  const b = $('msgBody');
  b.replaceChildren();
  if (typeof body === 'string') b.textContent = body;
  else b.append(body);
  $('dlgMessage').showModal();
}
function fail(title, e) {
  log(`${title}: ${e.message}`, 'e');
  if (e.kind === 'abort') return;
  message(title, e.message + (e.detail ? `\n\n${e.detail.slice(0, 3000)}` : ''));
}
const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} kB` : `${(n / 1048576).toFixed(2)} MB`);
const fmtMs = (ms) => (ms < 1000 ? `${ms.toFixed(0)} ms` : `${(ms / 1000).toFixed(2)} s`);
function download(name, text, type = 'application/xml') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
function setProgress(text) {
  $('progress').textContent = text;
}
function setBusy(busy) {
  for (const id of ['btnQuery', 'btnPreview', 'btnOpen', 'btnOpenURL', 'btnReload', 'btnConnect']) $(id).disabled = busy;
  $('btnStop').disabled = !busy;
}

// ---------- node list ----------
async function loadNodeList() {
  try {
    const r = await fetch(settings.nodesURL);
    const data = await r.json();
    S.nodes = data.nodes || data;
    S.nodesMeta = data.generated ? data : null;
    const sel = $('nodeSelect');
    sel.length = 1;
    for (const [i, n] of S.nodes.entries()) {
      const o = new Option(n.title + (n.capabilitiesError ? '  (no capabilities)' : ''), String(i));
      o.title = n.tapURL;
      sel.add(o);
    }
    log(`Loaded ${S.nodes.length} nodes from ${settings.nodesURL}${S.nodesMeta ? ` (snapshot ${S.nodesMeta.generated})` : ''}`);
  } catch (e) {
    log(`Could not load node list ${settings.nodesURL}: ${e.message}`, 'w');
  }
  try {
    const r = await fetch(settings.consumersURL);
    const data = await r.json();
    S.consumers = (data.consumers || data).map((c) => ({ ...c, ivoId: c.ivoId || (c.id.startsWith('ivo://') ? c.id : `ivo://vamdc/${c.id}`) }));
  } catch (e) {
    log(`Could not load processor list ${settings.consumersURL}: ${e.message}`, 'w');
  }
}

function snapshotFor(capsURL, tapURL) {
  const norm = (u) => (u || '').replace(/\/+$/, '');
  return S.nodes.find((n) => (capsURL && norm(n.capabilitiesURL) === norm(capsURL)) || (!capsURL && tapURL && norm(n.tapURL) === norm(tapURL))) || null;
}

$('nodeSelect').addEventListener('change', () => {
  const n = S.nodes[+$('nodeSelect').value];
  if (!n) return;
  $('capsURL').value = n.capabilitiesURL || '';
  $('tapURL').value = n.tapURL || '';
  connect();
});

// ---------- connect: capabilities + availability ----------
async function connect() {
  const capsURL = $('capsURL').value.trim();
  let tapURL = $('tapURL').value.trim();
  const status = $('nodeStatus');
  const node = { capsURL, tapURL, caps: null, capsFrom: null, availability: null, snapshot: snapshotFor(capsURL, tapURL) };
  S.node = node;
  status.className = 'pill';
  status.textContent = 'connecting…';
  if (capsURL) {
    store.push('caps', capsURL);
    refreshDatalists();
    try {
      node.caps = await fetchCapabilities(capsURL, { connectTimeout: settings.connectTimeout });
      node.capsFrom = 'live';
      log(`Capabilities read from ${capsURL}`);
    } catch (e) {
      if (node.snapshot && node.snapshot.restrictables?.length) {
        node.caps = node.snapshot;
        node.capsFrom = 'snapshot';
        log(`Capabilities not readable live (${e.message}); using snapshot${S.nodesMeta ? ' from ' + S.nodesMeta.generated : ''}`, 'w');
      } else {
        log(`Capabilities: ${e.message}`, 'e');
        status.className = 'pill bad';
        status.textContent = 'capabilities failed';
        status.title = e.message;
        updateNodeInfo();
        if (!tapURL) return;
      }
    }
    // live capabilities carry the node's advertised accessURL as tapURL; the snapshot keeps the registered one
    const advertised = node.capsFrom === 'live' ? node.caps?.tapURL : node.caps?.advertisedTapURL;
    const norm = (u) => (u || '').replace(/\/+$/, '');
    if (advertised && !tapURL) {
      tapURL = advertised;
      $('tapURL').value = tapURL;
    } else if (advertised && norm(advertised) !== norm(tapURL)) {
      node.advertisedMismatch = advertised;
      log(`The capabilities advertise the TAP endpoint ${advertised}, not ${tapURL}; querying ${tapURL}. Clear the TAP field and reconnect to use the advertised one.`, 'w');
    }
  } else if (node.snapshot) {
    node.caps = node.snapshot;
    node.capsFrom = 'snapshot';
  }
  node.tapURL = tapURL;
  if (node.caps?.availabilityURL) {
    try {
      node.availability = await fetchAvailability(node.caps.availabilityURL, { connectTimeout: settings.connectTimeout });
      log(`Availability: ${node.availability.available ? 'available' : 'UNAVAILABLE'} ${node.availability.notes.join(' ')}`);
    } catch (e) {
      node.availability = { error: e.message };
      log(`Availability endpoint not readable: ${e.message}`, 'w');
    }
  }
  const av = node.availability;
  if (av && av.available === false) {
    status.className = 'pill bad';
    status.textContent = 'unavailable';
  } else if (node.capsFrom === 'live') {
    status.className = av && !av.error ? 'pill ok' : 'pill warn';
    status.textContent = av && !av.error ? 'available' : 'connected, availability unknown';
  } else if (node.capsFrom === 'snapshot') {
    status.className = 'pill warn';
    status.textContent = 'capabilities from snapshot';
  } else if (tapURL) {
    status.className = 'pill warn';
    status.textContent = 'TAP URL only';
  } else {
    status.className = 'pill';
    status.textContent = 'not connected';
  }
  status.title = [av?.notes?.join(' '), av?.error].filter(Boolean).join('\n');
  updateNodeInfo();
  updateHash();
  $('sourceStatus').textContent = tapURL ? `Network mode, node ${tapURL}` : '';
}

function updateNodeInfo() {
  const n = S.node, caps = n?.caps;
  const dl = $('nodeInfoList');
  dl.replaceChildren();
  const add = (k, v) => {
    if (!v) return;
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    dl.append(dt, dd);
  };
  if (caps) {
    add('Title', n.snapshot?.title);
    add('IVOA ID', n.snapshot?.ivoId);
    add('Standard', caps.versionOfStandards);
    add('Software', caps.versionOfSoftware);
    if (n.advertisedMismatch) add('Advertised TAP', `${n.advertisedMismatch} (differs from the TAP URL in use)`);
    add('Caps from', n.capsFrom === 'snapshot' ? `snapshot ${S.nodesMeta?.generated || ''} (live endpoint not readable from the browser)` : 'live endpoint');
    add('Availability', n.availability ? (n.availability.error ? 'unknown (not readable)' : `${n.availability.available} ${n.availability.notes.join(' ')}`) : caps.availabilityURL ? '' : 'no endpoint declared');
    add('Returnables', caps.returnables?.length ? String(caps.returnables.length) : '');
  }
  $('nodeInfo').hidden = !dl.children.length;
  const restr = caps?.restrictables || [];
  renderList($('restrictables'), restr, (r) => appendRestrictable(r), $('restrFilter').value);
  renderList($('sampleQueries'), caps?.sampleQueries || [], (q) => {
    $('query').value = q;
    $('query').focus();
  });
}

function renderList(ul, items, onClick, filter = '') {
  ul.replaceChildren();
  const f = filter.toLowerCase();
  for (const it of items) {
    if (f && !it.toLowerCase().includes(f)) continue;
    const li = document.createElement('li');
    li.textContent = it;
    li.addEventListener('click', () => onClick(it));
    ul.append(li);
  }
}
$('restrFilter').addEventListener('input', () => updateNodeInfo());

function appendRestrictable(r) {
  const q = $('query');
  let text = q.value.trim();
  if (text.endsWith(';')) text = text.slice(0, -1);
  q.value = (text ? text + ' ' : '') + r;
  q.focus();
  q.setSelectionRange(q.value.length, q.value.length);
}

$('btnConnect').addEventListener('click', connect);
// a new capabilities URL means the TAP endpoint has to be rediscovered
$('capsURL').addEventListener('input', () => ($('tapURL').value = ''));
for (const id of ['capsURL', 'tapURL'])
  $(id).addEventListener('keydown', (e) => {
    if (e.key === 'Enter') connect();
  });

// ---------- queries ----------
function currentQueryURL(query) {
  const tap = $('tapURL').value.trim();
  if (!tap) throw new NetError('No TAP endpoint: choose a node, or enter a capabilities or TAP URL and press Connect.', 'config');
  return queryURL(tap, settings.tapSuffix, query);
}

async function checkAvailabilityBeforeQuery() {
  const url = S.node?.caps?.availabilityURL;
  if (!url || S.node.capsFrom !== 'live') return;
  try {
    const av = await fetchAvailability(url, { connectTimeout: settings.connectTimeout });
    if (!av.available) throw new NetError('Service not available: ' + av.notes.join(' '), 'unavailable');
  } catch (e) {
    if (e.kind === 'unavailable') throw e;
    log(`Availability check skipped: ${e.message}`, 'w');
  }
}

async function runQuery() {
  const query = $('query').value;
  if (!normalizeQuery(query)) return;
  let url;
  try {
    url = currentQueryURL(query);
  } catch (e) {
    return fail('Query', e);
  }
  S.abort = new AbortController();
  setBusy(true);
  setProgress('requesting…');
  log(`GET ${url}`);
  try {
    await checkAvailabilityBeforeQuery();
    const res = await fetchDocument(url, {
      signal: S.abort.signal,
      connectTimeout: settings.connectTimeout,
      dataTimeout: settings.dataTimeout,
      onProgress: (b) => setProgress(`received ${fmtBytes(b)}`),
    });
    log(`Received ${fmtBytes(res.bytes)} in ${fmtMs(res.ms)}${res.filename ? `, filename ${res.filename}` : ''}`);
    const vamdcHeaders = Object.entries(res.headers).filter(([k]) => k.startsWith('vamdc-'));
    if (vamdcHeaders.length) log('  ' + vamdcHeaders.map(([k, v]) => `${k}: ${v}`).join(', '));
    $('queryHistory').replaceChildren(...store.push('queries', normalizeQuery(query)).map((q) => new Option(q)));
    updateHash();
    await processText(res.text, { kind: 'query', query: normalizeQuery(query), url, fileName: res.filename || 'xsams.xml', bytes: res.bytes });
  } catch (e) {
    setProgress('');
    fail('Query', e);
  } finally {
    setBusy(false);
    S.abort = null;
  }
}

async function runPreview() {
  const query = $('query').value;
  if (!normalizeQuery(query)) return;
  let url;
  try {
    url = currentQueryURL(query);
  } catch (e) {
    return fail('Preview', e);
  }
  setBusy(true);
  setProgress('HEAD…');
  log(`HEAD ${url}`);
  S.abort = new AbortController();
  try {
    await checkAvailabilityBeforeQuery();
    const r = await previewQuery(url, { signal: S.abort.signal, connectTimeout: settings.connectTimeout });
    const t = document.createElement('div');
    if (r.status === 204) t.textContent = 'HTTP 204: the node has no data for this query.';
    else {
      const table = document.createElement('table');
      for (const [k, v] of Object.entries(r.metrics)) table.insertRow().append(Object.assign(document.createElement('td'), { textContent: k }), Object.assign(document.createElement('td'), { textContent: v }));
      t.append(table);
      if (!Object.keys(r.metrics).some((k) => k.startsWith('VAMDC-COUNT'))) {
        const p = document.createElement('p');
        p.className = 'hint';
        p.textContent = 'No VAMDC-COUNT-* headers are readable. Either the node does not send them, or it does not list them in Access-Control-Expose-Headers. ' + `Headers visible to the browser: ${r.exposed.join(', ') || 'none'}.`;
        t.append(p);
      }
    }
    log(`HEAD: ${JSON.stringify(r.metrics)}`);
    message('Query preview', t);
  } catch (e) {
    fail('Preview', e);
  } finally {
    setProgress('');
    setBusy(false);
    S.abort = null;
  }
}

$('btnQuery').addEventListener('click', runQuery);
$('btnPreview').addEventListener('click', runPreview);
$('btnStop').addEventListener('click', () => S.abort?.abort());
$('query').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    runQuery();
  }
});

// ---------- files / URLs ----------
$('btnOpen').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', () => {
  const f = $('fileInput').files[0];
  if (f) openFile(f);
  $('fileInput').value = '';
});
async function openFile(file) {
  setBusy(true);
  setProgress(`reading ${file.name}…`);
  try {
    const text = await file.text();
    log(`Opened file ${file.name} (${fmtBytes(file.size)})`);
    await processText(text, { kind: 'file', file, fileName: file.name, bytes: file.size });
  } catch (e) {
    fail('Open', e);
  } finally {
    setBusy(false);
  }
}
async function openURL(url) {
  S.abort = new AbortController();
  setBusy(true);
  log(`GET ${url}`);
  try {
    const res = await fetchDocument(url, {
      signal: S.abort.signal,
      connectTimeout: settings.connectTimeout,
      dataTimeout: settings.dataTimeout,
      onProgress: (b) => setProgress(`received ${fmtBytes(b)}`),
    });
    await processText(res.text, { kind: 'url', url, fileName: res.filename || url.split('/').pop().split('?')[0] || 'document.xml', bytes: res.bytes });
  } catch (e) {
    setProgress('');
    fail('Open URL', e);
  } finally {
    setBusy(false);
    S.abort = null;
  }
}
$('btnOpenURL').addEventListener('click', () => {
  const url = prompt('Open XML document from URL', S.doc?.origin.url || '');
  if (url) openURL(url.trim());
});
$('btnReload').addEventListener('click', reload);
function reload() {
  const o = S.doc?.origin;
  if (!o) return message('Reload', 'No document was loaded.');
  if (o.kind === 'file') openFile(o.file);
  else if (o.url) openURL(o.url);
}
$('btnSave').addEventListener('click', () => {
  if (!S.doc) return message('Save', 'No document to save.');
  download(S.doc.origin.fileName || 'xsams.xml', S.doc.text);
});
$('btnReport').addEventListener('click', () => {
  if (!S.doc) return message('Save report', 'No document loaded.');
  download((S.doc.origin.fileName || 'xsams.xml') + '.report.xml', makeReport(S.doc));
});

const viewerEl = $('viewer');
viewerEl.addEventListener('dragover', (e) => {
  e.preventDefault();
  viewerEl.classList.add('dragover');
});
viewerEl.addEventListener('dragleave', () => viewerEl.classList.remove('dragover'));
viewerEl.addEventListener('drop', (e) => {
  e.preventDefault();
  viewerEl.classList.remove('dragover');
  const f = e.dataTransfer.files[0];
  if (f) openFile(f);
});

// ---------- processing: pretty-print, validate, scan ----------
function sniffRoot(text) {
  const re = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>[]*(?:\[[\s\S]*?\])?\s*>|<([^\s\/>!?]+)([^>]*)>/g;
  let m;
  while ((m = re.exec(text))) {
    if (!m[1]) continue;
    const pfx = m[1].includes(':') ? m[1].split(':')[0] : '';
    const nm = m[2].match(new RegExp(`xmlns${pfx ? ':' + pfx : ''}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`));
    return { name: m[1].split(':').pop(), ns: nm ? nm[1] ?? nm[2] : '' };
  }
  return null;
}

async function schemaFor(ns) {
  const entry = settings.schemas.find((s) => s.ns === ns);
  const url = entry ? entry.url : !ns ? settings.noNsSchema : null;
  if (!url) return null;
  const set = await loadSchemaSet(url);
  return { set, label: `${url.startsWith(LOCAL_ORIGIN) ? 'local ' + url.slice(LOCAL_ORIGIN.length) : url}` };
}

async function processText(text, origin) {
  const t0 = performance.now();
  let wfErrors = [];
  if (settings.prettyPrint) {
    setProgress('pretty-printing…');
    const pp = await prettyPrint(text);
    if (pp.text !== null) text = pp.text;
    else {
      wfErrors = pp.errors;
      log('Document is not well-formed; showing it unformatted', 'w');
    }
  }
  setProgress('indexing…');
  await tick();
  const starts = buildLineIndex(text);
  viewer.setDocument(text, starts);
  $('dropHint').hidden = true;

  const root = sniffRoot(text);
  let schema = null;
  const notes = [];
  try {
    schema = root ? await schemaFor(root.ns) : null;
    if (!schema) notes.push(root ? `no schema configured for namespace "${root.ns || '(none)'}"; checked well-formedness only` : 'no root element found');
  } catch (e) {
    notes.push(`schema could not be loaded: ${e.message}`);
    log(`Schema: ${e.message}`, 'e');
  }

  setProgress('validating…');
  const tv = performance.now();
  const v = wfErrors.length ? { errors: wfErrors, schemaErrors: [], wellFormed: false } : await validate(text, schema?.set);
  const validateMs = performance.now() - tv;
  if (v.schemaFailed) {
    notes.push('schema failed to compile');
    for (const e of v.schemaErrors.slice(0, 20)) log(`Schema: ${e.raw}`, 'e');
  }

  setProgress('scanning…');
  await tick();
  const scan = scanDocument(text, v.wellFormed && schema ? schema.set.idInfo : null);

  const errors = [];
  for (const e of v.errors)
    errors.push({ kind: v.wellFormed ? 'schema-validity' : 'wf', line: e.line - 1, element: e.element, message: explainDuplicate(e.message, scan.dupIds), context: e.context });
  for (const r of scan.dangling)
    errors.push({ kind: 'idref', line: lineOf(starts, r.offset), offset: r.offset, element: r.name, message: r.attr ? `Attribute ${r.attr}="${r.value}" refers to an ID that does not exist in the document` : `<${r.name}>${r.value}</${r.name}> refers to an ID that does not exist in the document` });
  if (v.schemaFailed) errors.unshift({ kind: 'schema', line: -1, element: null, message: 'The schema did not compile; see the log. ' + (v.schemaErrors[0]?.raw || '') });
  errors.sort((a, b) => a.line - b.line);

  S.doc = { text, starts, origin, scan, errors, root, schemaLabel: schema?.label, notes, bytes: origin.bytes ?? text.length, wellFormed: v.wellFormed };
  S.activeBlock = null;
  S.blockIndex = {};
  S.selectedError = -1;
  viewer.setErrorLines(new Set(errors.filter((e) => e.line >= 0).map((e) => e.line)));
  renderErrors();
  renderLocator();
  const total = performance.now() - t0;
  const blockSummary = BLOCKS.filter(([n]) => scan.blocks[n].start.length).map(([n]) => `${n} ${scan.blocks[n].start.length}`).join(', ');
  $('docStatus').textContent =
    `${origin.fileName || ''}  ·  ${starts.length.toLocaleString()} lines, ${fmtBytes(S.doc.bytes)}  ·  ` +
    (v.wellFormed ? (schema ? `${errors.length ? errors.length + ' errors' : 'valid'} against ${schema.label}` : notes.join('; ')) : 'NOT well-formed') +
    `  ·  ${fmtMs(total)}`;
  log(`${origin.fileName}: ${starts.length} lines; ${blockSummary || 'no XSAMS blocks'}; ${scan.idCount} IDs, ${scan.refCount} references; ` +
      `${errors.length} errors (validation ${fmtMs(validateMs)}, total ${fmtMs(total)})${notes.length ? '; ' + notes.join('; ') : ''}`);
  setProgress('');
  if (errors.length) selectTab('errors');
}

const tick = () => new Promise((r) => setTimeout(r, 0));

// libxml2 reports a repeated xs:ID value only as "not a valid value of the atomic type"
function explainDuplicate(msg, dupIds) {
  const m = msg.match(/attribute '[^']+': '([^']*)' is not a valid value of the atomic type/);
  return m && dupIds.has(m[1]) ? `${msg} The ID '${m[1]}' occurs more than once in the document.` : msg;
}

// ---------- errors panel ----------
const MAX_ERROR_ROWS = 5000;
function renderErrors() {
  const tb = $('errors').tBodies[0];
  tb.replaceChildren();
  const errs = S.doc?.errors || [];
  const badge = $('errCount');
  badge.textContent = S.doc ? String(errs.length) : '';
  badge.className = 'badge ' + (S.doc ? (errs.length ? 'bad' : 'ok') : '');
  if (S.doc && !errs.length) {
    const td = tb.insertRow().insertCell();
    td.colSpan = 3;
    td.className = 'none';
    td.textContent = S.doc.schemaLabel ? `Document is valid against ${S.doc.schemaLabel}, and all ID references resolve.` : S.doc.notes.join('; ');
    return;
  }
  const frag = document.createDocumentFragment();
  errs.slice(0, MAX_ERROR_ROWS).forEach((e, i) => {
    const tr = document.createElement('tr');
    tr.className = 'kind-' + e.kind;
    tr.dataset.i = i;
    const c1 = document.createElement('td');
    c1.textContent = e.line >= 0 ? e.line + 1 : '';
    const c2 = document.createElement('td');
    c2.textContent = e.element || '';
    const c3 = document.createElement('td');
    c3.textContent = e.message;
    if (e.context?.length) {
      const pre = document.createElement('pre');
      pre.textContent = e.context.join('\n');
      c3.append(pre);
    }
    tr.append(c1, c2, c3);
    frag.append(tr);
  });
  tb.append(frag);
  if (errs.length > MAX_ERROR_ROWS) {
    const td = tb.insertRow().insertCell();
    td.colSpan = 3;
    td.textContent = `… ${errs.length - MAX_ERROR_ROWS} more errors (all are in the saved report)`;
  }
}
$('errors').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-i]');
  if (!tr) return;
  selectError(+tr.dataset.i);
});

function errorSpan(err) {
  const { text, starts } = S.doc;
  if (err.line < 0) return null;
  const ls = starts[err.line];
  const le = err.line + 1 < starts.length ? starts[err.line + 1] : text.length;
  if (err.offset !== undefined) return findElementSpan(text, err.element, err.offset, err.offset) || { start: err.offset, end: err.offset + 1 };
  if (err.element && err.kind !== 'wf') {
    const sp = findElementSpan(text, err.element, ls, le);
    if (sp) return sp;
  }
  return { start: ls, end: Math.max(ls, le - 1) };
}

function selectError(i) {
  const err = S.doc.errors[i];
  S.selectedError = i;
  for (const tr of $('errors').tBodies[0].rows) tr.classList.toggle('sel', +tr.dataset.i === i);
  const sp = errorSpan(err);
  if (!sp) return;
  viewer.setHighlight(sp);
  viewer.revealOffset(sp.start);
}

function makeReport(doc) {
  const { text, starts } = doc;
  const rc = (off) => {
    const l = lineOf(starts, off);
    return [l + 1, off - starts[l] + 1];
  };
  const errors = doc.errors.map((e, i) => {
    const out = { elementName: e.element || '', message: e.message };
    if (i < 20000) {
      const sp = errorSpan(e);
      if (sp) [[out.startRow, out.startCol], [out.endRow, out.endCol]] = [rc(sp.start), rc(Math.max(sp.start, sp.end - 1))];
    }
    return out;
  });
  const o = doc.origin;
  return buildReport({
    capabilitiesURL: o.kind === 'query' ? S.node?.capsURL || '' : '',
    tapURL: o.kind === 'query' ? $('tapURL').value.trim() : o.url || '',
    available: starts.length > 0 && text.length > 0,
    query: o.query || '',
    fileName: o.fileName || '',
    size: doc.bytes,
    rowCount: starts.length,
    blocks: doc.scan.blocks,
    errors,
  });
}

// ---------- block locator ----------
function renderLocator() {
  const t = $('locator');
  t.replaceChildren();
  if (!S.doc) return;
  for (const [name] of BLOCKS) {
    const b = S.doc.scan.blocks[name];
    const n = b.start.length;
    const tr = t.insertRow();
    tr.dataset.name = name;
    if (!n) tr.className = 'empty';
    const tdName = tr.insertCell();
    tdName.className = 'name';
    tdName.textContent = name;
    tdName.title = 'Jump to the selected block of this type';
    const tdCount = tr.insertCell();
    tdCount.className = 'count';
    tdCount.textContent = n.toLocaleString();
    const tdIdx = tr.insertCell();
    const tdNext = tr.insertCell();
    if (!n) continue;
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.min = 1;
    inp.max = n;
    inp.value = (S.blockIndex[name] ?? 0) + 1;
    inp.addEventListener('change', () => gotoBlock(name, Math.min(n, Math.max(1, +inp.value || 1)) - 1));
    tdIdx.append(inp);
    const btn = document.createElement('button');
    btn.textContent = '›';
    btn.title = 'Next block of this type after the current position';
    btn.addEventListener('click', () => nextBlock(name));
    tdNext.append(btn);
    tdName.addEventListener('click', () => gotoBlock(name, S.blockIndex[name] ?? 0));
  }
}

function gotoBlock(name, idx) {
  const b = S.doc.scan.blocks[name];
  if (!b.start.length) return;
  S.activeBlock = name;
  S.blockIndex[name] = idx;
  const start = b.start[idx], end = b.end[idx] > 0 ? b.end[idx] : start + 1;
  viewer.setHighlight({ start, end });
  viewer.revealOffset(start);
  for (const tr of $('locator').rows) {
    tr.classList.toggle('active', tr.dataset.name === name);
    if (tr.dataset.name === name) tr.querySelector('input').value = idx + 1;
  }
}

function nextBlock(name) {
  const b = S.doc.scan.blocks[name];
  const from = S.doc.starts[Math.min(viewer.cursorLine, S.doc.starts.length - 1)];
  const curIdx = S.activeBlock === name ? S.blockIndex[name] : -1;
  // first block starting after the cursor (or after the current block of this type)
  const after = Math.max(from, curIdx >= 0 ? b.start[curIdx] + 1 : from);
  let lo = 0, hi = b.start.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (b.start[mid] < after) lo = mid + 1;
    else hi = mid;
  }
  gotoBlock(name, lo < b.start.length ? lo : 0);
}

// ---------- find ----------
function openFind() {
  $('findBar').hidden = false;
  $('findCase').checked = settings.searchIgnoreCase;
  $('findText').focus();
  $('findText').select();
}
function findNext() {
  if (!S.doc) return;
  const word = $('findText').value;
  if (!word) return;
  const ic = $('findCase').checked;
  if (ic !== settings.searchIgnoreCase) {
    settings.searchIgnoreCase = ic;
    saveSettings();
  }
  let hay = S.doc.text;
  let needle = word;
  if (ic) {
    S.doc.lower ??= S.doc.text.toLowerCase();
    hay = S.doc.lower;
    needle = word.toLowerCase();
  }
  const from = viewer.hit ? viewer.hit.start + 1 : S.doc.starts[viewer.cursorLine] ?? 0;
  let i = hay.indexOf(needle, from);
  let wrapped = false;
  if (i < 0) {
    i = hay.indexOf(needle);
    wrapped = true;
  }
  if (i < 0) {
    $('findStatus').textContent = 'not found';
    viewer.setHit(null);
    return;
  }
  $('findStatus').textContent = `line ${(lineOf(S.doc.starts, i) + 1).toLocaleString()}${wrapped ? ' (wrapped)' : ''}`;
  viewer.setHit({ start: i, end: i + word.length });
  viewer.revealOffset(i);
}
$('btnFind').addEventListener('click', openFind);
$('btnFindNext').addEventListener('click', findNext);
$('btnFindClose').addEventListener('click', () => {
  $('findBar').hidden = true;
  viewer.setHit(null);
});
$('findText').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') findNext();
  if (e.key === 'Escape') $('btnFindClose').click();
});
$('findText').addEventListener('input', () => viewer.setHit(null));

// ---------- tabs, splitter ----------
function selectTab(name) {
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('active', b.dataset.tab === name);
  $('tab-errors').hidden = name !== 'errors';
  $('tab-log').hidden = name !== 'log';
}
for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => selectTab(b.dataset.tab));
$('splitter').addEventListener('mousedown', (e) => {
  e.preventDefault();
  const center = $('center');
  const rect = center.getBoundingClientRect();
  const move = (ev) => {
    const h = Math.min(rect.height - 80, Math.max(60, rect.bottom - ev.clientY));
    center.style.setProperty('--bottom-h', h + 'px');
  };
  const up = () => {
    removeEventListener('mousemove', move);
    removeEventListener('mouseup', up);
  };
  addEventListener('mousemove', move);
  addEventListener('mouseup', up);
});

// ---------- settings dialog ----------
function schemaRow(ns = '', url = '') {
  const tr = $('schemaTable').tBodies[0].insertRow();
  for (const [cls, val] of [['ns', ns], ['url', url]]) {
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = cls;
    inp.value = val;
    inp.spellcheck = false;
    tr.insertCell().append(inp);
  }
  const del = document.createElement('button');
  del.type = 'button';
  del.textContent = '×';
  del.addEventListener('click', () => tr.remove());
  tr.insertCell().append(del);
}
function fillSettings(s) {
  $('schemaTable').tBodies[0].replaceChildren();
  for (const { ns, url } of s.schemas) schemaRow(ns, url);
  $('setNoNs').value = s.noNsSchema;
  $('setSuffix').value = s.tapSuffix;
  $('setConnTimeout').value = s.connectTimeout;
  $('setDataTimeout').value = s.dataTimeout;
  $('setNodesURL').value = s.nodesURL;
  $('setConsumersURL').value = s.consumersURL;
  $('setPretty').checked = s.prettyPrint;
}
$('btnSettings').addEventListener('click', () => {
  fillSettings(settings);
  $('dlgSettings').showModal();
});
$('btnAddSchema').addEventListener('click', () => schemaRow());
$('btnSettingsDefaults').addEventListener('click', () => fillSettings(DEFAULTS));
$('dlgSettings').addEventListener('close', () => {
  if ($('dlgSettings').returnValue !== 'save') return;
  const listsChanged = settings.nodesURL !== $('setNodesURL').value.trim() || settings.consumersURL !== $('setConsumersURL').value.trim();
  settings.schemas = [...$('schemaTable').tBodies[0].rows]
    .map((tr) => ({ ns: tr.querySelector('.ns').value.trim(), url: tr.querySelector('.url').value.trim() }))
    .filter((r) => r.url);
  settings.noNsSchema = $('setNoNs').value.trim();
  settings.tapSuffix = $('setSuffix').value;
  settings.connectTimeout = +$('setConnTimeout').value || 0;
  settings.dataTimeout = +$('setDataTimeout').value || 0;
  settings.nodesURL = $('setNodesURL').value.trim();
  settings.consumersURL = $('setConsumersURL').value.trim();
  settings.prettyPrint = $('setPretty').checked;
  saveSettings();
  clearSchemaCache();
  log('Settings saved');
  if (listsChanged) loadNodeList();
});
$('schemaFolder').addEventListener('change', async () => {
  const files = [...$('schemaFolder').files].filter((f) => f.name.endsWith('.xsd'));
  const entries = await Promise.all(files.map(async (f) => ({ url: LOCAL_ORIGIN + (f.webkitRelativePath || f.name), text: await f.text() })));
  addLocalFiles(entries);
  // propose the folder's xsams.xsd (or the shortest-path XSD) for its target namespace
  const main = entries.find((e) => /\/xsams\.xsd$/.test(e.url)) || entries.sort((a, b) => a.url.length - b.url.length)[0];
  if (!main) return;
  const ns = main.text.match(/targetNamespace\s*=\s*["']([^"']*)["']/)?.[1] || '';
  const rows = [...$('schemaTable').tBodies[0].rows];
  const row = rows.find((tr) => tr.querySelector('.ns').value.trim() === ns);
  if (row) row.querySelector('.url').value = main.url;
  else schemaRow(ns, main.url);
  $('schemaFolderInfo').textContent = `${entries.length} XSD files loaded for this session; ${main.url.slice(LOCAL_ORIGIN.length)} mapped to "${ns || '(no namespace)'}". Press Save to use it. Local folders are not remembered across page reloads.`;
});

// ---------- processors ----------
$('btnProcessors').addEventListener('click', () => {
  const tb = $('procTable').tBodies[0];
  tb.replaceChildren();
  const prefs = new Set(S.node?.caps?.processors || []);
  for (const c of S.consumers) {
    const tr = tb.insertRow();
    if (prefs.has(c.ivoId)) tr.className = 'pref';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = c.ivoId;
    cb.checked = prefs.has(c.ivoId);
    tr.insertCell().append(cb);
    tr.insertCell().textContent = c.name;
    tr.insertCell().textContent = c.ivoId;
    const a = document.createElement('a');
    a.href = c.url;
    a.target = '_blank';
    a.textContent = c.url;
    tr.insertCell().append(a);
    tr.title = c.description || '';
  }
  const unknown = [...prefs].filter((p) => !S.consumers.some((c) => c.ivoId === p));
  $('procInfo').textContent =
    `${S.consumers.length} XSAMS processors (consumer services) known.` +
    (prefs.size ? ` The connected node lists ${prefs.size} as preferred (★)${unknown.length ? `; not in the list: ${unknown.join(', ')}` : ''}.` : '') +
    ' "Send" posts the URL of the current document to the processor and opens its result in a new tab.';
  $('btnProcSend').disabled = !(S.doc?.origin.url);
  $('dlgProcessors').showModal();
});
const selectedProcs = () => [...$('procTable').querySelectorAll('input:checked')].map((i) => S.consumers.find((c) => c.ivoId === i.value));
$('btnProcCopy').addEventListener('click', async () => {
  const sel = selectedProcs();
  if (!sel.length) return;
  const s = 'processors=' + sel.map((c) => c.ivoId).join('#');
  await navigator.clipboard.writeText(s);
  log(`Copied: ${s}`);
});
$('btnProcCSV').addEventListener('click', () => {
  const q = (s) => '"' + String(s).replaceAll('"', '""') + '"';
  download('processors.csv', S.consumers.map((c) => [c.ivoId, c.name, c.url].map(q).join(',')).join('\n') + '\n', 'text/csv');
});
$('btnProcSend').addEventListener('click', () => {
  const url = S.doc?.origin.url;
  for (const c of selectedProcs()) {
    const f = document.createElement('form');
    f.method = 'POST';
    f.action = c.url;
    f.target = '_blank';
    f.append(Object.assign(document.createElement('input'), { type: 'hidden', name: 'url', value: url }));
    document.body.append(f);
    f.submit();
    f.remove();
    log(`Sent ${url} to ${c.url}`);
  }
});

// ---------- batch ----------
$('btnBatch').addEventListener('click', () => {
  if (!$('batchQueries').value.trim()) $('batchQueries').value = (S.node?.caps?.sampleQueries || []).join('\n');
  $('dlgBatch').showModal();
});
$('btnBatchSamples').addEventListener('click', () => ($('batchQueries').value = (S.node?.caps?.sampleQueries || []).join('\n')));
$('btnBatchStop').addEventListener('click', () => S.batchAbort?.abort());
$('btnBatchRun').addEventListener('click', async () => {
  const queries = $('batchQueries').value.split('\n').map((q) => q.trim()).filter(Boolean);
  if (!queries.length) return;
  const tb = $('batchTable').tBodies[0];
  tb.replaceChildren();
  S.batchRows = [];
  S.batchAbort = new AbortController();
  $('btnBatchRun').disabled = true;
  $('btnBatchStop').disabled = false;
  const tap = $('tapURL').value.trim();
  for (const [i, q] of queries.entries()) {
    if (S.batchAbort.signal.aborted) break;
    const tr = tb.insertRow();
    const cells = Array.from({ length: 8 }, () => tr.insertCell());
    cells[0].textContent = i;
    cells[1].textContent = q;
    cells[2].textContent = 'running…';
    const row = { query: q };
    S.batchRows.push(row);
    const t0 = performance.now();
    try {
      if (!tap) throw new NetError('No TAP URL', 'config');
      const url = queryURL(tap, settings.tapSuffix, q);
      const res = await fetchDocument(url, { signal: S.batchAbort.signal, connectTimeout: settings.connectTimeout, dataTimeout: settings.dataTimeout, onProgress: (b) => (cells[3].textContent = fmtBytes(b)) });
      let text = res.text;
      if (settings.prettyPrint) {
        const pp = await prettyPrint(text);
        if (pp.text !== null) text = pp.text;
      }
      const starts = buildLineIndex(text);
      const root = sniffRoot(text);
      const schema = root ? await schemaFor(root.ns) : null;
      const v = await validate(text, schema?.set);
      const scan = scanDocument(text, v.wellFormed && schema ? schema.set.idInfo : null);
      const errors = [
        ...v.errors.map((e) => ({ kind: v.wellFormed ? 'schema-validity' : 'wf', line: e.line - 1, element: e.element, message: e.message })),
        ...scan.dangling.map((r) => ({ kind: 'idref', line: lineOf(starts, r.offset), offset: r.offset, element: r.name, message: `Reference "${r.value}" does not resolve to an ID in the document` })),
      ].sort((a, b) => a.line - b.line);
      const doc = { text, starts, scan, errors, bytes: res.bytes, origin: { kind: 'query', query: normalizeQuery(q), url, fileName: `xsams${i}.xml` } };
      Object.assign(row, { status: v.wellFormed ? (errors.length ? 'invalid' : 'valid') : 'not well-formed', bytes: res.bytes, lines: starts.length, errors: errors.length, ms: performance.now() - t0, report: makeReport(doc) });
      cells[2].textContent = row.status;
      cells[2].className = errors.length ? 'bad' : 'ok';
      cells[4].textContent = row.lines.toLocaleString();
      cells[5].textContent = row.errors;
    } catch (e) {
      Object.assign(row, { status: e.message, ms: performance.now() - t0 });
      cells[2].textContent = e.message;
      cells[2].className = 'bad';
    }
    cells[6].textContent = fmtMs(row.ms);
    if (row.report) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = 'report';
      b.addEventListener('click', () => download(`report${i}.xml`, row.report));
      const l = document.createElement('button');
      l.type = 'button';
      l.textContent = 'load';
      l.title = 'Run this query in the main window';
      l.addEventListener('click', () => {
        $('dlgBatch').close();
        $('query').value = q;
        runQuery();
      });
      cells[7].append(l, ' ', b);
    }
    log(`Batch #${i}: ${row.status} (${q})`);
  }
  $('btnBatchRun').disabled = false;
  $('btnBatchStop').disabled = true;
  S.batchAbort = null;
});
$('btnBatchCSV').addEventListener('click', () => {
  const q = (s) => '"' + String(s ?? '').replaceAll('"', '""') + '"';
  const rows = [['index', 'query', 'result', 'bytes', 'lines', 'errors', 'ms'], ...S.batchRows.map((r, i) => [i, r.query, r.status, r.bytes, r.lines, r.errors, r.ms?.toFixed(0)])];
  download('batch.csv', rows.map((r) => r.map(q).join(',')).join('\n') + '\n', 'text/csv');
});

// ---------- about ----------
$('btnAbout').addEventListener('click', () =>
  message(
    'VAMDC WebValidator',
    'A browser port of the Java TAPValidator (github.com/VAMDC/VAMDC-TAP-Validator). Source: github.com/VAMDC/WebValidator\n\n' +
      'Documents are validated in the browser by libxml2 compiled to WebAssembly (xmllint-wasm), against the XSAMS schemas bundled with this page or any schema you configure. ' +
      'libxml2 does not check that IDREFs resolve, so dangling references (Xerces cvc-id.1) are checked separately.\n\n' +
      'Node and processor lists come from a snapshot of the VAMDC registry (via the StaticPortal project). ' +
      'Queries go directly from your browser to the node; this needs the node to send CORS headers. NodeSoftware does so for /sync, and since 2026-12 also for capabilities, availability and error responses; older deployments fall back to the snapshot. ' +
      'Plain-http nodes (other than localhost) can only be reached when this page itself is served over http, e.g. by running it locally with uv run serve.py.',
  ),
);

// ---------- keyboard ----------
addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key === 'o') {
    e.preventDefault();
    $('btnOpen').click();
  } else if (mod && e.key === 's') {
    e.preventDefault();
    $('btnSave').click();
  } else if (mod && e.key === 'f') {
    e.preventDefault();
    openFind();
  } else if (e.key === 'F3' || (mod && e.key === 'g')) {
    e.preventDefault();
    findNext();
  } else if (mod && e.key === 'Enter') {
    e.preventDefault();
    runQuery();
  }
});

// ---------- URL hash (shareable state) ----------
function updateHash() {
  const p = new URLSearchParams();
  const caps = $('capsURL').value.trim(), tap = $('tapURL').value.trim(), q = $('query').value.trim();
  if (caps) p.set('caps', caps);
  else if (tap) p.set('tap', tap);
  if (q) p.set('q', q);
  window.history.replaceState(null, '', '#' + p.toString());
}

function refreshDatalists() {
  $('capsHistory').replaceChildren(...store.get('caps').map((c) => new Option(c)));
  $('queryHistory').replaceChildren(...store.get('queries').map((q) => new Option(q)));
}

// ---------- init ----------
(async function init() {
  // read the hash before awaiting anything: connect() rewrites it if the user picks a node meanwhile
  const p = new URLSearchParams(location.hash.slice(1));
  refreshDatalists();
  $('query').value = store.get('queries')[0] || "SELECT * WHERE AtomSymbol='Fe'";
  await loadNodeList();
  if (p.get('q')) $('query').value = p.get('q');
  if (p.get('caps') || p.get('tap')) {
    $('capsURL').value = p.get('caps') || '';
    $('tapURL').value = p.get('tap') || '';
    const i = S.nodes.findIndex((n) => n.capabilitiesURL === p.get('caps') || (!p.get('caps') && n.tapURL === p.get('tap')));
    if (i >= 0) $('nodeSelect').value = String(i);
    connect();
  }
  if (location.protocol === 'https:') log('Page is served over https: plain-http nodes cannot be queried from here (mixed content), except on localhost. For those, run it locally: see github.com/VAMDC/WebValidator.', 'w');
  if (location.protocol === 'file:') log('Opened from file://: module scripts and WebAssembly need a web server, e.g. "uv run serve.py" in the project folder.', 'e');
})();
