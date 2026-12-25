import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const clientDir = dirname(dirname(fileURLToPath(import.meta.url)));
const outPath = join(clientDir, 'assets', 'icon.ico');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function renderBrandPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const bg = [11, 41, 36, 255]; // #0b2924 deep pine
  const border = [26, 78, 69, 255]; // subtle pine border
  const mint = [138, 232, 192, 255]; // #8ae8c0
  const gold = [255, 202, 78, 255]; // #ffca4e

  const radius = Math.max(2, Math.round(size * 0.18));
  const setPixel = (x, y, rgba) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const off = y * (size * 4 + 1) + 1 + x * 4;
    raw[off] = rgba[0];
    raw[off + 1] = rgba[1];
    raw[off + 2] = rgba[2];
    raw[off + 3] = rgba[3];
  };

  const inRoundedRect = (x, y, pad = 0) => {
    const x0 = pad;
    const y0 = pad;
    const x1 = size - 1 - pad;
    const y1 = size - 1 - pad;
    if (x < x0 || x > x1 || y < y0 || y > y1) return false;
    const r = Math.max(1, radius - pad);
    const cx = x < x0 + r ? x0 + r : x > x1 - r ? x1 - r : x;
    const cy = y < y0 + r ? y0 + r : y > y1 - r ? y1 - r : y;
    const dx = x - cx;
    const dy = y - cy;
    return dx * dx + dy * dy <= r * r;
  };

  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      if (!inRoundedRect(x, y, 0)) continue;
      const isEdge = !inRoundedRect(x, y, Math.max(1, Math.round(size * 0.04)));
      setPixel(x, y, isEdge ? border : bg);
    }
  }

  // Three stepped mint trace bars (scaled cleanly to any icon size)
  const barH = Math.max(2, Math.round(size * 0.11));
  const drawBar = (yFrac, xStartFrac, xEndFrac) => {
    const y0 = Math.round(size * yFrac);
    const x0 = Math.round(size * xStartFrac);
    const x1 = Math.round(size * xEndFrac);
    for (let y = y0; y < y0 + barH; y++) {
      for (let x = x0; x <= x1; x++) setPixel(x, y, mint);
    }
  };
  drawBar(0.22, 0.15, 0.78);
  drawBar(0.45, 0.12, 0.58);
  drawBar(0.68, 0.12, 0.38);

  // Golden diagonal slash
  const slashW = Math.max(2, Math.round(size * 0.12));
  const yStart = Math.round(size * 0.16);
  const yEnd = Math.round(size * 0.84);
  const xTop = size * 0.81;
  const xBot = size * 0.52;
  for (let y = yStart; y <= yEnd; y++) {
    const t = (y - yStart) / Math.max(1, yEnd - yStart);
    const cx = Math.round(xTop + (xBot - xTop) * t);
    for (let dx = -Math.floor(slashW / 2); dx <= Math.ceil(slashW / 2); dx++) {
      setPixel(cx + dx, y, gold);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}

function buildIco(sizes) {
  const images = sizes.map((size) => ({ size, png: renderBrandPng(size) }));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = ICO
  header.writeUInt16LE(images.length, 4);

  const entries = [];
  let offset = 6 + images.length * 16;
  for (const img of images) {
    const entry = Buffer.alloc(16);
    entry[0] = img.size >= 256 ? 0 : img.size;
    entry[1] = img.size >= 256 ? 0 : img.size;
    entry[2] = 0; // palette
    entry[3] = 0; // reserved
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(img.png.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += img.png.length;
  }

  return Buffer.concat([header, ...entries, ...images.map((i) => i.png)]);
}

mkdirSync(dirname(outPath), { recursive: true });
const icoBuf = buildIco([16, 32, 48, 256]);
writeFileSync(outPath, icoBuf);
console.log(`Generated TraceDesk icon (${icoBuf.length} bytes) at ${outPath}`);
