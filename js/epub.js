// EPUB 解析：container.xml → OPF（元数据/清单/书脊）→ 目录（nav 或 NCX）→ 章节 DOM
import { Zip } from './zip.js';

const XLINK = 'http://www.w3.org/1999/xlink';
const OPS = 'http://www.idpf.org/2007/ops';

const kids = (el, name) => [...el.children].filter(c => c.localName === name);
const first = (root, name) => [...root.getElementsByTagName('*')].find(e => e.localName === name) || null;
const all = (root, name) => [...root.getElementsByTagName('*')].filter(e => e.localName === name);

function decodeText(bytes) {
  let enc = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) enc = 'utf-16le';
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) enc = 'utf-16be';
  else {
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, 300));
    const m = head.match(/encoding\s*=\s*["']([\w-]+)["']/i) || head.match(/charset\s*=\s*["']?([\w-]+)/i);
    if (m) enc = m[1].toLowerCase();
  }
  try { return new TextDecoder(enc).decode(bytes); }
  catch { return new TextDecoder().decode(bytes); }
}

// 以 base 文件路径为基准解析相对链接，返回 { path, frag }
export function resolvePath(base, href) {
  try {
    const u = new URL(href, 'http://x/' + base.split('/').map(encodeURIComponent).join('/'));
    let path = u.pathname.slice(1);
    try { path = decodeURIComponent(path); } catch {}
    let frag = u.hash.slice(1);
    try { frag = decodeURIComponent(frag); } catch {}
    return { path, frag };
  } catch {
    return { path: href, frag: '' };
  }
}

const isExternal = href => /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//');

const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', bmp: 'image/bmp', avif: 'image/avif',
  ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2',
  css: 'text/css', mp3: 'audio/mpeg', mp4: 'video/mp4',
};

export class Epub {
  static async open(blob) {
    const book = new Epub();
    book.zip = await Zip.open(blob);
    book.urls = new Map();
    await book.#load();
    return book;
  }

  async text(path) { return decodeText(await this.zip.bytes(path)); }

  async xml(path) {
    const src = await this.text(path);
    let doc = new DOMParser().parseFromString(src, 'application/xml');
    if (doc.querySelector('parsererror')) doc = new DOMParser().parseFromString(src, 'text/html');
    return doc;
  }

  mime(path) {
    return this.types.get(path) || MIME[path.split('.').pop().toLowerCase()] || 'application/octet-stream';
  }

  async blob(path) {
    return new Blob([await this.zip.bytes(path)], { type: this.mime(path) });
  }

  // 书内资源 → blob: 地址（带缓存，关闭书时统一释放）
  async url(path) {
    if (!this.zip.find(path)) return null;
    if (!this.urls.has(path)) {
      this.urls.set(path, this.blob(path).then(b => URL.createObjectURL(b)).catch(() => null));
    }
    return this.urls.get(path);
  }

  destroy() {
    for (const p of this.urls.values()) p.then(u => u && URL.revokeObjectURL(u));
    this.urls.clear();
  }

  async #load() {
    const container = await this.xml('META-INF/container.xml');
    const rootfile = first(container, 'rootfile');
    if (!rootfile) throw new Error('EPUB 缺少 rootfile');
    const opfPath = this.opfPath = resolvePath('', rootfile.getAttribute('full-path')).path;
    const opf = await this.xml(opfPath);

    const metaEl = first(opf, 'metadata') || opf.documentElement;
    const txt = name => (first(metaEl, name)?.textContent || '').trim();
    this.title = txt('title');
    this.author = all(metaEl, 'creator').map(e => e.textContent.trim()).filter(Boolean).join('、');
    this.lang = txt('language');

    const items = new Map();
    this.types = new Map();
    for (const it of all(opf, 'item')) {
      const href = it.getAttribute('href');
      if (!href) continue;
      const path = resolvePath(opfPath, href).path;
      const item = { id: it.getAttribute('id'), path, type: it.getAttribute('media-type') || '', props: it.getAttribute('properties') || '' };
      items.set(item.id, item);
      if (item.type) this.types.set(path, item.type);
    }

    const spineEl = first(opf, 'spine');
    this.spine = [];
    for (const ref of spineEl ? kids(spineEl, 'itemref') : []) {
      const item = items.get(ref.getAttribute('idref'));
      if (!item || !this.zip.find(item.path)) continue;
      this.spine.push({ path: item.path, size: Math.max(1, this.zip.find(item.path).size) });
    }
    if (!this.spine.length) throw new Error('这本书没有可读的章节');
    this.totalSize = 0;
    for (const s of this.spine) { s.start = this.totalSize; this.totalSize += s.size; }
    this.spineIndex = new Map(this.spine.map((s, i) => [s.path, i]));

    // 封面
    const list = [...items.values()];
    const coverId = all(metaEl, 'meta').find(m => m.getAttribute('name') === 'cover')?.getAttribute('content');
    const isImg = it => it && (it.type.startsWith('image/') || /\.(jpe?g|png|gif|webp)$/i.test(it.path));
    const cover = [
      list.find(it => /\bcover-image\b/.test(it.props)),
      items.get(coverId),
      list.find(it => isImg(it) && /cover/i.test(it.id + it.path)),
    ].find(isImg);
    this.coverPath = cover ? cover.path : null;

    // 目录
    this.toc = [];
    try {
      const nav = list.find(it => /\bnav\b/.test(it.props));
      const ncx = items.get(spineEl?.getAttribute('toc')) || list.find(it => it.type === 'application/x-dtbncx+xml');
      if (nav) await this.#parseNav(nav.path);
      if (!this.toc.length && ncx) await this.#parseNcx(ncx.path);
    } catch (e) { console.warn('目录解析失败', e); }
    if (!this.toc.length) {
      this.toc = this.spine.map((s, i) => ({ label: `第 ${i + 1} 节`, path: s.path, frag: '', depth: 0 }));
    }
    for (const t of this.toc) t.spine = this.spineIndex.get(t.path) ?? -1;
    this.toc = this.toc.filter(t => t.spine >= 0);
  }

  async #parseNav(path) {
    const doc = await this.xml(path);
    const navs = all(doc, 'nav');
    const nav = navs.find(n => (n.getAttributeNS(OPS, 'type') || n.getAttribute('epub:type')) === 'toc') || navs[0];
    const ol = nav && first(nav, 'ol');
    if (!ol) return;
    const walk = (list, depth) => {
      for (const li of kids(list, 'li')) {
        const a = kids(li, 'a')[0] || kids(li, 'span')[0];
        const href = a?.getAttribute('href');
        const label = (a?.textContent || '').replace(/\s+/g, ' ').trim();
        if (href && label) this.toc.push({ label, depth, ...resolvePath(path, href) });
        const sub = kids(li, 'ol')[0];
        if (sub) walk(sub, depth + 1);
      }
    };
    walk(ol, 0);
  }

  async #parseNcx(path) {
    const doc = await this.xml(path);
    const map = first(doc, 'navMap');
    if (!map) return;
    const walk = (el, depth) => {
      for (const np of kids(el, 'navPoint')) {
        const labelEl = kids(np, 'navLabel')[0];
        const label = (labelEl?.textContent || '').replace(/\s+/g, ' ').trim();
        const src = kids(np, 'content')[0]?.getAttribute('src');
        if (src && label) this.toc.push({ label, depth, ...resolvePath(path, src) });
        walk(np, depth + 1);
      }
    };
    walk(map, 0);
  }

  async coverBlob() {
    if (this.coverPath) return this.blob(this.coverPath).catch(() => null);
    return null;
  }

  // 把 CSS 里的 url() 与 @import 换成书内资源
  async css(text, base, depth = 0) {
    const imports = [];
    text = text.replace(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)["']?\s*\)?[^;]*;/gi, (m, href) => {
      imports.push(href);
      return `/*@import ${imports.length - 1}*/`;
    });
    for (let i = 0; i < imports.length; i++) {
      let sub = '';
      if (depth < 4 && !isExternal(imports[i])) {
        const p = resolvePath(base, imports[i]).path;
        if (this.zip.find(p)) sub = await this.css(await this.text(p), p, depth + 1);
      }
      text = text.replace(`/*@import ${i}*/`, () => sub);
    }
    const refs = [...text.matchAll(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi)];
    const map = new Map();
    await Promise.all(refs.map(async m => {
      const href = m[2].trim();
      if (map.has(href) || href.startsWith('data:') || href.startsWith('#')) return;
      map.set(href, isExternal(href) ? '' : (await this.url(resolvePath(base, href).path)) || '');
    }));
    return text.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (m, q, href) => {
      href = href.trim();
      return map.has(href) ? `url("${map.get(href)}")` : m;
    });
  }

  // 读取并清洗一章，返回可直接导入阅读 iframe 的 DOM
  async chapter(index) {
    const path = this.spine[index].path;
    const src = await this.text(path);
    let doc = new DOMParser().parseFromString(src, 'application/xhtml+xml');
    if (doc.querySelector('parsererror') || !doc.body) doc = new DOMParser().parseFromString(src, 'text/html');

    // 安全：去掉脚本与可执行内容
    doc.querySelectorAll('script, iframe, frame, object, embed, base, meta, form, noscript').forEach(e => e.remove());
    for (const el of doc.querySelectorAll('*')) {
      for (const at of [...el.attributes]) {
        if (/^on/i.test(at.name)) el.removeAttribute(at.name);
        else if (/^(href|src|xlink:href)$/i.test(at.name) && /^\s*javascript:/i.test(at.value)) el.removeAttribute(at.name);
      }
    }

    const styles = [];
    const jobs = [];
    for (const el of doc.querySelectorAll('link, style')) {
      if (el.localName === 'style') {
        const i = styles.push('') - 1;
        jobs.push(this.css(el.textContent, path).then(t => { styles[i] = t; }));
      } else if (/stylesheet/i.test(el.getAttribute('rel') || '') && el.getAttribute('href')) {
        const p = resolvePath(path, el.getAttribute('href')).path;
        if (!isExternal(el.getAttribute('href')) && this.zip.find(p)) {
          const i = styles.push('') - 1;
          jobs.push(this.text(p).then(t => this.css(t, p)).then(t => { styles[i] = t; }).catch(() => {}));
        }
      }
      el.remove();
    }

    const fix = (el, get, set) => {
      const v = get();
      if (!v || v.startsWith('data:')) return;
      if (isExternal(v)) { set(''); return; } // 不加载外部资源，保护隐私
      jobs.push(this.url(resolvePath(path, v).path).then(u => set(u || '')));
    };
    for (const el of doc.querySelectorAll('img, audio, video, source')) {
      el.removeAttribute('srcset');
      el.removeAttribute('loading');
      fix(el, () => el.getAttribute('src'), u => el.setAttribute('src', u));
      if (el.hasAttribute('poster')) fix(el, () => el.getAttribute('poster'), u => el.setAttribute('poster', u));
    }
    for (const el of doc.querySelectorAll('image')) {
      if (el.hasAttributeNS(XLINK, 'href')) fix(el, () => el.getAttributeNS(XLINK, 'href'), u => el.setAttributeNS(XLINK, 'xlink:href', u));
      else if (el.hasAttribute('xlink:href')) fix(el, () => el.getAttribute('xlink:href'), u => el.setAttribute('xlink:href', u));
      else if (el.hasAttribute('href')) fix(el, () => el.getAttribute('href'), u => el.setAttribute('href', u));
    }
    for (const el of doc.querySelectorAll('[style*="url("]')) {
      jobs.push(this.css(el.getAttribute('style'), path).then(t => el.setAttribute('style', t)));
    }
    await Promise.all(jobs);

    const attrs = el => el ? [...el.attributes].filter(a => !a.name.includes(':') || a.name === 'xml:lang').map(a => [a.name, a.value]) : [];
    return { path, styles, body: doc.body, bodyAttrs: attrs(doc.body), htmlAttrs: attrs(doc.documentElement) };
  }
}
