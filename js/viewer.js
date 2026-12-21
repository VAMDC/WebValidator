// Virtualised, read-only XML text view. Only visible lines are in the DOM; very
// tall documents are mapped onto a capped scroll height so browsers' element
// height limits don't truncate them.

const LH = 18; // must match .viewer .ln line-height in CSS
const MAX_SCROLL_PX = 8_000_000;
const MAX_COLS = 4000;

const esc = (s) => s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
const TOK = /(<!--[\s\S]*?(?:-->|$))|(<\/?[^\s>\/]+)|(\s[^\s=<>"']+)(=)("[^"]*"?|'[^']*'?)|(\/?>)/g;

function colour(s) {
  let out = '', last = 0, m;
  TOK.lastIndex = 0;
  while ((m = TOK.exec(s))) {
    out += esc(s.slice(last, m.index));
    if (m[1]) out += `<span class="c">${esc(m[1])}</span>`;
    else if (m[2]) out += `<span class="t">${esc(m[2])}</span>`;
    else if (m[3]) out += `<span class="a">${esc(m[3])}</span>=<span class="v">${esc(m[5])}</span>`;
    else out += `<span class="t">${esc(m[6])}</span>`;
    last = TOK.lastIndex;
  }
  return out + esc(s.slice(last));
}

export class TextViewer {
  constructor(el, { onDblClick, onClick } = {}) {
    this.el = el;
    this.el.classList.add('viewer');
    this.spacer = document.createElement('div');
    this.spacer.className = 'spacer';
    this.content = document.createElement('div');
    this.content.className = 'lines';
    el.append(this.spacer, this.content);
    this.text = '';
    this.starts = new Uint32Array([0]);
    this.errorLines = new Set();
    this.highlight = null;
    this.hit = null;
    this.cursorLine = 0;
    this.pending = false;
    el.addEventListener('scroll', () => this.schedule());
    new ResizeObserver(() => this.schedule()).observe(el);
    this.content.addEventListener('dblclick', (e) => {
      const ln = e.target.closest('.ln');
      if (ln) onDblClick?.(+ln.dataset.line);
    });
    this.content.addEventListener('click', (e) => {
      const ln = e.target.closest('.ln');
      if (ln) {
        this.cursorLine = +ln.dataset.line;
        onClick?.(this.cursorLine);
        this.schedule();
      }
    });
  }

  get lineCount() {
    return this.text ? this.starts.length : 0;
  }

  setDocument(text, starts) {
    this.text = text;
    this.starts = starts;
    this.errorLines = new Set();
    this.highlight = this.hit = null;
    this.cursorLine = 0;
    const total = this.lineCount * LH;
    this.spacer.style.height = Math.min(total, MAX_SCROLL_PX) + 'px';
    this.el.scrollTop = 0;
    this.el.scrollLeft = 0;
    this.content.style.setProperty('--gutter', String(this.lineCount).length + 1 + 'ch');
    this.schedule();
  }

  setErrorLines(set) {
    this.errorLines = set;
    this.schedule();
  }
  setHighlight(range) {
    this.highlight = range;
    this.schedule();
  }
  setHit(range) {
    this.hit = range;
    this.schedule();
  }

  lineEnd(i) {
    return i + 1 < this.starts.length ? this.starts[i + 1] - 1 : this.text.length;
  }

  // map between scrollTop and real (unscaled) pixel offset
  geometry() {
    const total = this.lineCount * LH;
    const view = this.el.clientHeight;
    const virt = Math.min(total, MAX_SCROLL_PX);
    const maxVirt = Math.max(0, virt - view);
    const maxReal = Math.max(0, total - view);
    return { toReal: (st) => (maxVirt > 0 ? (st / maxVirt) * maxReal : 0), toVirt: (r) => (maxReal > 0 ? (r / maxReal) * maxVirt : 0), view };
  }

  topLine() {
    return Math.floor(this.geometry().toReal(this.el.scrollTop) / LH);
  }

  scrollToLine(line, center = true) {
    const g = this.geometry();
    const real = Math.max(0, line * LH - (center ? g.view / 2 - LH / 2 : 0));
    this.el.scrollTop = g.toVirt(real);
    this.cursorLine = line;
    this.schedule();
  }

  // scroll so that `offset` is visible horizontally as well
  revealOffset(offset) {
    const line = lineAt(this.starts, offset);
    this.scrollToLine(line);
    let col = offset - this.starts[line];
    if (this.lineEnd(line) - this.starts[line] > MAX_COLS && col > 200) col = 200 + 30; // windowed long line, see renderLine
    requestAnimationFrame(() => {
      const chW = this.measureCh();
      const gutter = this.content.querySelector('.no')?.getBoundingClientRect().width || 0;
      const x = col * chW;
      const visible = this.el.clientWidth - gutter;
      if (x < this.el.scrollLeft || x > this.el.scrollLeft + visible - 80) this.el.scrollLeft = Math.max(0, x - 80);
    });
  }

  measureCh() {
    if (!this._ch) {
      const s = document.createElement('span');
      s.textContent = 'x'.repeat(100);
      s.style.visibility = 'hidden';
      this.content.append(s);
      this._ch = s.getBoundingClientRect().width / 100;
      s.remove();
    }
    return this._ch;
  }

  schedule() {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => {
      this.pending = false;
      this.render();
    });
  }

  render() {
    const n = this.lineCount;
    if (!n) {
      this.content.innerHTML = '';
      return;
    }
    const g = this.geometry();
    const st = this.el.scrollTop;
    const real = g.toReal(st);
    const first = Math.min(n - 1, Math.floor(real / LH));
    const count = Math.ceil(g.view / LH) + 2;
    const html = [];
    for (let i = first; i < Math.min(n, first + count); i++) html.push(this.renderLine(i));
    this.content.style.top = st - (real - first * LH) + 'px';
    this.content.innerHTML = html.join('');
  }

  renderLine(i) {
    const s = this.starts[i], e = this.lineEnd(i);
    const cls = ['ln'];
    if (this.errorLines.has(i)) cls.push('err');
    if (i === this.cursorLine) cls.push('cur');
    const marks = [];
    for (const [r, c] of [[this.highlight, 'hl'], [this.hit, 'hit']])
      if (r && r.start <= e && r.end > s) {
        marks.push({ a: Math.max(r.start, s) - s, b: Math.min(r.end, e) - s, c });
        if (c === 'hl') cls.push('inhl');
      }
    let raw = this.text.slice(s, Math.min(e, s + MAX_COLS * 4));
    let prefix = '', suffix = '', shift = 0;
    if (e - s > MAX_COLS) {
      // long line: show a window around the first mark, or the start
      const focus = marks.length ? Math.max(0, marks[marks.length - 1].a - 200) : 0;
      raw = this.text.slice(s + focus, Math.min(e, s + focus + MAX_COLS));
      shift = focus;
      if (focus > 0) prefix = `<span class="skip">… ${focus.toLocaleString()} chars …</span>`;
      if (e - s - focus > MAX_COLS) suffix = `<span class="skip">… ${(e - s - focus - MAX_COLS).toLocaleString()} more chars</span>`;
    }
    let body;
    if (!marks.length) body = colour(raw);
    else {
      const cuts = new Set([0, raw.length]);
      for (const m of marks) {
        cuts.add(Math.min(raw.length, Math.max(0, m.a - shift)));
        cuts.add(Math.min(raw.length, Math.max(0, m.b - shift)));
      }
      const pts = [...cuts].sort((x, y) => x - y);
      body = '';
      for (let k = 0; k + 1 < pts.length; k++) {
        const a = pts[k], b = pts[k + 1];
        const seg = colour(raw.slice(a, b));
        const inside = marks.filter((m) => m.a - shift <= a && m.b - shift >= b).map((m) => m.c);
        body += inside.length ? `<mark class="${inside.join(' ')}">${seg}</mark>` : seg;
      }
    }
    return `<div class="${cls.join(' ')}" data-line="${i}"><span class="no">${i + 1}</span><span class="tx">${prefix}${body}${suffix}</span></div>`;
  }
}

function lineAt(starts, offset) {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
