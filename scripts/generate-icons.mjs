import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const iconDir = resolve(packageRoot, 'icons');
const sizes = [16, 32, 48, 128];
const color = { r: 74, g: 222, b: 128, a: 255 };
const viewBoxSize = 19;
const sampleScale = 8;
const cellPositions = [0, 5, 10, 15];

await mkdir(iconDir, { recursive: true });

for (const size of sizes) {
  await writeFile(resolve(iconDir, `icon-${size}.png`), createBrandIconPng(size));
}

console.log(`Generated Effective Viewport icons (${sizes.join(', ')}px).`);

function createBrandIconPng(size) {
  const pixels = new Uint8Array(size * size * 4);
  const sampleCount = sampleScale * sampleScale;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let coveredSamples = 0;

      for (let sampleY = 0; sampleY < sampleScale; sampleY += 1) {
        for (let sampleX = 0; sampleX < sampleScale; sampleX += 1) {
          const pointX = ((x + (sampleX + 0.5) / sampleScale) / size) * viewBoxSize;
          const pointY = ((y + (sampleY + 0.5) / sampleScale) / size) * viewBoxSize;

          if (isBrandMarkPoint(pointX, pointY)) {
            coveredSamples += 1;
          }
        }
      }

      if (coveredSamples === 0) {
        continue;
      }

      const alpha = Math.round((coveredSamples / sampleCount) * color.a);
      setPixel(pixels, size, x, y, { ...color, a: alpha });
    }
  }

  return encodePng(pixels, size, size);
}

function isBrandMarkPoint(x, y) {
  for (const cellX of cellPositions) {
    if (
      isInsideRect(x, y, cellX, 5, 4, 4) ||
      isInsideRect(x, y, cellX, 10, 4, 4) ||
      isInsideOutlineCell(x, y, cellX, 0) ||
      isInsideOutlineCell(x, y, cellX, 15)
    ) {
      return true;
    }
  }

  return false;
}

function isInsideOutlineCell(x, y, cellX, cellY) {
  return isInsideRect(x, y, cellX, cellY, 4, 4) && !isInsideRect(x, y, cellX + 1, cellY + 1, 2, 2);
}

function isInsideRect(x, y, rectX, rectY, width, height) {
  return x >= rectX && x < rectX + width && y >= rectY && y < rectY + height;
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
