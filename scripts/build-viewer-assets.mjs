#!/usr/bin/env node
/**
 * 一次性/可复现资产提取与图集生成脚本：
 * 1) 若尚未提取，则从 prismarine-viewer 提取 1.12.2 & 1.16.4 的 blocks/items 图标到 packages/engine/assets/textures/
 * 2) 从 packages/engine/assets/textures/1.12.2/blocks/*.png 生成极致轻量的 256x256（8x8/格，32x32 槽位）WebGL 图集
 *    → packages/ui/public/viewer/atlas-1.12.2.png
 *    → packages/engine/src/viewer/atlasIndex.generated.ts
 */
import fs from "fs";
import path from "path";
import zlib from "zlib";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const ENGINE_TEX_ROOT = path.join(ROOT, "packages/engine/assets/textures");
const UI_ATLAS_OUT = path.join(ROOT, "packages/ui/public/viewer/atlas-1.12.2.png");
const ENGINE_INDEX_OUT = path.join(ROOT, "packages/engine/src/viewer/atlasIndex.generated.ts");

// ===== 1. 拷贝 1.12.2 与 1.16.4 的 blocks/items 图标（仅需跑一次，已有则跳过） =====
function copyDirPngs(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  let count = 0;
  for (const ent of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".png")) continue;
    fs.copyFileSync(path.join(srcDir, ent.name), path.join(dstDir, ent.name));
    count++;
  }
  return count;
}

const pvTexRoot = path.join(ROOT, "packages/engine/node_modules/prismarine-viewer/public/textures");
for (const ver of ["1.12.2", "1.16.4"]) {
  for (const sub of ["blocks", "items"]) {
    const dst = path.join(ENGINE_TEX_ROOT, ver, sub);
    if (fs.existsSync(dst) && fs.readdirSync(dst).length > 50) continue;
    const src = path.join(pvTexRoot, ver, sub);
    if (!fs.existsSync(src)) {
      throw new Error(`找不到源贴图目录: ${src}`);
    }
    const n = copyDirPngs(src, dst);
    console.log(`[assets] 提取 ${ver}/${sub}: ${n} 张 PNG`);
  }
}

// ===== 2. 纯 Node PNG 解码与编码（支持 RGBA / RGB / Gray / GrayAlpha / Indexed） =====
function decodePngRgba(buf) {
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idats = [];
  let palette = null;
  let trns = null;

  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "PLTE") {
      palette = data;
    } else if (type === "tRNS") {
      trns = data;
    } else if (type === "IDAT") {
      idats.push(data);
    } else if (type === "IEND") {
      break;
    }
  }

  if (bitDepth !== 8 && !(colorType === 3 && (bitDepth === 4 || bitDepth === 2 || bitDepth === 1))) {
    throw new Error(`Unsupported PNG bitDepth=${bitDepth} colorType=${colorType}`);
  }

  const raw = zlib.inflateSync(Buffer.concat(idats));
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8));
  const stride = Math.ceil((width * channels * bitDepth) / 8);
  const recon = Buffer.alloc(height * stride);

  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
  };

  let src = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[src++];
    const rowOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const xVal = raw[src++];
      const a = x >= bpp ? recon[rowOff + x - bpp] : 0;
      const b = y > 0 ? recon[rowOff - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[rowOff - stride + x - bpp] : 0;
      let v = xVal;
      if (f === 1) v = (xVal + a) & 255;
      else if (f === 2) v = (xVal + b) & 255;
      else if (f === 3) v = (xVal + ((a + b) >> 1)) & 255;
      else if (f === 4) v = (xVal + paeth(a, b, c)) & 255;
      recon[rowOff + x] = v;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const oi = (y * width + x) * 4;
      if (colorType === 6) {
        const si = y * stride + x * 4;
        rgba[oi] = recon[si];
        rgba[oi + 1] = recon[si + 1];
        rgba[oi + 2] = recon[si + 2];
        rgba[oi + 3] = recon[si + 3];
      } else if (colorType === 2) {
        const si = y * stride + x * 3;
        rgba[oi] = recon[si];
        rgba[oi + 1] = recon[si + 1];
        rgba[oi + 2] = recon[si + 2];
        rgba[oi + 3] = 255;
      } else if (colorType === 4) {
        const si = y * stride + x * 2;
        rgba[oi] = rgba[oi + 1] = rgba[oi + 2] = recon[si];
        rgba[oi + 3] = recon[si + 1];
      } else if (colorType === 0) {
        const g = recon[y * stride + x];
        rgba[oi] = rgba[oi + 1] = rgba[oi + 2] = g;
        rgba[oi + 3] = 255;
      } else if (colorType === 3) {
        let idx = 0;
        if (bitDepth === 8) idx = recon[y * stride + x];
        else if (bitDepth === 4) {
          const byte = recon[y * stride + (x >> 1)];
          idx = (x & 1) === 0 ? (byte >> 4) & 0xf : byte & 0xf;
        } else if (bitDepth === 2) {
          const byte = recon[y * stride + (x >> 2)];
          idx = (byte >> (6 - (x & 3) * 2)) & 0x3;
        } else if (bitDepth === 1) {
          const byte = recon[y * stride + (x >> 3)];
          idx = (byte >> (7 - (x & 7))) & 1;
        }
        rgba[oi] = palette[idx * 3];
        rgba[oi + 1] = palette[idx * 3 + 1];
        rgba[oi + 2] = palette[idx * 3 + 2];
        rgba[oi + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }
  }
  return { width, height, rgba };
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 4, "ascii");
  const body = Buffer.concat([head.subarray(4), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([head, data, crc]);
}

function encodePngRgba(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y++) {
    const outRow = y * (1 + stride);
    raw[outRow] = 1; // Sub filter
    for (let x = 0; x < stride; x++) {
      const cur = rgba[y * stride + x];
      const left = x >= 4 ? rgba[y * stride + x - 4] : 0;
      raw[outRow + 1 + x] = (cur - left) & 255;
    }
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", idat),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

// 将任意 NxM（多帧动画取前 NxN 方形帧）缩放到 8x8 像素写入目标图集
function blitTile8x8(srcImg, atlasRgba, atlasW, tileIdx) {
  const col = tileIdx & 31;
  const row = tileIdx >> 5;
  const dstX0 = col * 8;
  const dstY0 = row * 8;
  const frameSize = Math.min(srcImg.width, srcImg.height);
  const scale = frameSize / 8;

  for (let ty = 0; ty < 8; ty++) {
    for (let tx = 0; tx < 8; tx++) {
      const sx0 = Math.floor(tx * scale);
      const sx1 = Math.max(sx0 + 1, Math.floor((tx + 1) * scale));
      const sy0 = Math.floor(ty * scale);
      const sy1 = Math.max(sy0 + 1, Math.floor((ty + 1) * scale));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let wsum = 0;
      let cnt = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        for (let sx = sx0; sx < sx1; sx++) {
          const si = (sy * srcImg.width + sx) * 4;
          const al = srcImg.rgba[si + 3];
          a += al;
          cnt++;
          if (al > 0) {
            r += srcImg.rgba[si] * al;
            g += srcImg.rgba[si + 1] * al;
            b += srcImg.rgba[si + 2] * al;
            wsum += al;
          }
        }
      }
      const oi = ((dstY0 + ty) * atlasW + (dstX0 + tx)) * 4;
      const avgA = Math.round(a / Math.max(1, cnt));
      // 保留半透明（如水/冰/染色玻璃），对接近全透/全不透的做干净阈值避免毛边
      atlasRgba[oi + 3] = avgA < 24 ? 0 : avgA > 232 ? 255 : avgA;
      if (wsum > 0) {
        atlasRgba[oi] = Math.round(r / wsum);
        atlasRgba[oi + 1] = Math.round(g / wsum);
        atlasRgba[oi + 2] = Math.round(b / wsum);
      }
    }
  }
}

// ===== 3. 拼装 256x256 极简 1.12.2 图集（32x32 格，每格 8x8 像素） =====
const blocksDir = path.join(ENGINE_TEX_ROOT, "1.12.2/blocks");
const files = fs
  .readdirSync(blocksDir)
  .filter((f) => f.endsWith(".png"))
  .filter((f) => !f.startsWith("destroy_stage_") && !f.startsWith("debug"))
  .sort();

const ATLAS_SIZE = 256;
const atlasRgba = new Uint8Array(ATLAS_SIZE * ATLAS_SIZE * 4);
const tileIndex = {};

// 0 号槽：兜底纯白/浅灰砖块（无贴图命中时的安全底纹，也方便纯色染色方块）
for (let y = 0; y < 8; y++) {
  for (let x = 0; x < 8; x++) {
    const oi = (y * ATLAS_SIZE + x) * 4;
    const edge = x === 0 || y === 0 ? 225 : x === 7 || y === 7 ? 205 : 235;
    atlasRgba[oi] = edge;
    atlasRgba[oi + 1] = edge;
    atlasRgba[oi + 2] = edge;
    atlasRgba[oi + 3] = 255;
  }
}
tileIndex.__solid = 0;

let nextIdx = 1;
let skipped = 0;
for (const file of files) {
  if (nextIdx >= 1024) break;
  const name = file.slice(0, -4);
  try {
    const img = decodePngRgba(fs.readFileSync(path.join(blocksDir, file)));
    blitTile8x8(img, atlasRgba, ATLAS_SIZE, nextIdx);
    tileIndex[name] = nextIdx++;
  } catch (e) {
    skipped++;
    console.warn(`[atlas] 跳过 ${file}: ${e.message}`);
  }
}

// 额外添加 1 个精致箱子槽（1.12.2 blocks 目录没有单独箱子贴图，手绘 8x8 经典橡木箱子纹理）
const chestIdx = nextIdx++;
{
  const col = chestIdx & 31;
  const row = chestIdx >> 5;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const oi = ((row * 8 + y) * ATLAS_SIZE + (col * 8 + x)) * 4;
      const border = x === 0 || x === 7 || y === 0 || y === 7 || y === 2;
      const latch = (x === 3 || x === 4) && (y === 2 || y === 3);
      if (latch) {
        atlasRgba[oi] = 225;
        atlasRgba[oi + 1] = 225;
        atlasRgba[oi + 2] = 230;
      } else if (border) {
        atlasRgba[oi] = 92;
        atlasRgba[oi + 1] = 62;
        atlasRgba[oi + 2] = 28;
      } else {
        atlasRgba[oi] = 172;
        atlasRgba[oi + 1] = 122;
        atlasRgba[oi + 2] = 52;
      }
      atlasRgba[oi + 3] = 255;
    }
  }
  tileIndex.__chest = chestIdx;
}

fs.mkdirSync(path.dirname(UI_ATLAS_OUT), { recursive: true });
const pngBuf = encodePngRgba(ATLAS_SIZE, ATLAS_SIZE, atlasRgba);
fs.writeFileSync(UI_ATLAS_OUT, pngBuf);

fs.mkdirSync(path.dirname(ENGINE_INDEX_OUT), { recursive: true });
const tsLines = [
  "// 由 scripts/build-viewer-assets.mjs 自动生成：1.12.2 降采样图集（256x256，32x32 槽，每格 8x8 像素）",
  "export const ATLAS_GRID = 32;",
  `export const ATLAS_TILES: Record<string, number> = ${JSON.stringify(tileIndex)};`,
  "",
];
fs.writeFileSync(ENGINE_INDEX_OUT, tsLines.join("\n"), "utf8");

console.log(
  `[atlas] 生成完成: ${UI_ATLAS_OUT} (${(pngBuf.length / 1024).toFixed(1)} KB, ${nextIdx} 槽, 跳过 ${skipped})`,
);
