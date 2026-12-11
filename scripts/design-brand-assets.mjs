import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { openSync } from 'fontkit';

const directory = new URL('../packages/design-system/brand/', import.meta.url);
const transparent = { r: 0, g: 0, b: 0, alpha: 0 };

/** Generate presentation sizes from the original artwork without stretching its silhouette. */
export async function generateBrandAssets(checkOnly = false) {
  const source = await readFile(new URL('lxzh-motion-app-icon-v1.png', directory));
  const { data, info } = await sharp(source).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let left = info.width, top = info.height, right = -1, bottom = -1;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      // Ignore isolated, faint extraction noise when measuring the visible mark.
      if (data[(y * info.width + x) * info.channels + 3] < 128) continue;
      left = Math.min(left, x); top = Math.min(top, y);
      right = Math.max(right, x); bottom = Math.max(bottom, y);
    }
  }
  if (right < left) throw new Error('The brand artwork has no visible pixels.');
  left = Math.max(0, left - 4); top = Math.max(0, top - 4);
  right = Math.min(info.width - 1, right + 4); bottom = Math.min(info.height - 1, bottom + 4);
  const cropped = await sharp(source).extract({ left, top, width: right - left + 1, height: bottom - top + 1 }).png().toBuffer();
  const mark = await sharp(cropped).resize({ width: 256 }).png().toBuffer();
  const markHeight = (await sharp(mark).metadata()).height;
  const image = `data:image/png;base64,${mark.toString('base64')}`;
  const svg = (width, height, content) => `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${content}</svg>\n`;
  const inset = (size, width) => sharp(cropped).resize({ width }).extend({
    left: Math.floor((size - width) / 2), right: Math.ceil((size - width) / 2),
    top: Math.floor((size - Math.round(width * (bottom - top + 1) / (right - left + 1))) / 2),
    bottom: Math.ceil((size - Math.round(width * (bottom - top + 1) / (right - left + 1))) / 2),
    background: transparent,
  }).png().toBuffer();
  const font = openSync(fileURLToPath(new URL('../fonts/AlbertSans-VariableFont_wght.ttf', directory))).getVariation({ wght: 600 });
  const run = font.layout('LXZH Motion');
  const scale = 24 / font.unitsPerEm;
  let advance = 0;
  const letters = run.glyphs.map((glyph, i) => {
    const position = run.positions[i];
    const path = `<path d="${glyph.path.toSVG()}" transform="translate(${(48 + (advance + position.xOffset) * scale).toFixed(3)} ${(28 - position.yOffset * scale).toFixed(3)}) scale(${scale} ${-scale})"/>`;
    advance += position.xAdvance;
    return path;
  }).join('');
  const lockupWidth = Math.ceil(48 + advance * scale);
  const lockup = `<image x="0" y="${(40 - 40 * markHeight / 256) / 2}" width="40" height="${40 * markHeight / 256}" href="${image}"/><g fill="currentColor">${letters}</g>`;
  const outputs = new Map([
    ['loading-mark.svg', svg(256, markHeight, `<image width="256" height="${markHeight}" href="${image}"/>`)],
    ['favicon.svg', svg(256, 256, `<image x="8" y="${(256 - 240 * markHeight / 256) / 2}" width="240" height="${240 * markHeight / 256}" href="${image}"/>`)],
    ['openmotion-logo.svg', svg(lockupWidth, 40, `<title>LXZH Motion</title><style>:root{color:#202020}@media(prefers-color-scheme:dark){:root{color:#f2f2f2}}</style>${lockup}`)],
    ['loading-wordmark.svg', `<svg xmlns="http://www.w3.org/2000/svg" width="1705" height="291" viewBox="0 0 ${lockupWidth} 40" color="#00ff08">${lockup}</svg>\n`],
    ['app-icon.png', await inset(1024, 824)],
    ['apple-touch-icon.png', await inset(180, 164)],
    ['favicon-16.png', await inset(16, 16)],
    ['favicon-32.png', await inset(32, 30)],
  ]);
  for (const [name, output] of outputs) {
    const bytes = Buffer.from(output);
    const target = new URL(name, directory);
    if (checkOnly) {
      if (!bytes.equals(await readFile(target))) throw new Error(`${name} is stale. Run npm run design:tokens.`);
    } else await writeFile(target, bytes);
  }
}
