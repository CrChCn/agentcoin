#!/usr/bin/env node
// Генератор иконки Agentcoin Gateway (единый стиль /gateway: тёмный фон, мятный портал, золотая галочка).
// Без зависимостей: SDF-рендер RGBA → PNG через zlib. Также пишет векторный SVG-мастер.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'site', 'assets');

const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
const lerp = (a, b, t) => a + (b - a) * t;
const mix = (c1, c2, t) => [Math.round(lerp(c1[0], c2[0], t)), Math.round(lerp(c1[1], c2[1], t)), Math.round(lerp(c1[2], c2[2], t))];

// SDF: скруглённый квадрат
function sdRoundRect(x, y, cx, cy, hx, hy, r) {
  const qx = Math.abs(x - cx) - (hx - r);
  const qy = Math.abs(y - cy) - (hy - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}
// SDF: отрезок с круглыми концами (капсула)
function sdSegment(x, y, ax, ay, bx, by) {
  const px = x - ax, py = y - ay;
  const bxv = bx - ax, byv = by - ay;
  const h = clamp((px * bxv + py * byv) / (bxv * bxv + byv * byv));
  return Math.hypot(px - bxv * h, py - byv * h);
}
// SDF: контур арки-портала (полукруг сверху + две стойки)
function sdArchCenter(x, y) {
  const legL = sdSegment(x, y, 156, 250, 156, 344);
  const legR = sdSegment(x, y, 356, 250, 356, 344);
  let arc = 1e9;
  if (y <= 250) arc = Math.abs(Math.hypot(x - 256, y - 250) - 100);
  return Math.min(legL, legR, arc);
}
// SDF: галочка внутри арки
function sdCheckCenter(x, y) {
  const a = sdSegment(x, y, 214, 262, 244, 294);
  const b = sdSegment(x, y, 244, 294, 300, 232);
  return Math.min(a, b);
}

const ARCH_HALF = 24;
const CHECK_HALF = 19;
const BG_A = [18, 33, 61];     // #12213d
const BG_B = [7, 11, 20];      // #070b14
const MINT_A = [143, 247, 220]; // #8ff7dc
const MINT_B = [53, 201, 162];  // #35c9a2
const GOLD_A = [255, 232, 174]; // #ffe8ae
const GOLD_B = [240, 176, 60];  // #f0b03c

function render(S) {
  const ss = S <= 192 ? 4 : 2; // суперсэмплинг для гладких краёв
  const N = S * ss;
  const buf = Buffer.alloc(S * S * 4);
  const acc = new Float64Array(S * S * 4);

  const px = 512 / N; // размер сэмпла в координатах 512×512
  for (let sy = 0; sy < N; sy++) {
    const y = ((sy + 0.5) / N) * 512;
    for (let sx = 0; sx < N; sx++) {
      const x = ((sx + 0.5) / N) * 512;
      const dTile = sdRoundRect(x, y, 256, 256, 256, 256, 116);
      const tileA = clamp(0.5 - dTile / px);
      if (tileA <= 0) continue;

      // Фон: диагональный градиент + мягкое мятное свечение
      const t = clamp((x + y) / 1024);
      let c = mix(BG_A, BG_B, t);
      const g = Math.exp(-((x - 256) ** 2 + (y - 225) ** 2) / (2 * 150 ** 2));
      const glow = 0.16 * g;
      c = [c[0] + (99 - c[0]) * glow, c[1] + (230 - c[1]) * glow, c[2] + (190 - c[2]) * glow];
      const ga = Math.exp(-((x - 250) ** 2 + (y - 270) ** 2) / (2 * 95 ** 2));
      const glow2 = 0.07 * ga;
      c = [c[0] + (255 - c[0]) * glow2, c[1] + (202 - c[1]) * glow2, c[2] + (107 - c[2]) * glow2];

      // Тонкая внутренняя рамка
      const border = clamp(0.5 - (Math.abs(dTile + 2.5) - 1.25) / px);
      if (border > 0) {
        c = [c[0] + (180 - c[0]) * 0.16 * border, c[1] + (210 - c[1]) * 0.16 * border, c[2] + (255 - c[2]) * 0.16 * border];
      }

      // Арка-портал: мятный градиент
      const dArch = sdArchCenter(x, y) - ARCH_HALF;
      const archA = clamp(0.5 - dArch / px);
      if (archA > 0) {
        const ta = clamp(((x - 132) + (y - 126)) / 620);
        const mc = mix(MINT_A, MINT_B, ta);
        // лёгкий блик по верхней кромке
        const hl = clamp(1 - Math.abs(dArch + 8) / 14) * 0.10;
        const rc = [lerp(mc[0], 255, hl), lerp(mc[1], 255, hl), lerp(mc[2], 255, hl)];
        c = [lerp(c[0], rc[0], archA), lerp(c[1], rc[1], archA), lerp(c[2], rc[2], archA)];
      }

      // Галочка: золотой градиент
      const dCheck = sdCheckCenter(x, y) - CHECK_HALF;
      const checkA = clamp(0.5 - dCheck / px);
      if (checkA > 0) {
        const tc = clamp((y - 210) / 100);
        const gc = mix(GOLD_A, GOLD_B, tc);
        c = [lerp(c[0], gc[0], checkA), lerp(c[1], gc[1], checkA), lerp(c[2], gc[2], checkA)];
      }

      const a = tileA;
      const ox = Math.floor(sx / ss), oy = Math.floor(sy / ss);
      const i = (oy * S + ox) * 4;
      acc[i] += c[0] * a; acc[i + 1] += c[1] * a; acc[i + 2] += c[2] * a; acc[i + 3] += a * 255;
    }
  }

  const div = ss * ss;
  for (let i = 0; i < S * S; i++) {
    const j = i * 4;
    const alphaSum = acc[j + 3];
    if (alphaSum > 0) {
      // усредняем цвет по покрытию, альфу — по площади
      buf[j] = Math.round(clamp(acc[j] / alphaSum * 255, 0, 255));
      buf[j + 1] = Math.round(clamp(acc[j + 1] / alphaSum * 255, 0, 255));
      buf[j + 2] = Math.round(clamp(acc[j + 2] / alphaSum * 255, 0, 255));
      buf[j + 3] = Math.round(clamp(alphaSum / div, 0, 255));
    }
  }
  return buf;
}

// PNG-энкодер
function encodePng(S, rgba) {
  const raw = Buffer.alloc((S * 4 + 1) * S);
  for (let y = 0; y < S; y++) {
    raw[y * (S * 4 + 1)] = 0;
    rgba.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4);
  }
  const crcTable = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c;
  }
  const crc = (b) => { let c = -1; for (const v of b) c = crcTable[(c ^ v) & 255] ^ (c >>> 8); return ~c; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(body) >>> 0);
    return Buffer.concat([len, body, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, {level: 9})),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" role="img" aria-label="Agentcoin Gateway">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#12213d"/><stop offset="1" stop-color="#070b14"/>
    </linearGradient>
    <radialGradient id="glowMint" cx="50%" cy="44%" r="48%">
      <stop offset="0" stop-color="#63e6be" stop-opacity=".18"/><stop offset="1" stop-color="#63e6be" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="glowGold" cx="49%" cy="53%" r="32%">
      <stop offset="0" stop-color="#ffca6b" stop-opacity=".08"/><stop offset="1" stop-color="#ffca6b" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="mint" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#8ff7dc"/><stop offset="1" stop-color="#35c9a2"/>
    </linearGradient>
    <linearGradient id="gold" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffe8ae"/><stop offset="1" stop-color="#f0b03c"/>
    </linearGradient>
    <clipPath id="tile"><rect width="512" height="512" rx="116"/></clipPath>
  </defs>
  <g clip-path="url(#tile)">
    <rect width="512" height="512" fill="url(#bg)"/>
    <circle cx="256" cy="225" r="230" fill="url(#glowMint)"/>
    <circle cx="250" cy="270" r="150" fill="url(#glowGold)"/>
    <path d="M156 344V250a100 100 0 0 1 200 0v94" fill="none" stroke="url(#mint)" stroke-width="48" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M214 262l30 32 56-62" fill="none" stroke="url(#gold)" stroke-width="38" stroke-linecap="round" stroke-linejoin="round"/>
    <rect x="2.5" y="2.5" width="507" height="507" rx="113.5" fill="none" stroke="#b4d2ff" stroke-opacity=".16" stroke-width="2.5"/>
  </g>
</svg>
`;

fs.mkdirSync(outDir, {recursive: true});
fs.writeFileSync(path.join(outDir, 'agentcoin-gateway-icon.svg'), svg);

const sizes = [
  [512, 'agentcoin-gateway-icon.png'],
  [180, 'agentcoin-gateway-icon-180.png'],
  [64, 'agentcoin-gateway-icon-64.png'],
  [32, 'agentcoin-gateway-icon-32.png'],
  [16, 'agentcoin-gateway-icon-16.png'],
];
for (const [size, name] of sizes) {
  const png = encodePng(size, render(size));
  fs.writeFileSync(path.join(outDir, name), png);
  console.log(`${name}: ${size}x${size}, ${png.length} bytes`);
}
console.log('svg: agentcoin-gateway-icon.svg');
