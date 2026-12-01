// The Play listing's artwork and the website's social card: the 512px icon (the full-bleed sunrise,
// which Play rounds itself), the 1024x500 feature graphic, and the 1200x630 Open Graph card, all
// sharing the same sunrise and the app's own type.
// Usage: node scripts/play-graphics.ts   -> fastlane/metadata/android/en-US/images/, site/og.png
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const root = path.join(import.meta.dirname, '..');
const out = path.join(root, 'fastlane/metadata/android/en-US/images');
const font = pathToFileURL(path.join(root, 'node_modules/@fontsource-variable/google-sans-flex/files/google-sans-flex-latin-full-normal.woff2')).href;
fs.mkdirSync(out, { recursive: true });

// The icon's colors and shapes (web/public/icon.svg), laid out for a banner: the name on the sky at
// the left, clear of the edges Play or link cards may crop, and the sun rising behind the hills.
const banner = (width: number, height: number, scale: number) => `<!doctype html>
<style>
  @font-face { font-family: 'Google Sans Flex'; src: url('${font}') format('woff2'); font-weight: 100 1000; }
  html, body { margin: 0; }
  .banner { position: relative; width: ${width}px; height: ${height}px; overflow: hidden; background: #FDE6D2; font-family: 'Google Sans Flex'; }
  svg { position: absolute; inset: 0; width: 100%; height: 100%; }
  h1 { position: absolute; left: ${Math.round(96 * scale)}px; top: ${Math.round(58 * scale)}px; margin: 0; font-size: ${Math.round(112 * scale)}px; font-weight: 560; letter-spacing: ${(-2 * scale).toFixed(1)}px; color: #2E6A57; }
  p { position: absolute; left: ${Math.round(100 * scale)}px; top: ${Math.round(196 * scale)}px; max-width: ${Math.round(520 * scale)}px; margin: 0; font-size: ${Math.round(34 * scale)}px; line-height: 1.25; font-weight: 450; color: #6B4A33; text-wrap: balance; }
</style>
<div class="banner">
  <svg viewBox="0 0 1024 500" preserveAspectRatio="xMidYMax slice">
    <circle cx="780" cy="268" r="92" fill="#EE8C52"/>
    <path d="M0 404C250 336 560 258 780 262C900 264 984 292 1024 306V500H0Z" fill="#8DBBA6"/>
    <path d="M0 470C140 418 290 372 430 378C610 386 770 456 1024 432V500H0Z" fill="#2E6A57"/>
  </svg>
  <h1>Amble</h1>
  <p>A simple planner for you and your household</p>
</div>`;

const browser = await chromium.launch({ channel: 'chrome', args: ['--mute-audio'] });
const page = await browser.newPage({ viewport: { width: 1024, height: 500 } });
const html = path.join(out, '..', 'feature.tmp.html');
try {
  for (const shot of [
    { file: path.join(out, 'featureGraphic.png'), width: 1024, height: 500, scale: 1 },
    { file: path.join(root, 'site/og.png'), width: 1200, height: 630, scale: 1.18 },
  ]) {
    await page.setViewportSize({ width: shot.width, height: shot.height });
    fs.writeFileSync(html, banner(shot.width, shot.height, shot.scale));
    await page.goto(pathToFileURL(html).href);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: shot.file, clip: { x: 0, y: 0, width: shot.width, height: shot.height } });
  }
} finally {
  fs.rmSync(html, { force: true });
}

// The icon: the maskable one is already full-bleed. Drawn on white-free ground, so it has no transparency.
await page.setViewportSize({ width: 512, height: 512 });
await page.goto(pathToFileURL(path.join(root, 'web/public/icon-maskable-512.png')).href);
await page.screenshot({ path: path.join(out, 'icon.png'), clip: { x: 0, y: 0, width: 512, height: 512 }, omitBackground: false });
await browser.close();
console.log(`${path.relative(root, out)}/featureGraphic.png, icon.png, site/og.png`);
