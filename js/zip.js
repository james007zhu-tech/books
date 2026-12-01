// 极简 ZIP 读取器：只解析中央目录，按需解压单个文件（不把整本书读进内存）
const u16 = (v, o) => v.getUint16(o, true);
const u32 = (v, o) => v.getUint32(o, true);
const u64 = (v, o) => Number(v.getBigUint64(o, true));

async function view(blob, start, len) {
  return new DataView(await blob.slice(start, start + len).arrayBuffer());
}

function decodeName(bytes, utf8) {
  if (!utf8) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch {}
    try { return new TextDecoder('gbk').decode(bytes); } catch {}
  }
  return new TextDecoder().decode(bytes);
}

export class Zip {
  constructor(blob, entries) {
    this.blob = blob;
    this.entries = entries; // Map<name, entry>
    this.lower = new Map();
    for (const [k, e] of entries) this.lower.set(k.toLowerCase(), e);
  }

  static async open(blob) {
    const tailLen = Math.min(blob.size, 65557);
    const tailStart = blob.size - tailLen;
    const tail = await view(blob, tailStart, tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (u32(tail, i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('不是有效的 EPUB/ZIP 文件');
    let count = u16(tail, eocd + 10);
    let cdSize = u32(tail, eocd + 12);
    let cdOffset = u32(tail, eocd + 16);
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff || count === 0xffff) {
      const loc = eocd - 20;
      if (loc >= 0 && u32(tail, loc) === 0x07064b50) {
        const z = await view(blob, u64(tail, loc + 8), 56);
        count = u64(z, 32); cdSize = u64(z, 40); cdOffset = u64(z, 48);
      }
    }
    const cd = await view(blob, cdOffset, cdSize);
    const bytes = new Uint8Array(cd.buffer);
    const entries = new Map();
    let p = 0;
    for (let i = 0; i < count && p + 46 <= cdSize; i++) {
      if (u32(cd, p) !== 0x02014b50) break;
      const flags = u16(cd, p + 8);
      const method = u16(cd, p + 10);
      let compSize = u32(cd, p + 20);
      let size = u32(cd, p + 24);
      const nameLen = u16(cd, p + 28), extraLen = u16(cd, p + 30), commentLen = u16(cd, p + 32);
      let offset = u32(cd, p + 42);
      const name = decodeName(bytes.subarray(p + 46, p + 46 + nameLen), !!(flags & 0x800));
      let x = p + 46 + nameLen;
      const xEnd = x + extraLen;
      while (x + 4 <= xEnd) {
        const id = u16(cd, x), len = u16(cd, x + 2);
        if (id === 1) {
          let q = x + 4;
          if (size === 0xffffffff) { size = u64(cd, q); q += 8; }
          if (compSize === 0xffffffff) { compSize = u64(cd, q); q += 8; }
          if (offset === 0xffffffff) { offset = u64(cd, q); }
        }
        x += 4 + len;
      }
      if (!name.endsWith('/')) entries.set(name, { name, method, compSize, size, offset });
      p = xEnd + commentLen;
    }
    return new Zip(blob, entries);
  }

  find(name) {
    return this.entries.get(name) || this.lower.get(name.toLowerCase()) || null;
  }

  async bytes(name) {
    const e = this.find(name);
    if (!e) throw new Error('书内缺少文件：' + name);
    const h = await view(this.blob, e.offset, 30);
    if (u32(h, 0) !== 0x04034b50) throw new Error('ZIP 结构损坏');
    const start = e.offset + 30 + u16(h, 26) + u16(h, 28);
    const raw = this.blob.slice(start, start + e.compSize);
    if (e.method === 0) return new Uint8Array(await raw.arrayBuffer());
    if (e.method !== 8) throw new Error('不支持的压缩方式');
    const stream = raw.stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
}
