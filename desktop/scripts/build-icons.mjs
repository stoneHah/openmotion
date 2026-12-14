import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopDir, '..');
const buildDir = path.join(desktopDir, 'build');

/** Keep the original colored silhouette and transparent canvas on every platform. */
export function buildAppIconSvg(sourcePngPath) {
  const image = readFileSync(sourcePngPath).toString('base64');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024"><image width="1024" height="1024" href="data:image/png;base64,${image}"/></svg>\n`;
}

function readPngWidth(pngBuffer) {
  // PNG signature (8 bytes) + IHDR length (4) + "IHDR" (4) + width (4, big-endian).
  if (pngBuffer.length >= 24 && pngBuffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return pngBuffer.readUInt32BE(16);
  }
  return null;
}

function resolveSharpEntry() {
  for (const baseDir of [repoRoot, desktopDir]) {
    const pkgPath = path.join(baseDir, 'node_modules', 'sharp', 'package.json');
    if (!existsSync(pkgPath)) continue;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      const mainRel = typeof pkg.main === 'string' && pkg.main.trim() ? pkg.main.trim() : 'lib/index.js';
      const entryPath = path.join(path.dirname(pkgPath), mainRel);
      if (existsSync(entryPath)) return entryPath;
    } catch {
      // Ignore unreadable package metadata and continue searching.
    }
  }
  return null;
}

export function rasterizeTargetsViaSharp(inputPath, targets) {
  const sharpEntry = resolveSharpEntry();
  if (!sharpEntry || !existsSync(inputPath) || !Array.isArray(targets) || targets.length === 0) {
    return false;
  }

  const script = `
import { pathToFileURL } from 'node:url';
const [sharpEntry, inputPath, targetsJson] = process.argv.slice(1);
const mod = await import(pathToFileURL(sharpEntry).href);
const sharp = mod.default || mod;
const targets = JSON.parse(targetsJson);
await Promise.all(
  targets.map(({ size, outPath }) =>
    sharp(inputPath)
      .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toFile(outPath),
  ),
);
`;
  const res = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', script, '--', sharpEntry, inputPath, JSON.stringify(targets)],
    { stdio: 'pipe', timeout: 30_000 },
  );
  return res.status === 0 && targets.every(t => existsSync(t.outPath));
}

export function rasterizeTargetsViaImageMagick(inputPath, targets) {
  if (!existsSync(inputPath) || !Array.isArray(targets) || targets.length === 0) {
    return false;
  }
  const probe = spawnSync('magick', ['-version'], { stdio: 'pipe', timeout: 5_000 });
  if (probe.status !== 0) return false;

  for (const target of targets) {
    const res = spawnSync(
      'magick',
      ['-background', 'none', inputPath, '-resize', `${target.size}x${target.size}`, `png32:${target.outPath}`],
      { stdio: 'pipe', timeout: 20_000 },
    );
    if (res.status !== 0 || !existsSync(target.outPath)) {
      return false;
    }
  }
  return true;
}

export function rasterizePngTargetsViaPowerShell(inputPngPath, targets) {
  if (process.platform !== 'win32' || !existsSync(inputPngPath) || !Array.isArray(targets) || targets.length === 0) {
    return false;
  }
  const psScript = `
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Image]::FromFile($env:OM_ICON_SRC)
try {
  $targets = $env:OM_ICON_TARGETS | ConvertFrom-Json
  foreach ($t in $targets) {
    $size = [int]$t.size
    $bmp = New-Object System.Drawing.Bitmap($size, $size)
    try {
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      try {
        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
        $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g.Clear([System.Drawing.Color]::Transparent)
        $g.DrawImage($src, 0, 0, $size, $size)
      } finally {
        $g.Dispose()
      }
      $bmp.Save($t.outPath, [System.Drawing.Imaging.ImageFormat]::Png)
    } finally {
      $bmp.Dispose()
    }
  }
} finally {
  $src.Dispose()
}
`;
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    env: {
      ...process.env,
      OM_ICON_SRC: inputPngPath,
      OM_ICON_TARGETS: JSON.stringify(targets),
    },
    stdio: 'pipe',
    timeout: 30_000,
  });
  return res.status === 0 && targets.every(t => existsSync(t.outPath));
}

function rasterizeSvgTargetsViaElectron(svgPath, targets) {
  const electronBin = resolveElectronBinary();
  if (!electronBin || !Array.isArray(targets) || targets.length === 0) return false;

  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'om-icon-render-'));
  try {
    const svgBase64 = readFileSync(svgPath).toString('base64');
    const runnerPath = path.join(tempDir, 'render-icon.cjs');
    const runnerSource = `
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
app.commandLine.appendSwitch('headless');
app.dock?.hide?.();
app.whenReady().then(async () => {
  try {
    const win = new BrowserWindow({
      width: 128,
      height: 128,
      show: false,
      transparent: true,
      webPreferences: { offscreen: true, contextIsolation: true },
    });
    const html = \`<!doctype html><html><body style="margin:0;background:transparent">
      <script>
        window.__renderSvgSizes = async (b64, sizes) => {
          const img = new Image();
          img.src = 'data:image/svg+xml;base64,' + b64;
          await img.decode();
          const out = {};
          for (const size of sizes) {
            const canvas = document.createElement('canvas');
            canvas.width = size;
            canvas.height = size;
            const ctx = canvas.getContext('2d');
            ctx.clearRect(0, 0, size, size);
            ctx.drawImage(img, 0, 0, size, size);
            out[String(size)] = canvas.toDataURL('image/png');
          }
          return out;
        };
      </script></body></html>\`;
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    const targets = ${JSON.stringify(targets)};
    const sizes = [...new Set(targets.map(t => t.size))];
    const rendered = await win.webContents.executeJavaScript(
      'window.__renderSvgSizes(' + JSON.stringify(${JSON.stringify(svgBase64)}) + ', ' + JSON.stringify(sizes) + ')'
    );
    for (const target of targets) {
      const dataUrl = rendered[String(target.size)];
      if (!dataUrl) throw new Error('Missing rendered frame for size ' + target.size);
      const pngBase64 = dataUrl.replace(/^data:image\\/png;base64,/, '');
      fs.writeFileSync(target.outPath, Buffer.from(pngBase64, 'base64'));
    }
    win.destroy();
    app.exit(0);
  } catch (err) {
    console.error(err);
    app.exit(1);
  }
});
`;
    writeFileSync(runnerPath, runnerSource, 'utf8');
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const res = spawnSync(electronBin, [runnerPath], { env, stdio: 'pipe', timeout: 25_000 });
    return res.status === 0 && targets.every(t => existsSync(t.outPath));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function packPngFramesAsIco(frames) {
  const count = frames.length;
  const headerSize = 6;
  const entrySize = 16;
  let offset = headerSize + count * entrySize;
  const directory = [];
  for (const frame of frames) {
    const entry = Buffer.alloc(entrySize);
    entry.writeUInt8(frame.size >= 256 ? 0 : frame.size, 0);
    entry.writeUInt8(frame.size >= 256 ? 0 : frame.size, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(frame.data.length, 8);
    entry.writeUInt32LE(offset, 12);
    directory.push(entry);
    offset += frame.data.length;
  }
  const header = Buffer.alloc(headerSize);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);
  return Buffer.concat([header, ...directory, ...frames.map(f => f.data)]);
}

const ICO_SIZES = [16, 32, 48, 64, 128, 256];

function buildIcnsAndIcoFromPng(masterPngPath, outDir, { preRenderedIcoFrames = null, fallbackPngPath = null } = {}) {
  const icnsPath = path.join(outDir, 'icon.icns');
  const icoPath = path.join(outDir, 'icon.ico');
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'om-icon-pack-'));

  try {
    if (process.platform === 'darwin') {
      const iconsetDir = path.join(tempDir, 'icon.iconset');
      mkdirSync(iconsetDir, { recursive: true });
      const specs = [
        [16, 'icon_16x16.png'],
        [32, 'icon_16x16@2x.png'],
        [32, 'icon_32x32.png'],
        [64, 'icon_32x32@2x.png'],
        [128, 'icon_128x128.png'],
        [256, 'icon_128x128@2x.png'],
        [256, 'icon_256x256.png'],
        [512, 'icon_256x256@2x.png'],
        [512, 'icon_512x512.png'],
        [1024, 'icon_512x512@2x.png'],
      ];
      for (const [px, filename] of specs) {
        spawnSync('sips', ['-z', String(px), String(px), masterPngPath, '--out', path.join(iconsetDir, filename)], {
          stdio: 'ignore',
        });
      }
      const icnsRes = spawnSync('iconutil', ['-c', 'icns', iconsetDir, '-o', icnsPath], {
        stdio: 'ignore',
      });
      if (icnsRes.status !== 0 && existsSync(icnsPath)) {
        rmSync(icnsPath, { force: true });
      }

      const frames = [];
      for (const px of ICO_SIZES) {
        const framePath = path.join(tempDir, `ico-${px}.png`);
        const res = spawnSync('sips', ['-z', String(px), String(px), masterPngPath, '--out', framePath], {
          stdio: 'ignore',
        });
        if (res.status === 0 && existsSync(framePath)) {
          frames.push({ size: px, data: readFileSync(framePath) });
        }
      }
      if (frames.length > 0) {
        writeFileSync(icoPath, packPngFramesAsIco(frames));
      }
    } else if (Array.isArray(preRenderedIcoFrames) && preRenderedIcoFrames.length > 0) {
      writeFileSync(icoPath, packPngFramesAsIco(preRenderedIcoFrames));
    } else {
      let pngData = readFileSync(masterPngPath);
      let width = readPngWidth(pngData);
      if ((!width || width > 256) && fallbackPngPath && existsSync(fallbackPngPath)) {
        const fallbackData = readFileSync(fallbackPngPath);
        const fallbackWidth = readPngWidth(fallbackData);
        if (fallbackWidth && fallbackWidth <= 256) {
          pngData = fallbackData;
          width = fallbackWidth;
        }
      }
      const frameSize = width && width <= 256 ? width : 256;
      writeFileSync(icoPath, packPngFramesAsIco([{ size: frameSize, data: pngData }]));
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }

  return {
    iconIcns: existsSync(icnsPath) ? icnsPath : null,
    iconIco: existsSync(icoPath) ? icoPath : null,
  };
}

export function buildDesktopIcons({
  sourceDir = path.join(repoRoot, 'packages', 'design-system', 'brand'),
  outDir = buildDir,
} = {}) {
  mkdirSync(outDir, { recursive: true });
  const sourcePng = path.join(sourceDir, 'app-icon.png');
  const targetPng = path.join(outDir, 'icon.png');
  const targetSvg = path.join(outDir, 'icon.svg');
  if (readPngWidth(readFileSync(sourcePng)) !== 1024) {
    throw new Error(`Expected a 1024px master icon: ${sourcePng}. Run npm run design:tokens.`);
  }
  copyFileSync(sourcePng, targetPng);
  writeFileSync(targetSvg, buildAppIconSvg(sourcePng), 'utf8');

  // A previous build's catalog must not override the new transparent ICNS.
  for (const stale of ['Assets.car', 'AppIcon.icon']) {
    rmSync(path.join(outDir, stale), { recursive: true, force: true });
  }
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'om-ico-frames-'));
  try {
    const targets = ICO_SIZES.map(size => ({ size, outPath: path.join(tempDir, `ico-${size}.png`) }));
    const rasterized = process.platform !== 'darwin' && (
      rasterizeTargetsViaSharp(sourcePng, targets) ||
      rasterizeTargetsViaImageMagick(sourcePng, targets) ||
      rasterizePngTargetsViaPowerShell(sourcePng, targets) ||
      rasterizeSvgTargetsViaElectron(targetSvg, targets)
    );
    const { iconIcns, iconIco } = buildIcnsAndIcoFromPng(targetPng, outDir, {
      preRenderedIcoFrames: rasterized ? targets.map(({ size, outPath }) => ({ size, data: readFileSync(outPath) })) : null,
      fallbackPngPath: path.join(sourceDir, 'apple-touch-icon.png'),
    });
    return { iconPng: targetPng, iconSvg: targetSvg, iconIcns, iconIco };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = buildDesktopIcons();
  console.log(
    `Prepared desktop icons: png=${result.iconPng} icns=${result.iconIcns ?? 'n/a'} ico=${result.iconIco ?? 'n/a'}`,
  );
}
