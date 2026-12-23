import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const iconDir = resolve(packageRoot, 'icons');
const sizes = [16, 32, 48, 128];

/** Brand emerald (#0bbb88) and obsidian tile (#0d1219) matching effectiveviewport.com. */
const BRAND_COLOR = { r: 11, g: 187, b: 136 };
const TILE_BG = { r: 13, g: 18, b: 25 };
const TILE_BORDER = { r: 255, g: 255, b: 255, a: 0.14 };
const VIEWBOX_SIZE = 16;
const CHROME_OPACITY = 0.52;
const SAMPLE_SCALE = 8;

const SHAPES = [
  // Three soft-tinted browser tabs on top
  { x: 1, y: 1, w: 4, h: 2.25, r: 0.75, opacity: CHROME_OPACITY },
  { x: 6, y: 1, w: 4, h: 2.25, r: 0.75, opacity: CHROME_OPACITY },
  { x: 11, y: 1, w: 4, h: 2.25, r: 0.75, opacity: CHROME_OPACITY },
  // Solid Effective Viewport in the middle
  { x: 1, y: 4.75, w: 14, h: 7.5, r: 1.75, opacity: 1 },
  // Slim soft-tinted OS bar at the bottom
  { x: 1, y: 13.75, w: 14, h: 1.5, r: 0.75, opacity: CHROME_OPACITY },
];

await mkdir(iconDir, { recursive: true });

for (const size of sizes) {
  const withDarkTile = size >= 128;
  await writeFile(resolve(iconDir, `icon-${size}.png`), createBrandIconPng(size, { withDarkTile }));
}

console.log(`Generated Effective Viewport icons (${sizes.join(', ')}px).`);

function createBrandIconPng(size, { withDarkTile }) {
  const pixels = new Uint8Array(size * size * 4);
  const sampleCount = SAMPLE_SCALE * SAMPLE_SCALE;

  // Store badge (128px): dark squircle tile with 10px outer margin (Chrome Web Store guidelines)
  // and mark centered cleanly inside.
  const tileMargin = size * (10 / 128);
  const tileSize = size - tileMargin * 2;
  const tileRadius = tileSize * 0.24;
  const tileBorderWidth = Math.max(1, size * (1.5 / 128));
  const markInset = withDarkTile ? tileMargin + tileSize * 0.2 : 0;
  const markSpan = size - markInset * 2;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;

      for (let sy = 0; sy < SAMPLE_SCALE; sy += 1) {
        for (let sx = 0; sx < SAMPLE_SCALE; sx += 1) {
          const px = x + (sx + 0.5) / SAMPLE_SCALE;
          const py = y + (sy + 0.5) / SAMPLE_SCALE;

          let r = 0;
          let g = 0;
          let b = 0;
          let a = 0;

          if (withDarkTile) {
            const insideTile = isInsideRoundedRect(
              px,
              py,
              tileMargin,
              tileMargin,
              tileSize,
              tileSize,
              tileRadius,
            );
            if (insideTile) {
              r = TILE_BG.r;
              g = TILE_BG.g;
              b = TILE_BG.b;
              a = 1;

              const insideInner = isInsideRoundedRect(
                px,
                py,
                tileMargin + tileBorderWidth,
                tileMargin + tileBorderWidth,
                tileSize - tileBorderWidth * 2,
                tileSize - tileBorderWidth * 2,
                Math.max(0, tileRadius - tileBorderWidth),
              );
              if (!insideInner) {
                r = r * (1 - TILE_BORDER.a) + TILE_BORDER.r * TILE_BORDER.a;
                g = g * (1 - TILE_BORDER.a) + TILE_BORDER.g * TILE_BORDER.a;
                b = b * (1 - TILE_BORDER.a) + TILE_BORDER.b * TILE_BORDER.a;
              }
            }
          }

          const vx = ((px - markInset) / markSpan) * VIEWBOX_SIZE;
          const vy = ((py - markInset) / markSpan) * VIEWBOX_SIZE;
          const markOpacity = getMarkOpacityAt(vx, vy);

          if (markOpacity > 0) {
            const outA = markOpacity + a * (1 - markOpacity);
            if (outA > 0) {
              r = (BRAND_COLOR.r * markOpacity + r * a * (1 - markOpacity)) / outA;
              g = (BRAND_COLOR.g * markOpacity + g * a * (1 - markOpacity)) / outA;
              b = (BRAND_COLOR.b * markOpacity + b * a * (1 - markOpacity)) / outA;
              a = outA;
            }
          }

          sumR += r * a;
          sumG += g * a;
          sumB += b * a;
          sumA += a;
        }
      }

      if (sumA === 0) {
        continue;
      }

      const avgA = sumA / sampleCount;
      setPixel(pixels, size, x, y, {
        r: Math.round(sumR / sumA),
        g: Math.round(sumG / sumA),
        b: Math.round(sumB / sumA),
        a: Math.round(avgA * 255),
      });
    }
  }

  return encodePng(pixels, size, size);
}

function getMarkOpacityAt(x, y) {
  if (x < 0 || x > VIEWBOX_SIZE || y < 0 || y > VIEWBOX_SIZE) {
    return 0;
  }

  for (const shape of SHAPES) {
    if (isInsideRoundedRect(x, y, shape.x, shape.y, shape.w, shape.h, shape.r)) {
      return shape.opacity;
    }
  }

  return 0;
}

function isInsideRoundedRect(px, py, rx, ry, w, h, radius) {
  if (px < rx || px > rx + w || py < ry || py > ry + h) {
    return false;
  }

  const r = Math.min(radius, w / 2, h / 2);
  if (r <= 0) {
    return true;
  }

  const innerLeft = rx + r;
  const innerRight = rx + w - r;
  const innerTop = ry + r;
  const innerBottom = ry + h - r;

  if (px >= innerLeft && px <= innerRight) {
    return true;
  }
  if (py >= innerTop && py <= innerBottom) {
    return true;
  }

  const cx = px < innerLeft ? innerLeft : innerRight;
  const cy = py < innerTop ? innerTop : innerBottom;
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy <= r * r;
}

function setPixel(pixels, size, x, y, nextColor) {
  if (x < 0 || x >= size || y < 0 || y >= size) {
    return;
  }

  const offset = (y * size + x) * 4;
  pixels[offset] = nextColor.r;
  pixels[offset + 1] = nextColor.g;
  pixels[offset + 2] = nextColor.b;
  pixels[offset + 3] = nextColor.a;
}

function encodePng(pixels, width, height) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);

  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    Buffer.from(pixels.buffer, y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    createChunk('IHDR', createIhdr(width, height)),
    createChunk('IDAT', deflateSync(raw)),
    createChunk('IEND', Buffer.alloc(0)),
  ]);
}

function createIhdr(width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return ihdr;
}

function createChunk(type, data) {
  const typeBuffer = Buffer.from(type);
  const length = Buffer.alloc(4);
  const crc = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function crc32(buffer) {
  let crc = 0xffffffff;

  for (const byte of buffer) {
    crc ^= byte;

    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }

  return (crc ^ 0xffffffff) >>> 0;
}
