// Single pass over the XML text: line index, block positions for the locator,
// and ID / IDREF bookkeeping. Well-formedness is xmllint's job; this scanner is
// tolerant and simply skips what it can't parse.

export const BLOCKS = [
  // [element name, report blockType or null]
  ['Atom', 'atom'],
  ['AtomicState', 'atomState'],
  ['Molecule', 'molecule'],
  ['MolecularState', 'moleculeState'],
  ['Particle', 'particle'],
  ['Solid', 'solid'],
  ['CollisionalTransition', 'collision'],
  ['RadiativeTransition', 'radiative'],
  ['NonRadiativeTransition', 'nonradiative'],
  ['AbsorptionCrossSection', null],
  ['Source', 'source'],
  ['Method', 'method'],
  ['Function', 'function'],
  ['Environment', null],
];
const BLOCK_NAMES = new Set(BLOCKS.map((b) => b[0]));

const TOKEN = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[^>[]*(?:\[[\s\S]*?\])?\s*>|<(\/?)([^\s\/>!?]+)((?:\s+[^\s=\/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
const ATTR = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

export function buildLineIndex(text) {
  let starts = new Uint32Array(1 << 16);
  let n = 0;
  starts[n++] = 0;
  let i = -1;
  while ((i = text.indexOf('\n', i + 1)) !== -1) {
    if (n === starts.length) {
      const bigger = new Uint32Array(starts.length * 2);
      bigger.set(starts);
      starts = bigger;
    }
    starts[n++] = i + 1;
  }
  // A trailing newline does not start a new (empty) line.
  if (n > 1 && starts[n - 1] === text.length) n--;
  return starts.subarray(0, n);
}

// 0-based line containing offset
export function lineOf(lineStarts, offset) {
  let lo = 0, hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

const decode = (s) =>
  s.indexOf('&') < 0
    ? s
    : s.replace(/&(lt|gt|amp|quot|apos|#x[0-9a-fA-F]+|#\d+);/g, (m, e) =>
        e === 'lt' ? '<' : e === 'gt' ? '>' : e === 'amp' ? '&' : e === 'quot' ? '"' : e === 'apos' ? "'"
        : String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)));

const localName = (q) => {
  const i = q.indexOf(':');
  return i < 0 ? q : q.slice(i + 1);
};

export function scanDocument(text, idInfo) {
  const blocks = {};
  for (const [name] of BLOCKS) blocks[name] = { start: [], end: [] };
  const ids = new Set();
  const dupIds = new Set();
  const refs = []; // {value, offset, name}
  const stack = []; // {name, block: bool, refKind, contentStart, blockIdx}
  let rootName = null, rootNs = null;
  const hasIdInfo = !!idInfo;
  TOKEN.lastIndex = 0;
  let m;
  while ((m = TOKEN.exec(text))) {
    const qname = m[2];
    if (!qname) continue; // comment, PI, CDATA, doctype
    const name = localName(qname);
    if (m[1]) {
      // end tag: pop to the matching name to survive malformed input
      let k = stack.length - 1;
      while (k >= 0 && stack[k].name !== name) k--;
      if (k < 0) continue;
      const top = stack[k];
      stack.length = k;
      if (top.blockIdx >= 0) blocks[name].end[top.blockIdx] = m.index + m[0].length;
      if (top.refKind) {
        const raw = decode(text.slice(top.contentStart, m.index)).trim();
        const values = top.refKind === 'IDREFS' ? raw.split(/\s+/).filter(Boolean) : raw ? [raw] : [];
        for (const v of values) refs.push({ value: v, offset: top.offset, name });
      }
      continue;
    }
    const attrs = m[3];
    if (rootName === null) {
      rootName = name;
      const pfx = qname.includes(':') ? qname.slice(0, qname.indexOf(':')) : '';
      const re = new RegExp(`xmlns${pfx ? ':' + pfx : ''}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
      const nm = attrs && attrs.match(re);
      rootNs = nm ? nm[1] ?? nm[2] : '';
    }
    if (hasIdInfo && attrs) {
      ATTR.lastIndex = 0;
      let a;
      while ((a = ATTR.exec(attrs))) {
        const an = a[1];
        if (idInfo.idAttrs.has(an)) {
          const v = decode(a[2] ?? a[3]).trim();
          if (ids.has(v)) dupIds.add(v);
          else ids.add(v);
        }
        else if (idInfo.refAttrs.has(an)) refs.push({ value: decode(a[2] ?? a[3]).trim(), offset: m.index, name, attr: an });
        else if (idInfo.refsAttrs.has(an))
          for (const v of decode(a[2] ?? a[3]).trim().split(/\s+/).filter(Boolean)) refs.push({ value: v, offset: m.index, name, attr: an });
      }
    }
    const selfClosing = !!m[4];
    let blockIdx = -1;
    if (BLOCK_NAMES.has(name)) {
      const b = blocks[name];
      blockIdx = b.start.length;
      b.start.push(m.index);
      b.end.push(selfClosing ? m.index + m[0].length : -1);
    }
    if (!selfClosing) {
      const refKind = hasIdInfo ? (idInfo.refElems.has(name) ? 'IDREF' : idInfo.refsElems.has(name) ? 'IDREFS' : null) : null;
      stack.push({ name, blockIdx, refKind, contentStart: m.index + m[0].length, offset: m.index });
    } else if (hasIdInfo && (idInfo.refElems.has(name))) {
      refs.push({ value: '', offset: m.index, name });
    }
  }
  const dangling = hasIdInfo ? refs.filter((r) => !ids.has(r.value)) : [];
  return { blocks, rootName, rootNs, idCount: ids.size, refCount: refs.length, dangling, dupIds };
}

// Span of the element whose start tag is the first `name` start tag at or after
// `fromOffset` (limited to `untilOffset`); returns {start, end} offsets or null.
export function findElementSpan(text, name, fromOffset, untilOffset) {
  const re = new RegExp(`<((?:[^\\s/>:]+:)?)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[\\s/>])`, 'g');
  re.lastIndex = fromOffset;
  const s = re.exec(text);
  if (!s || s.index > untilOffset) return null;
  const qname = s[1] + name;
  TOKEN.lastIndex = s.index;
  let depth = 0, m;
  while ((m = TOKEN.exec(text))) {
    if (!m[2] || m[2] !== qname) continue;
    if (m[1]) depth--;
    else if (!m[4]) depth++;
    else if (depth === 0) return { start: s.index, end: m.index + m[0].length };
    if (depth === 0) return { start: s.index, end: m.index + m[0].length };
  }
  return { start: s.index, end: text.length };
}
