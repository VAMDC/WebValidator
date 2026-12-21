// Schema sets: crawl an XSD and its include/import/redefine closure, give every
// file a flat name for the xmllint-wasm virtual FS, and derive which element and
// attribute names carry ID / IDREF(S) values (libxml2 does not check dangling IDREFs).

const XS = 'http://www.w3.org/2001/XMLSchema';
export const LOCAL_ORIGIN = 'https://local.invalid/';

const localFiles = new Map(); // url -> text, for schema folders picked from disk
const cache = new Map(); // mainUrl -> Promise<SchemaSet>

export function addLocalFiles(entries) {
  for (const { url, text } of entries) localFiles.set(url, text);
  cache.clear();
}

export function clearSchemaCache() {
  cache.clear();
}

async function getText(url) {
  if (url.startsWith(LOCAL_ORIGIN)) {
    if (!localFiles.has(url)) throw new Error(`Schema file ${url.slice(LOCAL_ORIGIN.length)} was not among the picked files`);
    return localFiles.get(url);
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status} fetching schema ${url}`);
  return r.text();
}

export function loadSchemaSet(mainUrl) {
  const abs = new URL(mainUrl, document.baseURI).href;
  if (!cache.has(abs)) {
    const p = crawl(abs);
    p.catch(() => cache.delete(abs));
    cache.set(abs, p);
  }
  return cache.get(abs);
}

async function crawl(mainUrl) {
  const names = new Map(); // url -> flat file name
  const docs = new Map(); // url -> Document
  const queue = [mainUrl];
  names.set(mainUrl, 'f0.xsd');
  while (queue.length) {
    const url = queue.shift();
    const text = await getText(url);
    const doc = new DOMParser().parseFromString(text, 'application/xml');
    const perr = doc.getElementsByTagName('parsererror')[0];
    if (perr) throw new Error(`Schema ${url} is not well-formed: ${perr.textContent.slice(0, 200)}`);
    docs.set(url, doc);
    for (const el of refElements(doc)) {
      const loc = el.getAttribute('schemaLocation');
      if (!loc) continue;
      const target = new URL(loc, url).href;
      if (!names.has(target)) {
        names.set(target, `f${names.size}.xsd`);
        queue.push(target);
      }
      el.setAttribute('schemaLocation', names.get(target));
    }
  }
  const ser = new XMLSerializer();
  const files = [...docs].map(([url, doc]) => ({ fileName: names.get(url), contents: ser.serializeToString(doc), url }));
  const root = docs.get(mainUrl).documentElement;
  return {
    mainUrl,
    targetNamespace: root.getAttribute('targetNamespace') || '',
    main: files[0],
    preload: files.slice(1),
    idInfo: deriveIdInfo([...docs.values()]),
  };
}

function refElements(doc) {
  const out = [];
  for (const tag of ['include', 'import', 'redefine', 'override'])
    out.push(...doc.getElementsByTagNameNS(XS, tag));
  return out;
}

function deriveIdInfo(docs) {
  // type local name -> base type QName, resolved lazily through the chain
  const typeBase = new Map();
  const qn = (el, attr) => {
    const v = el.getAttribute(attr);
    if (!v) return null;
    const [p, l] = v.includes(':') ? v.split(':') : [null, v];
    return { ns: el.lookupNamespaceURI(p), local: l };
  };
  const xsChild = (el, names) => [...el.children].find((c) => c.namespaceURI === XS && names.includes(c.localName));
  // Only simple types and simple-content complex types can carry ID/IDREF values;
  // deeper descendants belong to nested declarations and must not be looked at.
  const inlineBase = (typeEl) => {
    let d = typeEl;
    if (typeEl.localName === 'complexType') {
      d = xsChild(typeEl, ['simpleContent']);
      if (!d) return null;
    }
    d = xsChild(d, ['restriction', 'extension', 'list', 'union']);
    if (!d || d.localName === 'union') return null;
    if (d.localName === 'list') {
      const it = qn(d, 'itemType');
      return it ? { ...it, list: true } : null;
    }
    const b = qn(d, 'base');
    if (b) return { ...b, list: false };
    const nested = xsChild(d, ['simpleType']);
    return nested ? inlineBase(nested) : null;
  };
  for (const doc of docs)
    for (const tag of ['simpleType', 'complexType'])
      for (const t of doc.getElementsByTagNameNS(XS, tag)) {
        const name = t.getAttribute('name');
        if (!name) continue;
        const b = inlineBase(t);
        if (b) typeBase.set(name, b);
      }

  const classify = (q, depth = 0) => {
    if (!q || depth > 30) return null;
    if (q.ns === XS) {
      if (q.local === 'ID') return 'ID';
      if (q.local === 'IDREF') return q.list ? 'IDREFS' : 'IDREF';
      if (q.local === 'IDREFS') return 'IDREFS';
      return null;
    }
    const b = typeBase.get(q.local);
    if (!b) return null;
    const c = classify(b, depth + 1);
    return c === 'IDREF' && (q.list || b.list) ? 'IDREFS' : c;
  };

  const info = { idAttrs: new Set(), refAttrs: new Set(), refsAttrs: new Set(), refElems: new Set(), refsElems: new Set() };
  for (const doc of docs)
    for (const tag of ['attribute', 'element'])
      for (const d of doc.getElementsByTagNameNS(XS, tag)) {
        const name = d.getAttribute('name');
        if (!name) continue;
        let kind = classify(qn(d, 'type'));
        if (!kind && !d.getAttribute('type')) {
          const inline = [...d.children].find((c) => c.namespaceURI === XS && /^(simple|complex)Type$/.test(c.localName));
          if (inline) kind = classify(inlineBase(inline));
        }
        if (!kind) continue;
        if (tag === 'attribute') {
          if (kind === 'ID') info.idAttrs.add(name);
          else if (kind === 'IDREF') info.refAttrs.add(name);
          else info.refsAttrs.add(name);
        } else if (kind === 'IDREF') info.refElems.add(name);
        else if (kind === 'IDREFS') info.refsElems.add(name);
      }
  return info;
}
