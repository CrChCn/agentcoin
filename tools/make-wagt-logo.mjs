#!/usr/bin/env node
/* ============================================================
   make-wagt-logo.mjs — логотип wAGT 256×256 PNG без внешних библиотек.

   Рисует: тёмный диск, золотое кольцо, внутри стилизованная «W».
   Сглаживание — усреднение 4×4 подпикселей. PNG пишется вручную:
   zlib + CRC32, поэтому ничего ставить не нужно.

   Куда кладёт: site/assets/wagt-logo.png (по умолчанию) и, если задан
   второй аргумент, ещё одну копию — для каталога Trust Wallet.

   Примеры:
     node tools/make-wagt-logo.mjs
     node tools/make-wagt-logo.mjs site/assets/wagt-logo.png bridge/token/logo.png
   ============================================================ */
'use strict';

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const SIZE = 256;
const SS = 4; // подпикселей на сторону одного пикселя

const BG = [16, 24, 32];       // тёмная основа диска
const GOLD = [232, 185, 35];   // золото AGT
const GOLD_LIGHT = [255, 215, 94];

/* Толстые отрезки «W»: две пары диагоналей. */
const STROKES = [
  [58, 92, 98, 176],
  [98, 176, 128, 118],
  [128, 118, 158, 176],
  [158, 176, 198, 92],
];
const STROKE_HALF = 13;

function distToSegment(px, py, [x1, y1, x2, y2]) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const cx = x1 + t * dx;
  const cy = y1 + t * dy;
  return Math.hypot(px - cx, py - cy);
}

/* Цвет одной точки в координатах 0…256. Возвращает [r,g,b,a] или null. */
function sample(x, y) {
  const cx = SIZE / 2;
  const cy = SIZE / 2;
  const d = Math.hypot(x - cx, y - cy);
  if (d > 124) return null;                       // вне диска — прозрачно
  if (d > 112) {                                  // кольцо
    const k = (d - 112) / 12;
    return [...GOLD_LIGHT.map((v, i) => Math.round(GOLD[i] + (v - GOLD[i]) * (1 - k))), 255];
  }
  // диск: чуть светлее к центру
  const t = 1 - d / 112;
  const base = BG.map((v) => Math.round(v + 26 * t * t));
  for (const s of STROKES) {
    if (distToSegment(x, y, s) <= STROKE_HALF) return [...GOLD, 255];
  }
  // тонкая золотая дуга внизу — как подчёркивание «W»
  if (d > 78 && d < 82 && y > cy + 24) return [...GOLD, 200];
  return [...base, 255];
}

function render() {
  const px = Buffer.alloc(SIZE * SIZE * 4);
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const c = sample(x + (sx + 0.5) / SS, y + (sy + 0.5) / SS);
          if (!c) continue;
          r += c[0] * c[3];
          g += c[1] * c[3];
          b += c[2] * c[3];
          a += c[3];
        }
      }
      const i = (y * SIZE + x) * 4;
      if (a === 0) {
        px[i] = px[i + 1] = px[i + 2] = px[i + 3] = 0;
      } else {
        px[i] = Math.round(r / a);
        px[i + 1] = Math.round(g / a);
        px[i + 2] = Math.round(b / a);
        px[i + 3] = Math.round(a / (SS * SS));
      }
    }
  }
  return px;
}

/* --- PNG без библиотек ------------------------------------------------ */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function png(pixels) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8;   // бит на канал
  ihdr[9] = 6;   // RGBA
  const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
  for (let y = 0; y < SIZE; y++) {
    raw[y * (SIZE * 4 + 1)] = 0; // фильтр none
    pixels.copy(raw, y * (SIZE * 4 + 1) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const out = process.argv[2] || 'site/assets/wagt-logo.png';
const extra = process.argv[3] || null;
const data = png(render());
for (const file of [out, extra].filter(Boolean)) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  process.stdout.write(`${file}: ${data.length} байт, ${SIZE}×${SIZE} RGBA\n`);
}
