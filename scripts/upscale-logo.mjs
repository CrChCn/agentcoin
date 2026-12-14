// upscale-logo.mjs — делает PNG 512×512 из site/assets/wagt-logo.png (256×256).
// Без внешних пакетов: читает PNG, растягивает вдвое билинейно, пишет PNG.
// Запуск: node scripts/upscale-logo.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { inflateSync, deflateSync } from 'node:zlib';

const SRC = 'site/assets/wagt-logo.png';
const DST = 'site/assets/wagt-logo-512.png';

function readPng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('не PNG');
  let pos = 8, w = 0, h = 0, depth = 0, ctype = 0, inter = 0;
  const idat = [];
  let plte = null, trns = null;
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      depth = data[8]; ctype = data[9]; inter = data[12];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'PLTE') plte = Buffer.from(data);
    else if (type === 'tRNS') trns = Buffer.from(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (depth !== 8 || inter !== 0 || (ctype !== 2 && ctype !== 3 && ctype !== 6)) {
    throw new Error(`ожидался 8-бит RGB/RGBA/палитра без интерлейса, а тут depth=${depth} ctype=${ctype} inter=${inter}`);
  }
  const ch = ctype === 6 ? 4 : ctype === 3 ? 1 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  const out = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const prev = y ? out.subarray((y - 1) * stride, y * stride) : Buffer.alloc(stride);
    const cur = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0;
      const b = prev[x];
      const c = x >= ch ? prev[x - ch] : 0;
      let v = line[x];
      if (ft === 1) v += a;
      else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[x] = v & 0xff;
    }
  }
  if (ctype !== 3) return { w, h, ch, data: out };

  // палитра → RGB(A)
  if (!plte) throw new Error('палитра без PLTE');
  const outCh = trns ? 4 : 3;
  const rgba = Buffer.alloc(w * h * outCh);
  for (let i = 0; i < w * h; i++) {
    const idx = out[i];
    rgba[i * outCh] = plte[idx * 3];
    rgba[i * outCh + 1] = plte[idx * 3 + 1];
    rgba[i * outCh + 2] = plte[idx * 3 + 2];
    if (outCh === 4) rgba[i * 4 + 3] = idx < trns.length ? trns[idx] : 255;
  }
  return { w, h, ch: outCh, data: rgba };
}

function writePng({ w, h, ch, data }) {
  const stride = w * ch;
  const raw = Buffer.alloc(h * (stride + 1));
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const chunk = (type, payload) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(payload.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), payload]);
    const crcTable = writePng.crc || (writePng.crc = Array.from({ length: 256 }, (_, n) => {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      return c >>> 0;
    }));
    let crc = 0xffffffff;
    for (const byte of body) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([len, body, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = ch === 4 ? 6 : 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const src = readPng(readFileSync(SRC));
const W = src.w * 2, H = src.h * 2, ch = src.ch;
const out = { w: W, h: H, ch, data: Buffer.alloc(W * H * ch) };
// билинейно: точка центра выходного пикселя в координатах источника
for (let y = 0; y < H; y++) {
  const sy = Math.min(src.h - 1, Math.max(0, (y + 0.5) / 2 - 0.5));
  const y0 = Math.floor(sy), y1 = Math.min(src.h - 1, y0 + 1), fy = sy - y0;
  for (let x = 0; x < W; x++) {
    const sx = Math.min(src.w - 1, Math.max(0, (x + 0.5) / 2 - 0.5));
    const x0 = Math.floor(sx), x1 = Math.min(src.w - 1, x0 + 1), fx = sx - x0;
    for (let c = 0; c < ch; c++) {
      const p00 = src.data[(y0 * src.w + x0) * ch + c];
      const p10 = src.data[(y0 * src.w + x1) * ch + c];
      const p01 = src.data[(y1 * src.w + x0) * ch + c];
      const p11 = src.data[(y1 * src.w + x1) * ch + c];
      const v = p00 * (1 - fx) * (1 - fy) + p10 * fx * (1 - fy) + p01 * (1 - fx) * fy + p11 * fx * fy;
      out.data[(y * W + x) * ch + c] = Math.round(v);
    }
  }
}
const png = writePng(out);
writeFileSync(DST, png);
console.log(`${SRC} ${src.w}×${src.h} → ${DST} ${W}×${H}, ${png.length} байт`);
