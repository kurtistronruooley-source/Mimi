// Deterministic TC wordmark; no remote artwork or image dependencies.
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
const size = 1024;
const pixels = Buffer.alloc((size * 4 + 1) * size);
const glyphs = ['11111001000010000100001000010000100','01110100011000010000100001000101110'];
for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
  const dx = Math.max(Math.abs(x - 511.5) - 294, 0), dy = Math.max(Math.abs(y - 511.5) - 294, 0);
  const alpha = Math.max(0, Math.min(1, 118 - Math.hypot(dx, dy)));
  if (!alpha) continue;
  let color = [25, 44, 62];
  const gx = Math.floor((x - 228) / 52), gy = Math.floor((y - 306) / 52);
  if (gy >= 0 && gy < 7 && gx >= 0 && gx < 11 && gx !== 5 &&
      glyphs[gx < 5 ? 0 : 1][gy * 5 + (gx < 5 ? gx : gx - 6)] === '1') color = [255, 255, 255];
  if (y >= 728 && y < 756 && x >= 228 && x < 800) color = x < 514 ? [79, 209, 197] : [255, 213, 79];
  const i = y * (size * 4 + 1) + 1 + x * 4;
  pixels[i] = color[0]; pixels[i+1] = color[1]; pixels[i+2] = color[2]; pixels[i+3] = Math.round(alpha * 255);
}
function crc32(bytes) { let crc = -1; for (const byte of bytes) { crc ^= byte; for (let n=0;n<8;n++) crc=(crc>>>1)^((crc&1)?0xedb88320:0); } return (crc ^ -1) >>> 0; }
function chunk(type, data) { const head=Buffer.from(type), len=Buffer.alloc(4), crc=Buffer.alloc(4); len.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(Buffer.concat([head,data]))); return Buffer.concat([len,head,data,crc]); }
const ihdr=Buffer.alloc(13); ihdr.writeUInt32BE(size,0); ihdr.writeUInt32BE(size,4); ihdr[8]=8; ihdr[9]=6;
writeFileSync('src-tauri/icons/app-icon-source.png', Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',ihdr),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]));
