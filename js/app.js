// 书架：导入、搜索、排序、批量删除；以及书架 ↔ 阅读器的切换
import { Epub } from './epub.js';
import { listBooks, getBook, addBook, deleteBooks, loadSettings, saveSettings } from './store.js';
import { Reader, THEMES } from './reader.js';

const $ = id => document.getElementById(id);
const settings = loadSettings();
let books = [];
let selecting = false;
const selected = new Set();
const coverUrls = new Map();

let toastTimer;
function toast(msg, sticky) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  if (!sticky) toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

const reader = new Reader(settings, toast);

function applyTheme() {
  document.documentElement.dataset.theme = settings.theme;
  document.querySelector('meta[name=theme-color]').content = (THEMES[settings.theme] || THEMES.sepia).bg;
}

// ---------- 书架 ----------
function coverUrl(b) {
  if (!b.cover) return null;
  if (!coverUrls.has(b.id)) coverUrls.set(b.id, URL.createObjectURL(b.cover));
  return coverUrls.get(b.id);
}

function render() {
  const q = $('search').value.trim().toLowerCase();
  const sort = settings.sort;
  const list = books
    .filter(b => !q || (b.title + ' ' + b.author).toLowerCase().includes(q))
    .sort((a, b) =>
      sort === 'title' ? a.title.localeCompare(b.title, 'zh-Hans-CN')
        : sort === 'author' ? (a.author || '￿').localeCompare(b.author || '￿', 'zh-Hans-CN') || a.title.localeCompare(b.title, 'zh-Hans-CN')
          : sort === 'added' ? b.addedAt - a.addedAt
            : (b.lastReadAt || b.addedAt) - (a.lastReadAt || a.addedAt));

  $('count').textContent = books.length ? `${books.length} 本` : '';
  $('empty').hidden = books.length > 0;
  $('nomatch').hidden = !(books.length && !list.length);
  $('library').classList.toggle('selecting', selecting);
  $('selbar').hidden = !selecting;
  $('sel-count').textContent = `已选 ${selected.size} 本`;
  $('manage').textContent = selecting ? '完成' : '管理';

  $('grid').replaceChildren(...list.map(b => {
    const card = document.createElement('button');
    card.className = 'card' + (selected.has(b.id) ? ' sel' : '');
    card.dataset.id = b.id;
    const cover = document.createElement('div');
    cover.className = 'cover';
    const url = coverUrl(b);
    if (url) {
      const img = document.createElement('img');
      img.src = url; img.alt = ''; img.loading = 'lazy'; img.decoding = 'async';
      cover.append(img);
    } else {
      cover.classList.add('plain');
      cover.style.setProperty('--hue', [...b.title].reduce((h, c) => (h * 31 + c.codePointAt(0)) % 360, 7));
      const t = document.createElement('span');
      t.textContent = b.title;
      cover.append(t);
    }
    const pct = b.progress?.percent;
    if (pct) {
      const bar = document.createElement('i');
      bar.style.width = Math.max(3, pct * 100) + '%';
      cover.append(bar);
    }
    const title = document.createElement('div');
    title.className = 'title'; title.textContent = b.title;
    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.textContent = [b.author, pct ? (pct >= 0.995 ? '已读完' : Math.round(pct * 100) + '%') : '', b.notes?.length ? b.notes.length + ' 条笔记' : ''].filter(Boolean).join(' · ');
    card.append(cover, title, sub);
    return card;
  }));
}

async function refresh() {
  books = await listBooks();
  render();
}

// ---------- 导入 ----------
async function thumb(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    const w = Math.min(360, bmp.width), h = Math.round(bmp.height * w / bmp.width);
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    c.getContext('2d').drawImage(bmp, 0, 0, w, h);
    bmp.close?.();
    return await new Promise(res => c.toBlob(res, 'image/jpeg', 0.82));
  } catch { return null; }
}

async function importFiles(files) {
  files = [...files].filter(f => /\.epub$/i.test(f.name) || f.type === 'application/epub+zip');
  if (!files.length) return toast('没有找到 EPUB 文件');
  navigator.storage?.persist?.().catch(() => {});
  const known = new Set(books.map(b => b.fileKey));
  let ok = 0, dup = 0;
  const failed = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    toast(`正在导入 ${i + 1}/${files.length}：${f.name}`, true);
    const fileKey = f.name + '|' + f.size;
    if (known.has(fileKey)) { dup++; continue; }
    let epub;
    try {
      epub = await Epub.open(f);
      const cover = await epub.coverBlob();
      await addBook({
        id: crypto.randomUUID(),
        fileKey,
        title: epub.title || f.name.replace(/\.epub$/i, ''),
        author: epub.author,
        size: f.size,
        addedAt: Date.now() + i,
        lastReadAt: 0,
        cover: cover && await thumb(cover),
        progress: null,
      }, f);
      known.add(fileKey);
      ok++;
    } catch (e) {
      console.warn(f.name, e);
      failed.push(f.name);
      if (e?.name === 'QuotaExceededError') { toast('存储空间不足，导入已停止'); break; }
    } finally { epub?.destroy(); }
    if (ok && ok % 10 === 0) await refresh();
  }
  await refresh();
  toast([`已导入 ${ok} 本`, dup ? `跳过重复 ${dup} 本` : '', failed.length ? `失败 ${failed.length} 本（${failed.slice(0, 2).join('、')}${failed.length > 2 ? '…' : ''}）` : '']
    .filter(Boolean).join('，'));
}

async function importFolder() {
  let dir;
  try { dir = await window.showDirectoryPicker(); } catch { return; }
  toast('正在扫描文件夹…', true);
  const files = [];
  const walk = async d => {
    for await (const h of d.values()) {
      if (h.kind === 'directory') await walk(h);
      else if (/\.epub$/i.test(h.name)) files.push(await h.getFile());
    }
  };
  try { await walk(dir); } catch (e) { console.warn(e); }
  importFiles(files);
}

// ---------- 路由 ----------
async function route() {
  const id = location.hash.startsWith('#read=') ? location.hash.slice(6) : null;
  if (id) {
    const rec = await getBook(id);
    if (!rec) { history.replaceState(null, '', location.pathname); return route(); }
    $('library').hidden = true;
    $('reader').hidden = false;
    try { await reader.open(rec); }
    catch (e) {
      console.error(e);
      toast('打开失败：' + e.message);
      history.replaceState(null, '', location.pathname);
      route();
    }
  } else {
    reader.close();
    $('reader').hidden = true;
    $('library').hidden = false;
    applyTheme();
    await refresh();
  }
}

// ---------- 事件 ----------
$('grid').addEventListener('click', e => {
  const card = e.target.closest('.card');
  if (!card) return;
  const id = card.dataset.id;
  if (selecting) {
    selected.has(id) ? selected.delete(id) : selected.add(id);
    render();
  } else location.hash = '#read=' + id;
});
let pressTimer;
$('grid').addEventListener('pointerdown', e => {
  const card = e.target.closest('.card');
  if (!card || selecting) return;
  pressTimer = setTimeout(() => { selecting = true; selected.add(card.dataset.id); render(); }, 550);
});
for (const ev of ['pointerup', 'pointerleave', 'pointercancel', 'pointermove'])
  $('grid').addEventListener(ev, e => { if (ev !== 'pointermove' || Math.abs(e.movementX) + Math.abs(e.movementY) > 6) clearTimeout(pressTimer); });
$('grid').addEventListener('contextmenu', e => e.preventDefault());

$('search').addEventListener('input', render);
$('sort').value = settings.sort;
$('sort').addEventListener('change', e => { settings.sort = e.target.value; saveSettings(settings); render(); });
$('manage').addEventListener('click', () => { selecting = !selecting; selected.clear(); render(); });
$('sel-all').addEventListener('click', () => {
  const ids = [...$('grid').children].map(c => c.dataset.id);
  const allOn = ids.every(id => selected.has(id));
  ids.forEach(id => allOn ? selected.delete(id) : selected.add(id));
  render();
});
$('sel-del').addEventListener('click', async () => {
  if (!selected.size || !confirm(`从书架删除选中的 ${selected.size} 本书？（不会删除手机里的原文件）`)) return;
  await deleteBooks([...selected]);
  for (const id of selected) { URL.revokeObjectURL(coverUrls.get(id)); coverUrls.delete(id); }
  selected.clear(); selecting = false;
  await refresh();
});

const pickFiles = () => $('file').click();
$('import').addEventListener('click', pickFiles);
$('empty-import').addEventListener('click', pickFiles);
$('file').addEventListener('change', e => { importFiles(e.target.files); e.target.value = ''; });
if ('showDirectoryPicker' in window) {
  for (const id of ['import-dir', 'empty-dir']) { $(id).hidden = false; $(id).addEventListener('click', importFolder); }
}
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => { e.preventDefault(); if (e.dataTransfer?.files.length) importFiles(e.dataTransfer.files); });

window.addEventListener('hashchange', route);
applyTheme();
route();

if ('serviceWorker' in navigator && location.protocol === 'https:' || location.hostname === 'localhost') {
  navigator.serviceWorker?.register('sw.js').catch(() => {});
}
// 通过“打开方式”直接打开 epub 文件（已安装 PWA 时）
window.launchQueue?.setConsumer(async params => {
  if (!params.files?.length) return;
  importFiles(await Promise.all(params.files.map(h => h.getFile())));
});
