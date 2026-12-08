// `npm run icons -w @bizzi/mobile`: render the phone app's icons and splash screens from the desktop
// app icon (apps/desktop/assets/icon.svg, the bee on an indigo tile), so every bizzi app wears the
// same icon. The outputs are committed, so this only runs after icon.svg changes. Needs rsvg-convert
// (librsvg), like the desktop's scripts/icons.ts.
//
//   Android  mipmap-*/ic_launcher.png             legacy icon (the tile as on the desktop)
//            mipmap-*/ic_launcher_round.png       legacy round icon (the tile cut to a circle)
//            mipmap-*/ic_launcher_foreground.png  adaptive icon: the bee, on transparent
//            mipmap-*/ic_launcher_background.png  adaptive icon: the tile's gradient, full bleed
//            drawable*/splash.png                 launch screen: the bee on the gradient
//   iOS      AppIcon.appiconset/AppIcon-512@2x.png  full-bleed square, opaque (iOS rounds it)
//            Splash.imageset/splash-2732x2732*.png

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync, inflateSync } from 'node:zlib';

const appDir = fileURLToPath(new URL('..', import.meta.url));
export const ICON_SVG = fileURLToPath(new URL('../../desktop/assets/icon.svg', import.meta.url));

/** Splash and Android 12+ launch background: the dark end of the tile's gradient. */
export const SPLASH_BACKGROUND = '#1E1B4B';

export interface IconParts {
  /** The <defs> block (gradients, clip paths, the bee's shadow). */
  defs: string;
  /** Everything drawn on top of the tile: honeycomb, flight trail, bee. */
  art: string;
  /** The tile's square in icon.svg's coordinates. */
  tile: { x: number; y: number; size: number };
}

/** Split icon.svg into its defs, the tile and the art on the tile. */
export function iconParts(svg: string): IconParts {
  const defs = /<defs>[\s\S]*?<\/defs>/.exec(svg)?.[0];
  const rect = /<rect\b[^>]*fill="url\(#tile\)"[^>]*\/>/.exec(svg);
  if (!defs || !rect) throw new Error('icon.svg: expected <defs> and a <rect fill="url(#tile)"> tile');
  const attr = (name: string): number => Number(new RegExp(`\\b${name}="([\\d.]+)"`).exec(rect[0])?.[1]);
  const [x, y, width, height] = [attr('x'), attr('y'), attr('width'), attr('height')];
  if (![x, y, width].every(Number.isFinite) || width !== height) throw new Error('icon.svg: the tile must be a square');
  const end = svg.lastIndexOf('</svg>');
  const art = svg.slice(rect.index + rect[0].length, end).trim();
  return { defs, art, tile: { x, y, size: width } };
}

function doc(viewBox: [number, number, number, number], body: string, defs: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox.join(' ')}">\n${defs}\n${body}\n</svg>\n`;
}

/** The tile's gradient pinned to the tile's square, so it looks the same on a larger canvas. */
function tileGradient(p: IconParts, id: string): string {
  const { x, y, size } = p.tile;
  return `<defs><linearGradient id="${id}" href="#tile" gradientUnits="userSpaceOnUse" x1="${x}" y1="${y}" x2="${x + size}" y2="${y + size}"/></defs>`;
}

/**
 * Android adaptive icons are 108dp with the middle 72dp visible (the launcher masks the rest), and
 * 66dp always visible. Map the tile onto the visible 72dp, so the bee sits where it does on the
 * desktop tile.
 */
function adaptiveViewBox(p: IconParts): [number, number, number, number] {
  const full = (p.tile.size * 108) / 72;
  const c = p.tile.x + p.tile.size / 2;
  return [c - full / 2, c - full / 2, full, full];
}

export function adaptiveForeground(p: IconParts): string {
  return doc(adaptiveViewBox(p), p.art, p.defs);
}

export function adaptiveBackground(p: IconParts): string {
  const vb = adaptiveViewBox(p);
  const bg = `<rect x="${vb[0]}" y="${vb[1]}" width="${vb[2]}" height="${vb[3]}" fill="url(#tileUser)"/>`;
  return doc(vb, bg, p.defs + tileGradient(p, 'tileUser'));
}

/** Legacy round launcher icon: the tile cut to a circle, with the desktop icon's margin. */
export function roundIcon(p: IconParts, svg: string): string {
  const vb = /viewBox="([^"]+)"/.exec(svg)?.[1]?.split(/\s+/).map(Number) as [number, number, number, number];
  const r = p.tile.size / 2;
  const cx = p.tile.x + r;
  const cy = p.tile.y + r;
  const clip = `<defs><clipPath id="roundClip"><circle cx="${cx}" cy="${cy}" r="${r}"/></clipPath></defs>`;
  const body = `<circle cx="${cx}" cy="${cy}" r="${r}" fill="url(#tile)"/>\n<g clip-path="url(#roundClip)">\n${p.art}\n</g>`;
  return doc(vb, body, p.defs + clip);
}

/** iOS: the tile full bleed and square; iOS draws its own rounded corners. */
export function squareIcon(p: IconParts): string {
  const { x, y, size } = p.tile;
  return doc([x, y, size, size], `<rect x="${x}" y="${y}" width="${size}" height="${size}" fill="url(#tile)"/>\n${p.art}`, p.defs);
}

/** Launch screen: the bee centered on a full-screen gradient, the tile at half the shorter side. */
export function splash(p: IconParts, width: number, height: number): string {
  const unit = p.tile.size / (Math.min(width, height) / 2);
  const w = width * unit;
  const h = height * unit;
  const c = p.tile.x + p.tile.size / 2;
  const vb: [number, number, number, number] = [c - w / 2, c - h / 2, w, h];
  return doc(vb, `<rect x="${vb[0]}" y="${vb[1]}" width="${w}" height="${h}" fill="url(#tile)"/>\n${p.art}`, p.defs);
}

/** Decode an 8-bit, non-interlaced RGB or RGBA PNG (what rsvg-convert writes). */
export function decodePng(png: Buffer): { width: number; height: number; channels: 3 | 4; pixels: Buffer } {
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const [depth, type, , , interlace] = png.subarray(24, 29);
  if (depth !== 8 || (type !== 2 && type !== 6) || interlace !== 0) throw new Error('decodePng: only 8-bit RGB/RGBA, not interlaced');
  const channels = type === 6 ? 4 : 3;
  const idat: Buffer[] = [];
  for (let off = 8; off < png.length; ) {
    const len = png.readUInt32BE(off);
    if (png.toString('ascii', off + 4, off + 8) === 'IDAT') idat.push(png.subarray(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? pixels[y * stride + i - channels]! : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + i]! : 0;
      const c = i >= channels && y > 0 ? pixels[(y - 1) * stride + i - channels]! : 0;
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(b - c);
        const pb = Math.abs(a - c);
        const pc = Math.abs(a + b - 2 * c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      pixels[y * stride + i] = (line[i]! + pred) & 0xff;
    }
  }
  return { width, height, channels, pixels };
}

/** Minimal PNG encoder (8-bit RGB or RGBA, no interlace). */
export function encodePng(width: number, height: number, pixels: Buffer, channels: 3 | 4): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = channels === 4 ? 6 : 2;
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Drop the alpha channel (iOS app icons must be opaque). */
export function opaquePng(png: Buffer): Buffer {
  const { width, height, channels, pixels } = decodePng(png);
  if (channels === 3) return png;
  const rgb = Buffer.alloc(width * height * 3);
  for (let i = 0, j = 0; i < pixels.length; i += 4, j += 3) pixels.copy(rgb, j, i, i + 3);
  return encodePng(width, height, rgb, 3);
}

const ANDROID_DENSITIES: Array<[string, number]> = [
  ['mdpi', 48],
  ['hdpi', 72],
  ['xhdpi', 96],
  ['xxhdpi', 144],
  ['xxxhdpi', 192],
];

/** Android splash sizes (portrait; landscape swaps them). `drawable/` is the mdpi landscape one. */
const ANDROID_SPLASH: Array<[string, number, number]> = [
  ['mdpi', 320, 480],
  ['hdpi', 480, 800],
  ['xhdpi', 720, 1280],
  ['xxhdpi', 960, 1600],
  ['xxxhdpi', 1280, 1920],
];

if (import.meta.main) {
  const svg = readFileSync(ICON_SVG, 'utf8');
  const parts = iconParts(svg);
  const tmp = mkdtempSync(join(tmpdir(), 'bizzi-mobile-icons-'));
  let n = 0;
  const render = (source: string, width: number, height: number, rel: string, opaque = false): void => {
    const src = join(tmp, `${n++}.svg`);
    writeFileSync(src, source);
    const out = join(appDir, rel);
    mkdirSync(dirname(out), { recursive: true });
    execFileSync('rsvg-convert', ['-w', String(width), '-h', String(height), '-o', out, src]);
    if (opaque) writeFileSync(out, opaquePng(readFileSync(out)));
  };
  try {
    const res = 'android/app/src/main/res';
    const round = roundIcon(parts, svg);
    const fg = adaptiveForeground(parts);
    const bg = adaptiveBackground(parts);
    for (const [density, size] of ANDROID_DENSITIES) {
      const adaptive = Math.round((size * 108) / 48);
      render(svg, size, size, `${res}/mipmap-${density}/ic_launcher.png`);
      render(round, size, size, `${res}/mipmap-${density}/ic_launcher_round.png`);
      render(fg, adaptive, adaptive, `${res}/mipmap-${density}/ic_launcher_foreground.png`);
      render(bg, adaptive, adaptive, `${res}/mipmap-${density}/ic_launcher_background.png`, true);
    }
    for (const [density, w, h] of ANDROID_SPLASH) {
      render(splash(parts, w, h), w, h, `${res}/drawable-port-${density}/splash.png`, true);
      render(splash(parts, h, w), h, w, `${res}/drawable-land-${density}/splash.png`, true);
    }
    render(splash(parts, 480, 320), 480, 320, `${res}/drawable/splash.png`, true);

    const assets = 'ios/App/App/Assets.xcassets';
    render(squareIcon(parts), 1024, 1024, `${assets}/AppIcon.appiconset/AppIcon-512@2x.png`, true);
    for (const name of ['splash-2732x2732.png', 'splash-2732x2732-1.png', 'splash-2732x2732-2.png']) {
      render(splash(parts, 2732, 2732), 2732, 2732, `${assets}/Splash.imageset/${name}`, true);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  process.stdout.write('icons and splash screens written\n');
}
