import { deflateSync } from 'node:zlib';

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

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

export type TrayVisualTone = 'ok' | 'warn' | 'alert';

/**
 * Programmatically builds a valid 32x32 RGBA PNG icon in TraceDesk's palette.
 * Avoids broken asset paths inside packaged Windows executables.
 */
export function buildTrayIconPng(tone: TrayVisualTone = 'ok'): Buffer {
  const size = 32;
  const raw = Buffer.alloc((size * 4 + 1) * size);

  const bg: [number, number, number, number] = [14, 48, 43, 255]; // #0e302b
  const mint: [number, number, number, number] = [138, 232, 192, 255]; // #8ae8c0
  const gold: [number, number, number, number] = [255, 202, 78, 255]; // #ffca4e
  const dot: [number, number, number, number] =
    tone === 'alert'
      ? [224, 83, 66, 255]
      : tone === 'warn'
        ? [242, 179, 58, 255]
        : [138, 232, 192, 255];

  function setPixel(x: number, y: number, rgba: [number, number, number, number]): void {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const offset = y * (size * 4 + 1) + 1 + x * 4;
    raw[offset] = rgba[0];
    raw[offset + 1] = rgba[1];
    raw[offset + 2] = rgba[2];
    raw[offset + 3] = rgba[3];
  }

  // Rounded-square deep pine tile
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter type None
    for (let x = 0; x < size; x++) {
      const corner =
        (x < 3 && y < 3) ||
        (x >= size - 3 && y < 3) ||
        (x < 3 && y >= size - 3) ||
        (x >= size - 3 && y >= size - 3);
      if (!corner) setPixel(x, y, bg);
    }
  }

  // Three stepped mint trace bars (matching examples/client/index.html SVG brand mark)
  for (let x = 4; x <= 25; x++) {
    for (let dy = 0; dy < 3; dy++) setPixel(x, 7 + dy, mint);
  }
  for (let x = 3; x <= 19; x++) {
    for (let dy = 0; dy < 3; dy++) setPixel(x, 14 + dy, mint);
  }
  for (let x = 3; x <= 12; x++) {
    for (let dy = 0; dy < 3; dy++) setPixel(x, 21 + dy, mint);
  }

  // Golden diagonal slash
  for (let y = 5; y <= 26; y++) {
    const cx = Math.round(26 - ((y - 5) * 9) / 21);
    for (let dx = -1; dx <= 2; dx++) {
      setPixel(cx + dx, y, gold);
    }
  }

  // Status dot in bottom-right corner
  for (let y = 21; y <= 29; y++) {
    for (let x = 21; x <= 29; x++) {
      const dist2 = (x - 25) * (x - 25) + (y - 25) * (y - 25);
      if (dist2 <= 16) setPixel(x, y, dot);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
