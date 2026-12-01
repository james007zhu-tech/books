// 语音笔记：浏览器语音识别的封装，以及“念到哪句就挂到哪句”的模糊匹配
const SR = () => window.SpeechRecognition || window.webkitSpeechRecognition;
export const voiceSupported = () => !!SR();

const FATAL = { 'not-allowed': '没有麦克风权限，请在浏览器设置里允许', 'service-not-allowed': '此浏览器不允许语音识别',
  'audio-capture': '找不到麦克风', network: '语音识别需要联网', 'language-not-supported': '不支持这种语言' };

// 一次“说话”可能被识别引擎切成多段：每段结束后自动续听，直到用户点完成或一段里什么也没听到
export class Listener {
  constructor(lang, onUpdate, onDone) {
    this.lang = lang; this.onUpdate = onUpdate; this.onDone = onDone;
    this.final = ''; this.session = '';
  }

  text() {
    const a = this.final, b = this.session;
    return a && b && !/[，。！？,.!?；;、\s]$/.test(a) ? a + '，' + b : a + b;
  }

  start() { this.#run(); }

  #run() {
    const r = this.rec = new (SR())();
    r.lang = this.lang; r.continuous = false; r.interimResults = true; r.maxAlternatives = 1;
    let heard = false;
    r.onresult = e => {
      let t = '';
      for (let i = 0; i < e.results.length; i++) t += e.results[i][0].transcript;
      this.session = t; heard = true;
      this.onUpdate(this.text());
    };
    r.onerror = e => { if (FATAL[e.error]) this.error = FATAL[e.error]; };
    r.onend = () => {
      this.final = this.text(); this.session = '';
      if (this.cancelled) return;
      if (this.stopped || this.error || !heard) return this.onDone(this.final.trim(), this.error);
      this.#run();
    };
    try { r.start(); } catch { this.error = '无法启动语音识别'; this.onDone('', this.error); }
  }

  stop() { this.stopped = true; try { this.rec.stop(); } catch {} }
  cancel() { this.cancelled = true; try { this.rec.abort(); } catch {} }
}

// ---------- 匹配 ----------
function normalize(s) {
  const chars = [], map = [];
  for (let i = 0; i < s.length; i++) {
    if (/[\p{L}\p{N}]/u.test(s[i])) { chars.push(s[i].toLowerCase()); map.push(i); }
  }
  return { chars, map };
}

const END = '。！？!?；;…\n';
const CLOSE = '”’」』）)》"\'';

// 在本页文字里找出口述中念到的原文（局部序列比对，容忍个别识别错字）。
// 返回 { start, end, quote, rest }：start/end 是 page 里的下标，rest 是去掉引文后剩下的话；没念原文则返回 null
export function findQuote(spoken, page) {
  const T = normalize(spoken.slice(0, 600)), P = normalize(page.slice(0, 6000));
  const n = T.chars.length, m = P.chars.length;
  if (n < 6 || m < 6) return null;
  const W = m + 1;
  const H = new Int16Array((n + 1) * W);
  let best = 0, bi = 0, bj = 0;
  for (let i = 1; i <= n; i++) {
    const c = T.chars[i - 1];
    for (let j = 1; j <= m; j++) {
      const diag = H[(i - 1) * W + j - 1] + (c === P.chars[j - 1] ? 3 : -2);
      const v = Math.max(0, diag, H[(i - 1) * W + j] - 3, H[i * W + j - 1] - 3);
      H[i * W + j] = v;
      if (v > best) { best = v; bi = i; bj = j; }
    }
  }
  let i = bi, j = bj, same = 0, cjk = 0;
  while (i > 0 && j > 0 && H[i * W + j] > 0) {
    const v = H[i * W + j], eq = T.chars[i - 1] === P.chars[j - 1];
    if (v === H[(i - 1) * W + j - 1] + (eq ? 3 : -2)) {
      if (eq) { same++; if (T.chars[i - 1] > '⹿') cjk++; }
      i--; j--;
    } else if (v === H[(i - 1) * W + j] - 3) i--;
    else j--;
  }
  const need = cjk >= same / 2 ? 6 : 16; // 字母文字要更长才算数
  if (same < need || same / Math.max(bi - i, bj - j) < 0.7) return null;

  let start = P.map[j], end = P.map[bj - 1] + 1;
  // 扩到整句
  let s = start, e = end;
  while (s > 0 && !END.includes(page[s - 1])) s--;
  while (s < start && /[\s”’」』）)》"']/.test(page[s])) s++;
  while (e < page.length && !END.includes(page[e - 1])) e++;
  while (e < page.length && (CLOSE.includes(page[e]) || END.includes(page[e])) && page[e] !== '\n') e++;
  if (e - s <= Math.max(140, (end - start) * 3)) { start = s; end = e; }
  while (end > start && /\s/.test(page[end - 1])) end--;

  const trim = t => t.replace(/^[\s，。！？,.!?；;、：:]+|[\s，、：:]+$/g, '');
  const before = trim(spoken.slice(0, T.map[i])), after = trim(spoken.slice(T.map[bi - 1] + 1));
  return { start, end, quote: page.slice(start, end), rest: before && after ? before + '，' + after : before + after };
}
