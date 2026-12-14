// make-listing-images.mjs — картинки для заявок на листинг.
// Из site/assets/wagt-logo-512.png делает:
//   1) site/assets/wagt-logo-200.png — 200×200, прозрачный фон (просит CoinGecko);
//   2) site/assets/wagt-banner-1360x430.png — баннер 1360×430, тёмный фон и золотое свечение.
// Без внешних библиотек: свой разбор и запись PNG, усреднение с весами по площади.
import { readFileSync, writeFileSync } from 'node:fs';
import { inflateSync, deflateSync } from 'node:zlib';

function readPng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('не PNG');
  let pos = 8, w = 0, h = 0, depth = 0, ctype = 0, inter = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; ctype = data[9]; inter = data[12]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (depth !== 8 || inter !== 0) throw new Error(`depth=${depth} inter=${inter}`);
  if (ctype !== 6 && ctype !== 2) throw new Error(`ожидался RGB или RGBA, ctype=${ctype}`);
  const ch = ctype === 6 ? 4 : 3;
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
  return { w, h, ch, data: out };
}

function writePng({ w, h, ch, data }, dst) {
  const stride = w * ch;
  const raw = Buffer.alloc(h * (stride + 1));
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0;
    data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const chunk = (type, payload) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(payload.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), payload]);
    let crc = 0xffffffff;
    for (const byte of body) crc = table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([len, body, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = ch === 4 ? 6 : 2;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  writeFileSync(dst, png);
  return png.length;
}

// Усреднение с весами по площади: каждый исходный пиксель входит пропорционально перекрытию.
function resample(img, tw, th, keepAlpha) {
  const ch = keepAlpha ? 4 : img.ch;
  const out = Buffer.alloc(tw * th * ch);
  const sx = img.w / tw, sy = img.h / th;
  for (let y = 0; y < th; y++) {
    const y0 = y * sy, y1 = y0 + sy;
    for (let x = 0; x < tw; x++) {
      const x0 = x * sx, x1 = x0 + sx;
      let r = 0, g = 0, b = 0, a = 0, wsum = 0;
      for (let yy = Math.floor(y0); yy < Math.ceil(y1); yy++) {
        const wy = Math.min(y1, yy + 1) - Math.max(y0, yy);
        if (wy <= 0) continue;
        for (let xx = Math.floor(x0); xx < Math.ceil(x1); xx++) {
          const wx = Math.min(x1, xx + 1) - Math.max(x0, xx);
          if (wx <= 0) continue;
          const wgt = wx * wy;
          const i = (yy * img.w + xx) * img.ch;
          const al = img.ch === 4 ? img.data[i + 3] / 255 : 1;
          r += img.data[i] * al * wgt;
          g += img.data[i + 1] * al * wgt;
          b += img.data[i + 2] * al * wgt;
          a += al * wgt;
          wsum += wgt;
        }
      }
      const o = (y * tw + x) * ch;
      const alpha = wsum ? a / wsum : 0;
      out[o] = alpha > 0 ? Math.round(r / a) : 0;
      out[o + 1] = alpha > 0 ? Math.round(g / a) : 0;
      out[o + 2] = alpha > 0 ? Math.round(b / a) : 0;
      if (ch === 4) out[o + 3] = Math.round(alpha * 255);
    }
  }
  return { w: tw, h: th, ch, data: out };
}

const src = readPng(readFileSync('site/assets/wagt-logo-512.png'));

// 1) иконка 200×200 с прозрачным фоном
const icon = resample(src, 200, 200, true);
const iconBytes = writePng(icon, 'site/assets/wagt-logo-200.png');
console.log(`wagt-logo-200.png 200×200 RGBA, ${(iconBytes / 1024).toFixed(0)} КБ`);

// 2) баннер 1360×430: тёмный фон, золотое свечение за монетой
const W = 1360, H = 430;
const bg = Buffer.alloc(W * H * 3);
const cx = W / 2, cy = H / 2;
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const t = y / (H - 1);
    let r = Math.round(10 + 6 * t), g = Math.round(13 + 7 * t), b = Math.round(18 + 9 * t);
    const d = Math.hypot((x - cx) / 520, (y - cy) / 300);
    const glow = Math.max(0, 1 - d) ** 2.2;
    r = Math.round(r + 34 * glow);
    g = Math.round(g + 26 * glow);
    b = Math.round(b + 8 * glow);
    const i = (y * W + x) * 3;
    bg[i] = r; bg[i + 1] = g; bg[i + 2] = b;
  }
}
const banner = { w: W, h: H, ch: 3, data: bg };
const SIZE = 300;
const mark = resample(src, SIZE, SIZE, true);
const ox = Math.round((W - SIZE) / 2), oy = Math.round((H - SIZE) / 2);
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    const s = (y * SIZE + x) * 4;
    const al = mark.data[s + 3] / 255;
    if (al === 0) continue;
    const d = ((oy + y) * W + (ox + x)) * 3;
    banner.data[d] = Math.round(mark.data[s] * al + banner.data[d] * (1 - al));
    banner.data[d + 1] = Math.round(mark.data[s + 1] * al + banner.data[d + 1] * (1 - al));
    banner.data[d + 2] = Math.round(mark.data[s + 2] * al + banner.data[d + 2] * (1 - al));
  }
}
const bannerBytes = writePng(banner, 'site/assets/wagt-banner-1360x430.png');
console.log(`wagt-banner-1360x430.png ${W}×${H} RGB, ${(bannerBytes / 1024).toFixed(0)} КБ`);
