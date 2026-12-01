// 阅读器：把章节放进无脚本沙箱 iframe，用 CSS 多栏分页；展开屏自动双页
import { Epub, resolvePath } from './epub.js';
import { getFile, putBook, saveSettings } from './store.js';
import { Listener, voiceSupported, findQuote } from './voice.js';

const $ = id => document.getElementById(id);

export const THEMES = {
  white: { name: '白', bg: '#ffffff', fg: '#1c1c1e', link: '#0a66c2', force: false },
  sepia: { name: '纸', bg: '#f5eedc', fg: '#3a2f22', link: '#8a4b12', force: true },
  green: { name: '绿', bg: '#cfe8d2', fg: '#1f2d22', link: '#1c6b3a', force: true },
  dark: { name: '夜', bg: '#1d1e21', fg: '#b4b7bd', link: '#7fb2ea', force: true },
  black: { name: '黑', bg: '#000000', fg: '#8e8e93', link: '#6c9bd1', force: true },
};
const HL = { yellow: '#ffd60a66', green: '#34c75955', blue: '#40a9f055', pink: '#ff5c8a55' };
const HL_SOLID = { yellow: '#ffd60a', green: '#34c759', blue: '#40a9f0', pink: '#ff5c8a' };
const FONTS = {
  book: '',
  serif: '"Noto Serif CJK SC","Source Han Serif SC","Songti SC","SimSun",serif',
  sans: '"Noto Sans CJK SC","Source Han Sans SC","PingFang SC","Microsoft YaHei",sans-serif',
};

export class Reader {
  constructor(settings, toast) {
    this.s = settings;
    this.toast = toast;
    this.frame = $('frame');
    this.page = 0;
    this.pages = 1;
    this.index = 0;
    this.token = 0;
    this.back = [];
    this.#bindChrome();
  }

  get doc() { return this.frame.contentDocument; }

  async open(record) {
    this.record = record;
    this.back = [];
    $('back-pos').hidden = true;
    $('loading').hidden = false;
    this.frame.style.opacity = 0;
    this.setChrome(false);
    await this.#frameReady();
    const blob = await getFile(record.id);
    if (!blob) throw new Error('找不到书籍文件');
    this.epub = await Epub.open(blob);
    $('r-title').textContent = record.title;
    this.#renderToc();
    this.#renderNotes();
    this.#tab('toc');
    this.#syncSettingsUI();
    const p = record.progress || { spine: 0, frac: 0 };
    await this.load(Math.min(p.spine, this.epub.spine.length - 1), { frac: p.frac });
    this.#wake();
  }

  close() {
    this.#voiceAbort();
    this.#flush();
    this.token++;
    this.epub?.destroy();
    this.epub = null;
    this.wakeLock?.release().catch(() => {});
    this.wakeLock = null;
    if (this.doc?.body) this.doc.body.replaceChildren();
  }

  async #frameReady() {
    const ok = () => this.doc && this.doc.readyState === 'complete' && this.doc.body && this.doc.getElementById('__reader');
    if (!ok()) await new Promise(res => {
      const t = setInterval(() => { if (ok()) { clearInterval(t); res(); } }, 20);
    });
    if (this.bound === this.doc) return;
    this.bound = this.doc;
    this.#bindContent(this.doc);
    new ResizeObserver(() => {
      clearTimeout(this.rzTimer);
      this.rzTimer = setTimeout(() => this.relayout(false), 80);
    }).observe(this.frame);
  }

  // ---------- 章节加载 ----------
  async load(index, where = {}) {
    const token = ++this.token;
    $('loading').hidden = false;
    let ch;
    try { ch = await this.epub.chapter(index); }
    catch (e) { this.toast('章节打开失败：' + e.message); $('loading').hidden = true; return; }
    if (token !== this.token) return;
    const d = this.doc;
    this.frame.style.opacity = 0;
    d.head.querySelectorAll('style[data-book]').forEach(e => e.remove());
    const mine = d.getElementById('__reader');
    for (const css of ch.styles) {
      const st = d.createElement('style');
      st.dataset.book = '1';
      st.textContent = css;
      d.head.insertBefore(st, mine);
    }
    for (const [el, attrs] of [[d.documentElement, ch.htmlAttrs], [d.body, ch.bodyAttrs]]) {
      for (const a of [...el.attributes]) el.removeAttribute(a.name);
      for (const [k, v] of attrs) { try { el.setAttribute(k, v); } catch {} }
    }
    d.body.replaceChildren(...[...ch.body.childNodes].map(n => d.importNode(n, true)));
    this.index = index;
    this.page = 0;
    this.#hidePop();
    this.#indexText();
    this.#paint();
    this.#applyCss();
    this.#move(false);

    await Promise.race([
      Promise.all([...d.images].map(img => img.complete ? 0 : img.decode().catch(() => {}))),
      new Promise(r => setTimeout(r, 2500)),
    ]);
    await Promise.race([d.fonts?.ready, new Promise(r => setTimeout(r, 800))]);
    if (token !== this.token) return;

    this.pages = this.#measure();
    if (where.end) this.page = this.pages - 1;
    else if (where.frag) this.page = this.#pageOf(d.getElementById(where.frag) || d.getElementsByName(where.frag)[0]);
    else if (where.offset != null) this.page = this.#pageOf(this.#rangeAt(where.offset, where.offset + 1).getClientRects()[0]);
    else if (where.frac) this.page = Math.min(this.pages - 1, Math.round(where.frac * this.pages));
    this.#move(false);
    this.frame.style.opacity = 1;
    $('loading').hidden = true;
    this.#status();
  }

  // ---------- 排版 ----------
  #dims() {
    const W = this.frame.clientWidth, H = this.frame.clientHeight;
    const cols = this.s.spread === 'double' ? 2 : this.s.spread === 'single' ? 1 : (W >= 700 ? 2 : 1);
    const m = Math.min(this.s.margin, Math.floor(W / cols / 6));
    return { W, H, cols, m, v: 18 };
  }

  #applyCss() {
    const { W, H, cols, m, v } = this.dim = this.#dims();
    const t = THEMES[this.s.theme] || THEMES.sepia;
    const font = FONTS[this.s.font];
    $('reader').dataset.spread = cols;
    this.doc.getElementById('__reader').textContent = `
html{margin:0!important;padding:0!important;width:100%!important;height:100%!important;overflow:hidden!important;
  background:transparent!important;font-size:${this.s.fontSize}px!important;-webkit-text-size-adjust:100%!important;
  -webkit-tap-highlight-color:transparent;touch-action:pan-y pinch-zoom}
body{margin:0!important;box-sizing:border-box!important;width:${W}px!important;height:${H}px!important;
  min-width:0!important;max-width:none!important;min-height:0!important;max-height:none!important;
  padding:${v}px ${m}px!important;column-count:${cols}!important;column-width:auto!important;column-gap:${m * 2}px!important;
  column-fill:auto!important;column-rule:none!important;overflow:visible!important;position:static!important;float:none!important;
  background:transparent!important;color:${t.fg};line-height:${this.s.lineHeight};
  overflow-wrap:break-word;line-break:strict;text-rendering:optimizeLegibility;will-change:transform;
  writing-mode:horizontal-tb!important}
p,div,li,blockquote,dd,td,span,a,section,article{line-height:${this.s.lineHeight}!important}
img,svg,video,canvas{max-width:100%!important;max-height:${H - 2 * v}px!important;object-fit:contain;break-inside:avoid;box-sizing:border-box}
img{height:auto}
pre{white-space:pre-wrap!important}
table{max-width:100%!important}
h1,h2,h3,h4,h5,h6{break-after:avoid;break-inside:avoid}
a{color:${t.link};text-decoration:none}
::selection{background:${t.link}55}
${Object.entries(HL).map(([k, c]) => `::highlight(hl-${k}){background-color:${c}}`).join('\n')}
::highlight(hl-note){text-decoration:underline;text-decoration-color:${t.link};text-decoration-thickness:2px;text-underline-offset:4px}
${t.force ? `body,body *{color:${t.fg}!important;background-color:transparent!important;border-color:${t.fg}55!important}
a,a *{color:${t.link}!important}` : ''}
${font ? `body,body *:not(pre):not(code):not(kbd):not(samp){font-family:${font}!important}` : ''}`;
  }

  #measure() {
    return Math.max(1, Math.ceil((this.doc.body.scrollWidth - 1) / this.dim.W));
  }

  #move(animate) {
    const b = this.doc.body;
    b.style.setProperty('transition', animate && this.s.anim ? 'transform .22s cubic-bezier(.3,.7,.3,1)' : 'none', 'important');
    b.style.setProperty('transform', `translate3d(${-this.page * this.dim.W}px,0,0)`, 'important');
  }

  #pageOf(target) {
    if (!target) return 0;
    const r = target.getBoundingClientRect?.() || target;
    const x = r.left - this.doc.body.getBoundingClientRect().left; // 翻页动画进行中也准确
    return Math.max(0, Math.min(this.pages - 1, Math.floor((x + 1) / this.dim.W)));
  }

  // 记住当前页第一段文字，折叠/展开或改字号后回到同一处
  #anchor() {
    const { m, v, W, H, cols } = this.dim;
    const colW = W / cols;
    for (const [x, y] of [[m + 4, v + 6], [m + 4, v + 40], [m + colW / 3, v + 80], [m + 4, H / 2]]) {
      const r = this.doc.caretRangeFromPoint?.(x, y);
      if (r && r.startContainer.nodeType === 3 && this.doc.body.contains(r.startContainer)) {
        const len = r.startContainer.length;
        if (r.startOffset < len) r.setEnd(r.startContainer, r.startOffset + 1);
        else if (len) r.setStart(r.startContainer, len - 1);
        return r;
      }
    }
    return null;
  }

  relayout(force = true) {
    if (!this.epub || !this.doc?.body || !this.dim) return;
    const d = this.#dims();
    if (!d.W || !d.H) return;
    if (!force && d.W === this.dim.W && d.H === this.dim.H && d.cols === this.dim.cols) return;
    this.#move(false); // 先结束翻页动画，再取定位点
    const anchor = this.#anchor();
    const frac = this.page / this.pages;
    this.#hidePop();
    this.#applyCss();
    this.page = 0;
    this.#move(false);
    this.pages = this.#measure();
    const rect = anchor && [...anchor.getClientRects()][0];
    this.page = rect ? this.#pageOf(rect) : Math.min(this.pages - 1, Math.round(frac * this.pages));
    this.#move(false);
    this.#status();
  }

  // ---------- 翻页与跳转 ----------
  next() {
    this.#hidePop();
    this.pages = this.#measure();
    if (this.page < this.pages - 1) { this.page++; this.#move(true); this.#status(); }
    else if (this.index < this.epub.spine.length - 1) this.load(this.index + 1);
    else this.toast('已经是最后一页');
  }

  prev() {
    this.#hidePop();
    if (this.page > 0) { this.page--; this.#move(true); this.#status(); }
    else if (this.index > 0) this.load(this.index - 1, { end: true });
    else this.toast('已经是第一页');
  }

  async goto(path, frag, remember) {
    const i = this.epub.spineIndex.get(path);
    if (i === undefined) return;
    if (remember) {
      this.back.push({ spine: this.index, frac: this.page / this.pages });
      $('back-pos').hidden = false;
    }
    if (i === this.index && frag) {
      const el = this.doc.getElementById(frag) || this.doc.getElementsByName(frag)[0];
      this.page = this.#pageOf(el);
      this.#move(false);
      this.#status();
    } else await this.load(i, { frag });
  }

  seek(percent) {
    const sp = this.epub.spine;
    const pos = percent * this.epub.totalSize;
    let i = sp.findIndex(s => pos < s.start + s.size);
    if (i < 0) i = sp.length - 1;
    return this.load(i, { frac: Math.min(0.999, (pos - sp[i].start) / sp[i].size) });
  }

  percent() {
    const s = this.epub.spine[this.index];
    return (s.start + s.size * (this.page + 1) / this.pages) / this.epub.totalSize;
  }

  // ---------- 划线与笔记 ----------
  // 位置用“章节内第几个字”记录，换字号、折叠展开都不会错位
  get notes() { return this.record.notes ||= []; }

  #indexText() {
    const d = this.doc, nodes = [], starts = [];
    const w = d.createTreeWalker(d.body, NodeFilter.SHOW_TEXT);
    let n, len = 0;
    while ((n = w.nextNode())) { nodes.push(n); starts.push(len); len += n.length; }
    this.tx = { nodes, starts, len };
  }

  #offsetOf(node, offset) {
    const r = this.doc.createRange();
    r.setStart(this.doc.body, 0);
    r.setEnd(node, offset);
    return r.toString().length;
  }

  #rangeAt(start, end) {
    const { nodes, starts, len } = this.tx;
    const r = this.doc.createRange();
    if (!nodes.length) return r;
    const locate = (pos, isEnd) => {
      pos = Math.max(0, Math.min(len, pos));
      let lo = 0, hi = nodes.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; starts[mid] <= pos ? lo = mid : hi = mid - 1; }
      if (isEnd && lo > 0 && starts[lo] === pos) lo--;
      return [nodes[lo], Math.min(nodes[lo].length, pos - starts[lo])];
    };
    r.setStart(...locate(start, false));
    r.setEnd(...locate(Math.max(start, end), true));
    return r;
  }

  #paint() {
    const w = this.frame.contentWindow;
    if (!w?.CSS?.highlights || !w.Highlight || !this.tx) return;
    w.CSS.highlights.clear();
    const groups = {};
    for (const n of this.notes) {
      if (n.spine !== this.index || n.kind === 'page') continue;
      const r = this.#rangeAt(n.start, n.end);
      (groups['hl-' + (HL[n.color] ? n.color : 'yellow')] ||= []).push(r);
      if (n.note) (groups['hl-note'] ||= []).push(r);
    }
    for (const [k, ranges] of Object.entries(groups)) w.CSS.highlights.set(k, new w.Highlight(...ranges));
  }

  #noteAt(x, y) {
    const c = this.doc.caretRangeFromPoint?.(x, y);
    if (!c || !this.doc.body.contains(c.startContainer)) return null;
    const off = this.#offsetOf(c.startContainer, c.startOffset);
    return this.notes.find(n => n.spine === this.index && n.kind !== 'page' && n.start <= off && off <= n.end &&
      [...this.#rangeAt(n.start, n.end).getClientRects()].some(r => x >= r.left - 3 && x <= r.right + 3 && y >= r.top - 3 && y <= r.bottom + 3)) || null;
  }

  #onSelect() {
    const sel = this.doc.getSelection();
    if (!sel.rangeCount || sel.isCollapsed || !sel.toString().trim()) {
      if (this.pop?.range) this.#hidePop();
      return;
    }
    const range = sel.getRangeAt(0).cloneRange();
    this.pop = { range };
    this.#showPop(range.getBoundingClientRect());
  }

  #showPop(rect) {
    const pop = $('sel-pop');
    const note = this.pop.note;
    pop.querySelector('[data-act=del]').hidden = !note;
    pop.querySelector('[data-act=note]').textContent = note?.note ? '改笔记' : '笔记';
    for (const b of pop.querySelectorAll('[data-c]')) b.classList.toggle('on', note?.color === b.dataset.c);
    pop.hidden = false;
    const host = $('reader').getBoundingClientRect(), f = this.frame.getBoundingClientRect();
    const w = pop.offsetWidth, h = pop.offsetHeight;
    const left = Math.max(0, rect.left), right = Math.min(f.width, rect.right);
    let x = f.left - host.left + (left + right) / 2 - w / 2;
    x = Math.max(8, Math.min(host.width - w - 8, x));
    let y = f.top - host.top + rect.bottom + 14;
    if (y + h > f.top - host.top + f.height - 8) y = f.top - host.top + rect.top - h - 14;
    pop.style.left = x + 'px';
    pop.style.top = Math.max(8, y) + 'px';
  }

  #hidePop() {
    $('sel-pop').hidden = true;
    this.pop = null;
  }

  #create(color) {
    const r = this.pop?.range;
    if (!r) return null;
    const s = this.#selInfo(r);
    return s && this.#add(s.start, s.end, s.text, color);
  }

  #selInfo(r) {
    const start = this.#offsetOf(r.startContainer, r.startOffset);
    const end = this.#offsetOf(r.endContainer, r.endOffset);
    const text = r.toString().replace(/\s+/g, ' ').trim();
    return end > start && text ? { start, end, text } : null;
  }

  #add(start, end, text, color = 'yellow', extra = {}) {
    const n = { id: crypto.randomUUID(), spine: this.index, start, end, text: text.replace(/\s+/g, ' ').trim().slice(0, 4000), color, note: '', at: Date.now(), ...extra };
    this.notes.push(n);
    return n;
  }

  #popAction(color, act) {
    const pop = this.pop;
    if (!pop) return;
    let n = pop.note;
    if (act === 'copy') {
      const text = n ? n.text : pop.range.toString();
      (navigator.clipboard?.writeText(text) || Promise.reject()).then(() => this.toast('已复制'), () => this.toast('复制失败'));
    } else if (act === 'del') {
      if (n) this.#remove(n);
    } else {
      if (n && color) n.color = color;
      if (!n && act === 'voice') {
        const sel = this.#selInfo(pop.range);
        this.doc.getSelection().removeAllRanges();
        this.#hidePop();
        return this.startVoice({ sel });
      }
      if (!n) n = this.#create(color || 'yellow');
      if (!n) { this.#hidePop(); return; }
      this.#saveNotes();
      if (act === 'voice') this.startVoice({ note: n });
      if (act === 'note') {
        this.editing = n;
        $('note-quote').textContent = n.text;
        $('note-text').value = n.note || '';
        this.#panel('note');
        setTimeout(() => $('note-text').focus(), 260);
      }
    }
    this.doc.getSelection().removeAllRanges();
    this.#hidePop();
  }

  #remove(n) {
    const i = this.notes.indexOf(n);
    if (i >= 0) this.notes.splice(i, 1);
    this.#saveNotes();
  }

  #saveNotes() {
    this.#paint();
    this.#renderNotes();
    this.#badge();
    clearTimeout(this.saveTimer);
    this.dirty = false;
    putBook(this.record).catch(() => this.toast('笔记保存失败'));
  }

  #sorted() {
    return [...this.notes].sort((a, b) => a.spine - b.spine || a.start - b.start);
  }

  #chapterName(spine) {
    let cur = null;
    for (const t of this.epub.toc) { if (t.spine <= spine) cur = t; else break; }
    return cur ? cur.label : `第 ${spine + 1} 节`;
  }

  #renderNotes() {
    const list = this.#sorted();
    $('tab-notes').textContent = list.length ? `笔记 ${list.length}` : '笔记';
    $('notes-empty').hidden = list.length > 0;
    $('notes-export').disabled = $('notes-share').disabled = !list.length;
    $('notes-list').replaceChildren(...list.map(n => {
      const el = document.createElement('div');
      el.className = 'note-item';
      el.dataset.id = n.id;
      el.style.setProperty('--c', HL_SOLID[n.color] || HL_SOLID.yellow);
      const q = document.createElement('q');
      q.textContent = n.kind === 'page' ? '本页笔记 · ' + n.text + '…' : n.text;
      if (n.kind === 'page') q.className = 'ctx';
      el.append(q);
      if (n.note) { const p = document.createElement('p'); p.textContent = n.note; el.append(p); }
      const meta = document.createElement('small');
      meta.textContent = `${this.#chapterName(n.spine)} · ${new Date(n.at).toLocaleDateString('zh-CN')}`;
      const x = document.createElement('button');
      x.className = 'x'; x.textContent = '×'; x.setAttribute('aria-label', '删除');
      const ed = document.createElement('button');
      ed.className = 'e'; ed.textContent = '✎'; ed.setAttribute('aria-label', '编辑笔记');
      el.append(meta, x, ed);
      return el;
    }));
  }

  #tab(name) {
    $('tab-toc').classList.toggle('on', name === 'toc');
    $('tab-notes').classList.toggle('on', name === 'notes');
    $('toc-list').hidden = name !== 'toc';
    $('notes-pane').hidden = name !== 'notes';
  }

  #edit(n) {
    this.editing = n;
    $('note-quote').textContent = n.kind === 'page' ? '本页笔记' : n.text;
    $('note-text').value = n.note || '';
    this.#panel('note');
    setTimeout(() => $('note-text').focus(), 260);
  }

  // ---------- 语音笔记 ----------
  // 某个字在第几页（跳过没有排版的空白）
  #pageAt(offset) {
    for (let k = 0; k < 40 && offset + k < this.tx.len; k++) {
      const r = this.#rangeAt(offset + k, offset + k + 1).getClientRects()[0];
      if (r && (r.width || r.height)) return this.#pageOf(r);
    }
    return this.pages;
  }

  // 当前页（双页时是一整面）覆盖的文字范围
  #pageSpan() {
    const first = page => {
      let lo = 0, hi = this.tx.len;
      while (lo < hi) { const mid = (lo + hi) >> 1; this.#pageAt(mid) >= page ? hi = mid : lo = mid + 1; }
      return lo;
    };
    return [first(this.page), first(this.page + 1)];
  }

  #pageNotes() {
    return this.notes.filter(n => n.kind === 'page' && n.spine === this.index && this.#pageAt(n.start) === this.page);
  }

  #badge() {
    const n = this.tx ? this.#pageNotes().length : 0;
    $('page-notes').hidden = !n;
    $('page-notes').textContent = `✎ 本页笔记 ${n}`;
  }

  // ctx：{ note } 追加到已有划线，{ sel } 挂到选中的文字；都没有就自动判断
  startVoice(ctx) {
    if (!this.epub || !this.tx) return;
    if (!ctx) {
      const sel = this.doc.getSelection();
      const info = sel.rangeCount && !sel.isCollapsed ? this.#selInfo(sel.getRangeAt(0)) : null;
      ctx = this.pop?.note ? { note: this.pop.note } : info ? { sel: info } : {};
      sel.removeAllRanges();
      this.#hidePop();
    }
    this.#voiceAbort();
    const [a, b] = this.#pageSpan();
    this.tx.text ??= this.tx.nodes.map(n => n.data).join('');
    this.voice = { ctx, a, page: this.tx.text.slice(a, b), index: this.index };
    $('reader').classList.remove('chrome');
    $('voice-text').textContent = '';
    $('voice-live').hidden = false;
    $('voice-review').hidden = true;
    this.#panel('voice');
    if (!voiceSupported()) {
      this.toast('此浏览器不支持语音识别，可以用键盘上的麦克风口述');
      return this.#voiceReview('');
    }
    this.listener = new Listener(this.s.voiceLang, t => { $('voice-text').textContent = t; }, (text, error) => {
      this.listener = null;
      if (error) this.toast(error);
      if (!text && (error || !this.voice)) return this.#panel(null);
      if (!text) { this.toast('没有听到内容'); return this.#panel(null); }
      this.#voiceReview(text);
    });
    this.listener.start();
  }

  #voiceAbort() {
    this.listener?.cancel();
    this.listener = null;
  }

  #voiceReview(text) {
    const v = this.voice, targets = [];
    if (v.ctx.note) targets.push({ key: 'note', label: '这条划线', quote: v.ctx.note.text, text });
    if (v.ctx.sel) targets.push({ key: 'sel', label: '选中的文字', quote: v.ctx.sel.text, text });
    const m = !targets.length && text && findQuote(text, v.page);
    if (m) targets.push({ key: 'match', label: '念到的句子', quote: m.quote, text: m.rest, start: v.a + m.start, end: v.a + m.end });
    targets.push({ key: 'page', label: '这一页', quote: '', text });
    v.targets = targets;
    $('voice-targets').replaceChildren(...targets.map(t => {
      const b = document.createElement('button');
      b.dataset.v = t.key; b.textContent = t.label;
      return b;
    }));
    $('voice-live').hidden = true;
    $('voice-review').hidden = false;
    this.#voicePick(targets[0].key);
    if (!text) setTimeout(() => $('voice-note').focus(), 260);
  }

  #voicePick(key) {
    const t = this.voice.target = this.voice.targets.find(x => x.key === key);
    for (const b of $('voice-targets').children) b.classList.toggle('on', b.dataset.v === key);
    $('voice-quote').textContent = t.quote;
    $('voice-note').value = t.text;
  }

  #voiceSave() {
    const v = this.voice, t = v.target, text = $('voice-note').value.trim();
    if (v.index !== this.index) return this.#panel(null);
    if (t.key === 'note') {
      if (!text) return this.toast('还没有笔记内容');
      v.ctx.note.note = v.ctx.note.note ? v.ctx.note.note + '\n' + text : text;
    } else if (t.key === 'page') {
      if (!text) return this.toast('还没有笔记内容');
      this.#add(v.a, v.a, v.page.slice(0, 80).replace(/\s+/g, ' ').trim().slice(0, 28), 'yellow', { kind: 'page', note: text });
    } else {
      const src = t.key === 'sel' ? v.ctx.sel : t;
      this.#add(src.start, src.end, t.key === 'sel' ? src.text : t.quote, 'yellow', { note: text });
    }
    this.#saveNotes();
    this.#panel(null);
    this.toast(t.key === 'page' ? '已记为本页笔记' : `已记在：${t.quote.slice(0, 16)}${t.quote.length > 16 ? '…' : ''}`);
  }

  gotoNote(n) {
    if (n.spine !== this.index) return this.load(n.spine, { offset: n.start });
    this.page = this.#pageOf(this.#rangeAt(n.start, n.start + 1).getClientRects()[0]);
    this.#move(false);
    this.#status();
  }

  markdown() {
    const out = [`# ${this.record.title}`, ''];
    if (this.record.author) out.push(this.record.author, '');
    let chapter = null;
    for (const n of this.#sorted()) {
      const name = this.#chapterName(n.spine);
      if (name !== chapter) { out.push(`## ${name}`, ''); chapter = name; }
      if (n.kind === 'page') out.push(n.note, '', `（本页笔记，页首：${n.text}…）`, '');
      else {
        out.push('> ' + n.text, '');
        if (n.note) out.push(n.note, '');
      }
    }
    return out.join('\n');
  }

  async #export(share) {
    const md = this.markdown();
    const name = `${this.record.title}-笔记.md`.replace(/[\\/:*?"<>|]/g, '_');
    if (share) {
      try { await navigator.share({ title: this.record.title + ' 笔记', text: md }); } catch {}
      return;
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([md], { type: 'text/markdown' }));
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    this.toast('已保存：' + name);
  }

  // ---------- 状态与进度 ----------
  #status() {
    const pct = this.percent();
    const cur = this.#currentToc();
    $('st-chap').textContent = cur ? cur.label : this.record.title;
    $('st-page').textContent = `${this.page + 1}/${this.pages} · ${(pct * 100).toFixed(1)}%`;
    if (!this.seeking) $('seek').value = Math.round(pct * 1000);
    $('seek-label').textContent = (pct * 100).toFixed(1) + '%';
    $('toc-list').querySelectorAll('.cur').forEach(e => e.classList.remove('cur'));
    if (cur) $('toc-list').children[this.epub.toc.indexOf(cur)]?.classList.add('cur');
    this.#badge();
    this.record.progress = { spine: this.index, frac: this.page / this.pages, percent: pct };
    this.record.lastReadAt = Date.now();
    this.dirty = true;
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.#flush(), 600);
  }

  #flush() {
    clearTimeout(this.saveTimer);
    if (this.dirty && this.record) { this.dirty = false; putBook(this.record).catch(() => {}); }
  }

  #currentToc() {
    let cur = null;
    for (const t of this.epub.toc) { if (t.spine <= this.index) cur = t; else break; }
    return cur;
  }

  async #wake() {
    try { this.wakeLock = await navigator.wakeLock?.request('screen'); } catch {}
  }

  // ---------- 界面 ----------
  setChrome(on) {
    $('reader').classList.toggle('chrome', on);
    if (!on) this.#panel(null);
  }

  #panel(name) {
    $('toc').classList.toggle('open', name === 'toc');
    $('settings').classList.toggle('open', name === 'settings');
    $('note-sheet').classList.toggle('open', name === 'note');
    $('voice-sheet').classList.toggle('open', name === 'voice');
    if (name !== 'voice') { this.#voiceAbort(); $('voice-note').blur(); }
    if (name !== 'note') $('note-text').blur();
    $('scrim').hidden = !name;
    if (name === 'toc') $('toc-list').querySelector('.cur')?.scrollIntoView({ block: 'center' });
  }

  #renderToc() {
    const list = $('toc-list');
    list.replaceChildren(...this.epub.toc.map((t, i) => {
      const b = document.createElement('button');
      b.textContent = t.label;
      b.style.paddingLeft = 20 + Math.min(t.depth, 4) * 18 + 'px';
      b.dataset.i = i;
      return b;
    }));
    $('toc-book').textContent = this.record.title;
    $('toc-author').textContent = this.record.author || '';
  }

  #syncSettingsUI() {
    $('fs-val').textContent = this.s.fontSize;
    $('lh-val').textContent = this.s.lineHeight.toFixed(2);
    for (const [group, key] of [['themes', 'theme'], ['fonts', 'font'], ['spreads', 'spread'], ['margins', 'margin']]) {
      for (const b of $(group).children) b.classList.toggle('on', b.dataset.v === String(this.s[key]));
    }
    $('anim').checked = this.s.anim;
    $('mic-on').checked = this.s.mic;
    $('mic').hidden = !this.s.mic;
    for (const b of $('voice-langs').children) b.classList.toggle('on', b.dataset.v === this.s.voiceLang);
    document.documentElement.dataset.theme = this.s.theme;
    document.querySelector('meta[name=theme-color]').content = (THEMES[this.s.theme] || THEMES.sepia).bg;
  }

  #set(key, value) {
    this.s[key] = value;
    saveSettings(this.s);
    this.#syncSettingsUI();
    this.relayout();
  }

  #bindChrome() {
    const themes = $('themes');
    for (const [k, t] of Object.entries(THEMES)) {
      const b = document.createElement('button');
      b.dataset.v = k; b.textContent = t.name; b.style.background = t.bg; b.style.color = t.fg;
      themes.append(b);
    }
    const pick = (group, key, conv = v => v) => $(group).addEventListener('click', e => {
      const b = e.target.closest('button');
      if (b) this.#set(key, conv(b.dataset.v));
    });
    pick('themes', 'theme'); pick('fonts', 'font'); pick('spreads', 'spread'); pick('margins', 'margin', Number);
    const step = (id, key, delta, lo, hi) => $(id).addEventListener('click', () =>
      this.#set(key, Math.round(Math.max(lo, Math.min(hi, this.s[key] + delta)) * 100) / 100));
    step('fs-dec', 'fontSize', -1, 12, 40); step('fs-inc', 'fontSize', 1, 12, 40);
    step('lh-dec', 'lineHeight', -0.05, 1.2, 2.6); step('lh-inc', 'lineHeight', 0.05, 1.2, 2.6);
    $('anim').addEventListener('change', e => this.#set('anim', e.target.checked));
    $('mic-on').addEventListener('change', e => this.#set('mic', e.target.checked));
    pick('voice-langs', 'voiceLang');
    $('mic').addEventListener('click', () => this.startVoice());
    $('voice-cancel').addEventListener('click', () => this.#panel(null));
    $('voice-cancel2').addEventListener('click', () => this.#panel(null));
    $('voice-done').addEventListener('click', () => this.listener?.stop());
    $('voice-redo').addEventListener('click', () => this.startVoice(this.voice.ctx));
    $('voice-save').addEventListener('click', () => this.#voiceSave());
    $('voice-targets').addEventListener('click', e => {
      const b = e.target.closest('button');
      if (b) this.#voicePick(b.dataset.v);
    });
    $('page-notes').addEventListener('click', () => {
      const first = this.#pageNotes()[0];
      this.#tab('notes'); this.#panel('toc');
      const el = first && $('notes-list').querySelector(`[data-id="${first.id}"]`);
      if (el) { el.scrollIntoView({ block: 'center' }); el.classList.add('flash'); }
    });

    $('btn-toc').addEventListener('click', () => { this.#tab('toc'); this.#panel('toc'); });
    $('btn-notes').addEventListener('click', () => { this.#tab('notes'); this.#panel('toc'); });
    $('tab-toc').addEventListener('click', () => this.#tab('toc'));
    $('tab-notes').addEventListener('click', () => this.#tab('notes'));
    $('notes-list').addEventListener('click', e => {
      const item = e.target.closest('.note-item');
      const n = item && this.notes.find(x => x.id === item.dataset.id);
      if (!n) return;
      if (e.target.closest('.x')) { if (confirm('删除这条笔记？')) this.#remove(n); }
      else if (e.target.closest('.e')) this.#edit(n);
      else { this.setChrome(false); this.gotoNote(n); }
    });
    $('notes-export').addEventListener('click', () => this.#export(false));
    if (navigator.share) { $('notes-share').hidden = false; $('notes-share').addEventListener('click', () => this.#export(true)); }
    $('sel-pop').addEventListener('click', e => {
      const b = e.target.closest('button');
      if (b) this.#popAction(b.dataset.c, b.dataset.act);
    });
    $('note-cancel').addEventListener('click', () => this.#panel(null));
    $('note-save').addEventListener('click', () => {
      const n = this.editing;
      if (n) {
        n.note = $('note-text').value.trim();
        if (n.kind === 'page' && !n.note) this.#remove(n); else this.#saveNotes();
      }
      this.#panel(null);
    });
    $('btn-set').addEventListener('click', () => this.#panel('settings'));
    $('scrim').addEventListener('click', () => this.#panel(null));
    $('btn-back').addEventListener('click', () => history.back());
    $('toc-list').addEventListener('click', e => {
      const b = e.target.closest('button');
      if (!b) return;
      const t = this.epub.toc[b.dataset.i];
      this.setChrome(false);
      this.goto(t.path, t.frag);
    });
    $('seek').addEventListener('input', e => {
      this.seeking = true;
      $('seek-label').textContent = (e.target.value / 10).toFixed(1) + '%';
    });
    $('seek').addEventListener('change', async e => {
      await this.seek(e.target.value / 1000);
      this.seeking = false;
    });
    $('ch-prev').addEventListener('click', () => this.index > 0 ? this.load(this.index - 1) : this.toast('已经是第一章'));
    $('ch-next').addEventListener('click', () => this.index < this.epub.spine.length - 1 ? this.load(this.index + 1) : this.toast('已经是最后一章'));
    $('back-pos').addEventListener('click', () => {
      const p = this.back.pop();
      $('back-pos').hidden = !this.back.length;
      if (p) this.load(p.spine, { frac: p.frac });
    });

    window.addEventListener('keydown', e => this.#key(e));
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.#flush();
      else if (this.epub) this.#wake();
    });
    window.addEventListener('pagehide', () => this.#flush());
  }

  #key(e) {
    if (!this.epub || e.ctrlKey || e.metaKey || e.altKey) return;
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) && e.target.type !== 'range') return;
    const k = e.key;
    if (k === 'ArrowRight' || k === 'PageDown' || k === ' ' || k === 'ArrowDown') { e.preventDefault(); this.next(); }
    else if (k === 'ArrowLeft' || k === 'PageUp' || k === 'ArrowUp') { e.preventDefault(); this.prev(); }
    else if (k === 'Escape' || k === 'Enter') this.setChrome(!$('reader').classList.contains('chrome'));
  }

  #bindContent(d) {
    let t0 = null, swiped = 0;
    d.addEventListener('touchstart', e => {
      t0 = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() } : null;
    }, { passive: true });
    d.addEventListener('touchend', e => {
      if (!t0) return;
      const c = e.changedTouches[0];
      const dx = c.clientX - t0.x, dy = c.clientY - t0.y;
      const quick = Date.now() - t0.t < 700;
      t0 = null;
      if (quick && Math.abs(dx) > 36 && Math.abs(dx) > Math.abs(dy) * 1.5 && d.getSelection().isCollapsed) {
        swiped = Date.now();
        if ($('reader').classList.contains('chrome')) this.setChrome(false);
        dx < 0 ? this.next() : this.prev();
      }
    }, { passive: true });

    d.addEventListener('click', e => {
      if (Date.now() - swiped < 400) return;
      const a = e.target.closest?.('a[href]');
      if (a) {
        e.preventDefault();
        const href = a.getAttribute('href');
        if (/^https?:/i.test(href)) { if (confirm('在浏览器中打开外部链接？\n' + href)) window.open(href, '_blank', 'noopener'); }
        else if (!/^[a-z][a-z0-9+.-]*:/i.test(href)) {
          const { path, frag } = resolvePath(this.epub.spine[this.index].path, href);
          this.goto(path, frag, true);
        }
        return;
      }
      if (!$('sel-pop').hidden) { this.#hidePop(); d.getSelection().removeAllRanges(); return; }
      if (!d.getSelection().isCollapsed) return;
      if ($('reader').classList.contains('chrome')) return this.setChrome(false);
      const hit = this.#noteAt(e.clientX, e.clientY);
      if (hit) {
        this.pop = { note: hit };
        return this.#showPop(this.#rangeAt(hit.start, hit.end).getBoundingClientRect());
      }
      const x = e.clientX / this.dim.W;
      if (x < 0.3) this.prev();
      else if (x > 0.7) this.next();
      else this.setChrome(true);
    });
    let selTimer;
    d.addEventListener('selectionchange', () => {
      clearTimeout(selTimer);
      selTimer = setTimeout(() => this.#onSelect(), 220);
    });
    d.addEventListener('keydown', e => this.#key(e));
    d.addEventListener('wheel', e => {
      if (Date.now() - (this.wheelAt || 0) < 250 || Math.abs(e.deltaY) + Math.abs(e.deltaX) < 20) return;
      this.wheelAt = Date.now();
      (e.deltaY || e.deltaX) > 0 ? this.next() : this.prev();
    }, { passive: true });
  }
}
