// downscale.mjs <in.png> <out.png> <size> — уменьшает PNG ровно в N раз усреднением (без мыла).
import { readFileSync, writeFileSync } from 'node:fs';
import { inflateSync, deflateSync } from 'node:zlib';

const [src, dst, sizeArg] = process.argv.slice(2);
const TARGET = Number(sizeArg || 512);

function readPng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('не PNG');
  let pos = 8, w = 0, h = 0, depth = 0, ctype = 0, inter = 0;
  const idat = [];
  let plte = null, trns = null;
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; ctype = data[9]; inter = data[12]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'PLTE') plte = Buffer.from(data);
    else if (type === 'tRNS') trns = Buffer.from(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (depth !== 8 || inter !== 0) throw new Error(`depth=${depth} inter=${inter}`);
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
      const a = x >= ch ? cur[x - ch] : 0, b = prev[x], c = x >= ch ? prev[x - ch] : 0;
      let v = line[x];
      if (ft === 1) v += a; else if (ft === 2) v += b; else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[x] = v & 0xff;
    }
  }
  if (ctype !== 3) return { w, h, ch, data: out };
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
  for (let y = 0; y < h; y++) { raw[y * (stride + 1)] = 0; data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride); }
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const chunk = (type, payload) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(payload.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), payload]);
    let crc = 0xffffffff;
    for (const byte of body) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([len, body, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = ch === 4 ? 6 : 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const img = readPng(readFileSync(src));
if (img.w % TARGET !== 0) throw new Error(`${img.w} не делится на ${TARGET}`);
const f = img.w / TARGET;
const out = { w: TARGET, h: TARGET, ch: img.ch, data: Buffer.alloc(TARGET * TARGET * img.ch) };
for (let y = 0; y < TARGET; y++) {
  for (let x = 0; x < TARGET; x++) {
    for (let c = 0; c < img.ch; c++) {
      let sum = 0, n = 0;
      for (let yy = 0; yy < f; yy++) for (let xx = 0; xx < f; xx++) {
        sum += img.data[((y * f + yy) * img.w + (x * f + xx)) * img.ch + c]; n++;
      }
      out.data[(y * TARGET + x) * img.ch + c] = Math.round(sum / n);
    }
  }
}
writeFileSync(dst, writePng(out));
console.log(`${src} ${img.w}×${img.h} → ${dst} ${TARGET}×${TARGET}`);
