// 阅读器：把章节放进无脚本沙箱 iframe，用 CSS 多栏分页；展开屏自动双页
import { Epub, resolvePath } from './epub.js';
import { getFile, putBook, saveSettings } from './store.js';

const $ = id => document.getElementById(id);

export const THEMES = {
  white: { name: '白', bg: '#ffffff', fg: '#1c1c1e', link: '#0a66c2', force: false },
  sepia: { name: '纸', bg: '#f5eedc', fg: '#3a2f22', link: '#8a4b12', force: true },
  green: { name: '绿', bg: '#cfe8d2', fg: '#1f2d22', link: '#1c6b3a', force: true },
  dark: { name: '夜', bg: '#1d1e21', fg: '#b4b7bd', link: '#7fb2ea', force: true },
  black: { name: '黑', bg: '#000000', fg: '#8e8e93', link: '#6c9bd1', force: true },
};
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
    this.#syncSettingsUI();
    const p = record.progress || { spine: 0, frac: 0 };
    await this.load(Math.min(p.spine, this.epub.spine.length - 1), { frac: p.frac });
    this.#wake();
  }

  close() {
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
      this.rzTimer = setTimeout(() => this.relayout(), 80);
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
    const x = r.left + this.page * this.dim.W;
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

  relayout() {
    if (!this.epub || !this.doc?.body) return;
    const d = this.#dims();
    if (!d.W || !d.H) return;
    const anchor = this.#anchor();
    const frac = this.page / this.pages;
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
    this.pages = this.#measure();
    if (this.page < this.pages - 1) { this.page++; this.#move(true); this.#status(); }
    else if (this.index < this.epub.spine.length - 1) this.load(this.index + 1);
    else this.toast('已经是最后一页');
  }

  prev() {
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

    $('btn-toc').addEventListener('click', () => this.#panel('toc'));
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
      if (!d.getSelection().isCollapsed) return;
      if ($('reader').classList.contains('chrome')) return this.setChrome(false);
      const x = e.clientX / this.dim.W;
      if (x < 0.3) this.prev();
      else if (x > 0.7) this.next();
      else this.setChrome(true);
    });
    d.addEventListener('keydown', e => this.#key(e));
    d.addEventListener('wheel', e => {
      if (Date.now() - (this.wheelAt || 0) < 250 || Math.abs(e.deltaY) + Math.abs(e.deltaX) < 20) return;
      this.wheelAt = Date.now();
      (e.deltaY || e.deltaX) > 0 ? this.next() : this.prev();
    }, { passive: true });
  }
}
