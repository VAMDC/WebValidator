// VAMDC-TAP node access: capabilities, availability, HEAD preview and sync queries.

const AVAIL_ID = 'ivo://ivoa.net/std/VOSI#availability';
const CAPS_ID = 'ivo://ivoa.net/std/VOSI#capabilities';
const TAP_ID = 'ivo://vamdc/std/VAMDC-TAP';

export const HEADER_METRICS = [
  'VAMDC-COUNT-SPECIES', 'VAMDC-COUNT-ATOMS', 'VAMDC-COUNT-MOLECULES', 'VAMDC-COUNT-SOURCES',
  'VAMDC-COUNT-STATES', 'VAMDC-COUNT-COLLISIONS', 'VAMDC-COUNT-RADIATIVE', 'VAMDC-COUNT-NONRADIATIVE',
  'VAMDC-APPROX-SIZE', 'VAMDC-TRUNCATED', 'VAMDC-REQUEST-TOKEN', 'Last-Modified',
];

export class NetError extends Error {
  constructor(message, kind = 'net', detail = null) {
    super(message);
    this.kind = kind;
    this.detail = detail;
  }
}

// Browsers exempt loopback hosts from mixed-content blocking, so a node under
// development stays reachable from the https-hosted page.
function mixedContent(url) {
  if (location.protocol !== 'https:' || !url.startsWith('http:')) return false;
  const host = new URL(url).hostname;
  return !(host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127\./.test(host));
}

// fetch with a timeout for getting response headers; `signal` aborts everything
async function fetchWithTimeout(url, { signal, connectTimeout, ...init } = {}) {
  if (mixedContent(url))
    throw new NetError(`${url} is plain http and this page is served over https; the browser blocks such requests (mixed content). Run the validator locally over http instead (uv run serve.py).`, 'mixed');
  const ctl = new AbortController();
  const timer = connectTimeout ? setTimeout(() => ctl.abort(new NetError(`No response from ${url} within ${connectTimeout} ms`, 'timeout')), connectTimeout) : null;
  const onAbort = () => ctl.abort(signal.reason);
  signal?.addEventListener('abort', onAbort);
  try {
    return await fetch(url, { ...init, signal: ctl.signal });
  } catch (e) {
    if (ctl.signal.aborted) throw ctl.signal.reason instanceof Error ? ctl.signal.reason : new NetError('Aborted', 'abort');
    // fetch gives no detail on purpose; CORS refusals and unreachable hosts look identical
    const hint = /\/sync\?/.test(url)
      ? ' For a sync query this also happens when the node answers with an error (e.g. HTTP 400 for a malformed query) that lacks the Access-Control-Allow-Origin header; the browser then hides the error. Try the URL in a new tab to see it.'
      : '';
    throw new NetError(`Request to ${url} failed: the host is unreachable or does not allow cross-origin requests (CORS).${hint}`, 'cors');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

const local = (el) => el.localName;
const kids = (el, name) => [...el.children].filter((c) => local(c) === name);

export function parseCapabilities(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror')[0]) throw new NetError('Capabilities document is not well-formed XML', 'format');
  const out = { restrictables: [], returnables: [], sampleQueries: [], processors: [] };
  const caps = [...doc.getElementsByTagNameNS('*', 'capability')];
  if (!caps.length) throw new NetError('No <capability> elements in capabilities document', 'format');
  for (const cap of caps) {
    const sid = cap.getAttribute('standardID');
    const url = [...cap.getElementsByTagNameNS('*', 'accessURL')].map((e) => e.textContent.trim()).find(Boolean);
    if (sid === AVAIL_ID) out.availabilityURL = url;
    else if (sid === CAPS_ID) out.capabilitiesURL = url;
    else if (sid === TAP_ID || /VamdcTap$/.test(cap.getAttributeNS('http://www.w3.org/2001/XMLSchema-instance', 'type') || '')) {
      out.tapURL = url;
      for (const [tag, key] of [['restrictable', 'restrictables'], ['returnable', 'returnables'], ['sampleQuery', 'sampleQueries'], ['application', 'processors']])
        out[key] = kids(cap, tag).map((e) => e.textContent.trim()).filter(Boolean);
      for (const tag of ['versionOfStandards', 'versionOfSoftware']) {
        const e = kids(cap, tag)[0];
        if (e) out[tag] = e.textContent.trim();
      }
    }
  }
  if (!out.tapURL) throw new NetError('Capabilities document has no VAMDC-TAP capability', 'format');
  return out;
}

export async function fetchCapabilities(url, opts) {
  const r = await fetchWithTimeout(url, opts);
  if (!r.ok) throw new NetError(`HTTP ${r.status} from capabilities endpoint ${url}`, 'http');
  return parseCapabilities(await r.text());
}

export async function fetchAvailability(url, opts) {
  const r = await fetchWithTimeout(url, opts);
  if (!r.ok) throw new NetError(`HTTP ${r.status} from availability endpoint ${url}`, 'http');
  const doc = new DOMParser().parseFromString(await r.text(), 'application/xml');
  const av = doc.getElementsByTagNameNS('*', 'available')[0];
  if (!av) throw new NetError('Availability document has no <available> element', 'format');
  return {
    available: av.textContent.trim() === 'true',
    notes: [...doc.getElementsByTagNameNS('*', 'note')].map((e) => e.textContent.trim()),
    upSince: doc.getElementsByTagNameNS('*', 'upSince')[0]?.textContent.trim(),
  };
}

export function normalizeQuery(q) {
  return q.trim().replaceAll(';', '');
}

export function queryURL(tapURL, suffix, query) {
  const base = tapURL.endsWith('/') ? tapURL : tapURL + '/';
  return base + suffix + encodeURIComponent(normalizeQuery(query));
}

async function errorFromResponse(r, url) {
  if (r.status === 204) return new NetError(`Node contains no data for query (HTTP 204)`, 'nodata');
  let detail = null;
  try {
    const text = await r.text();
    detail = text.slice(0, 20000);
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    const infos = [...doc.getElementsByTagNameNS('*', 'INFO')].filter((i) => /error/i.test(i.getAttribute('value') || i.getAttribute('name') || ''));
    const msg = (infos[0] || doc.getElementsByTagNameNS('*', 'DESCRIPTION')[0])?.textContent.trim();
    if (msg) return new NetError(`HTTP ${r.status}: ${msg}`, 'http', detail);
  } catch {}
  return new NetError(`HTTP ${r.status} ${r.statusText} for ${url}`, 'http', detail);
}

export async function previewQuery(url, opts) {
  const r = await fetchWithTimeout(url, { ...opts, method: 'HEAD' });
  if (r.status === 204) return { status: 204, metrics: {}, exposed: [] };
  if (!r.ok) throw new NetError(`HTTP ${r.status} ${r.statusText} for HEAD ${url}`, 'http');
  const metrics = {};
  for (const h of HEADER_METRICS) {
    const v = r.headers.get(h);
    if (v !== null) metrics[h] = v;
  }
  return { status: r.status, metrics, exposed: [...r.headers.keys()] };
}

// GET a sync query (or any XML URL), streaming with progress and an idle timeout.
export async function fetchDocument(url, { signal, connectTimeout, dataTimeout, onProgress } = {}) {
  const t0 = performance.now();
  const r = await fetchWithTimeout(url, { signal, connectTimeout });
  if (r.status !== 200) throw await errorFromResponse(r, url);
  const headers = {};
  for (const [k, v] of r.headers) headers[k] = v;
  const cd = r.headers.get('Content-Disposition');
  const filename = cd && cd.includes('filename=') ? cd.slice(cd.indexOf('=') + 1).trim().replace(/^"|"$/g, '') : null;

  const reader = r.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const parts = [];
  let bytes = 0;
  let idle;
  const idlePromise = () =>
    new Promise((_, rej) => {
      clearTimeout(idle);
      if (dataTimeout) idle = setTimeout(() => rej(new NetError(`No data received for ${dataTimeout} ms`, 'timeout')), dataTimeout);
    });
  const aborted = new Promise((_, rej) => signal?.addEventListener('abort', () => rej(new NetError('Stopped by user', 'abort'))));
  aborted.catch(() => {});
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), idlePromise(), aborted]);
      if (done) break;
      bytes += value.byteLength;
      parts.push(decoder.decode(value, { stream: true }));
      onProgress?.(bytes);
    }
  } catch (e) {
    reader.cancel().catch(() => {});
    throw e;
  } finally {
    clearTimeout(idle);
  }
  parts.push(decoder.decode());
  return { text: parts.join(''), bytes, headers, filename, ms: performance.now() - t0 };
}
