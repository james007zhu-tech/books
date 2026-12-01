// IndexedDB：books 存元数据/封面/进度，files 存 epub 原文件
let dbp;
function db() {
  return dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('zheye-reader', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('books', { keyPath: 'id' });
      r.result.createObjectStore('files');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const done = tx => new Promise((res, rej) => {
  tx.oncomplete = () => res();
  tx.onerror = tx.onabort = () => rej(tx.error || new Error('存储失败'));
});

export async function listBooks() {
  return req((await db()).transaction('books').objectStore('books').getAll());
}
export async function getBook(id) {
  return req((await db()).transaction('books').objectStore('books').get(id));
}
export async function putBook(book) {
  const tx = (await db()).transaction('books', 'readwrite');
  tx.objectStore('books').put(book);
  return done(tx);
}
export async function addBook(book, blob) {
  const tx = (await db()).transaction(['books', 'files'], 'readwrite');
  tx.objectStore('books').put(book);
  tx.objectStore('files').put(blob, book.id);
  return done(tx);
}
export async function getFile(id) {
  return req((await db()).transaction('files').objectStore('files').get(id));
}
export async function deleteBooks(ids) {
  const tx = (await db()).transaction(['books', 'files'], 'readwrite');
  for (const id of ids) {
    tx.objectStore('books').delete(id);
    tx.objectStore('files').delete(id);
  }
  return done(tx);
}

const DEFAULTS = { fontSize: 19, lineHeight: 1.75, margin: 28, theme: 'sepia', font: 'book', spread: 'auto', anim: true, sort: 'recent', mic: true, voiceLang: 'zh-CN' };
export function loadSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem('zheye-settings') || '{}') }; }
  catch { return { ...DEFAULTS }; }
}
export function saveSettings(s) {
  try { localStorage.setItem('zheye-settings', JSON.stringify(s)); } catch {}
}
