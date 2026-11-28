#!/usr/bin/env node
// Erzeugt drei Collagen aus je vier quadratischen Screenshots im Smartphone-Layout (2×2, 2256 px):
//
//   retro-lotto-screenshots.png          Prüfen, Statistik, Jackpots, Eurojackpot – hell
//   retro-lotto-screenshots-dark.png     dieselben Ansichten im Dark Mode
//   retro-lotto-screenshots-tippen.png   Tipp-Verlauf: leer, 1 Zahl, 3 Zahlen, voller Tipp
//
//   node scripts/screenshots.mjs                               Live-App, Ausgabe nach <tmp>/retro-lotto-screenshots
//   node scripts/screenshots.mjs --url=http://localhost:4173/  z. B. gegen `npm run preview`
//   node scripts/screenshots.mjs --out=~/Bilder                anderer Zielordner
//
// Die Bilder gehören nicht ins Repository, deshalb landen sie standardmäßig außerhalb davon.
//
// Braucht nur Chromium oder Chrome und steuert den Browser über das DevTools-Protokoll, ohne
// npm-Pakete. Auch die Collage setzt der Browser zusammen. Pfad zum Browser bei Bedarf über die
// Umgebungsvariable CHROME.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const arg = (name, fallback) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;

const BASE_URL = arg('url', 'https://tombreit.github.io/retro-lotto/');
const OUT_DIR = resolve(arg('out', join(tmpdir(), 'retro-lotto-screenshots')).replace(/^~(?=\/|$)/, homedir()));

/** Kachel: 540 CSS-px bei 2× Pixeldichte = 1080 px – schmal genug für das einspaltige Layout. */
const TILE = 540;
const SCALE = 2;
/** Abstand um jede Kachel (CSS-px): außen 12, zwischen den Kacheln 24. */
const MARGIN = 12;

/** Scrollt so, dass das Element mit etwas Luft oben steht. */
const toTop = (selector) =>
  `scrollBy({ top: document.querySelector('${selector}').getBoundingClientRect().top - 14, behavior: 'instant' })`;
/** Scrollt so, dass die Unterkante des Elements knapp über der Tab-Leiste liegt. */
const toBottom = (selector) =>
  `scrollBy({ top: document.querySelector('${selector}').getBoundingClientRect().bottom - innerHeight + 64, behavior: 'instant' })`;

const OVERVIEW = [
  // Zweimal gezogen: 27.05.1962 und 08.01.2020.
  { hash: '#lotto/2-3-11-25-27-35' },
  { hash: '#lotto/statistik', scroll: toTop('#h-heat') },
  { hash: '#lotto/jackpots', scroll: toTop('#h-archive') },
  // Nie gezogen, aber viele Gewinne (Stand 11/2026: 3-mal 4 Richtige, 9-mal 3 Richtige).
  { hash: '#eurojackpot/18-20-27-35-46' },
];

const COLLAGES = [
  { file: 'retro-lotto-screenshots.png', scheme: 'light', background: '#e4e7ec', shots: OVERVIEW },
  { file: 'retro-lotto-screenshots-dark.png', scheme: 'dark', background: '#2a2e36', shots: OVERVIEW },
  {
    file: 'retro-lotto-screenshots-tippen.png',
    scheme: 'light',
    background: '#e4e7ec',
    // Bei unvollständigem Tipp steht das Ergebnis unter dem Raster; die Tipp-Leiste bleibt sticky.
    shots: [
      { hash: '#lotto' },
      { hash: '#lotto/13', scroll: toBottom('.result-lead') },
      { hash: '#lotto/3-12-13', scroll: toBottom('.result-lead') },
      { hash: '#lotto/3-12-13-16-23-41' },
    ],
  },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const names = ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable'];
  const dirs = (process.env.PATH ?? '').split(delimiter);
  const found = names.flatMap((n) => dirs.map((d) => join(d, n))).find(existsSync);
  const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (found) return found;
  if (existsSync(mac)) return mac;
  throw new Error('Kein Chromium/Chrome gefunden – Pfad über die Umgebungsvariable CHROME angeben.');
}

/** Startet den Browser headless und liefert eine minimale CDP-Verbindung zu einem neuen Tab. */
async function launch(profile) {
  const chrome = spawn(
    findChrome(),
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--hide-scrollbars',
      '--no-first-run',
      '--no-default-browser-check',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  chrome.stderr.on('data', (chunk) => (stderr = (stderr + chunk).slice(-2000)));

  // Port 0: Der Browser wählt einen freien Port und schreibt ihn in DevToolsActivePort.
  const portFile = join(profile, 'DevToolsActivePort');
  let port;
  for (let i = 0; i < 100 && !port; i++) {
    await sleep(100);
    if (existsSync(portFile)) port = Number(readFileSync(portFile, 'utf8').split('\n')[0]) || undefined;
  }
  if (!port) {
    chrome.kill();
    throw new Error(`Browser startet nicht (kein DevToolsActivePort).\n${stderr.trim()}`);
  }

  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, fail) => {
    ws.onopen = ok;
    ws.onerror = () => fail(new Error('DevTools-Verbindung fehlgeschlagen'));
  });

  let nextId = 1;
  const pending = new Map();
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    const call = pending.get(msg.id);
    if (!call) return;
    pending.delete(msg.id);
    if (msg.error) call.fail(new Error(`${call.method}: ${msg.error.message}`));
    else call.ok(msg.result);
  };
  const send = (method, params = {}) =>
    new Promise((ok, fail) => {
      const id = nextId++;
      pending.set(id, { ok, fail, method });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (exceptionDetails) throw new Error(`${expression}: ${exceptionDetails.exception?.description}`);
    return result.value;
  };
  const close = () => {
    ws.close();
    chrome.kill();
  };
  return { send, evaluate, close };
}

async function captureTile({ send, evaluate }, { hash, scroll }, scheme) {
  await send('Emulation.setDeviceMetricsOverride', {
    width: TILE,
    height: TILE,
    deviceScaleFactor: SCALE,
    mobile: true,
  });
  // pointer: coarse – zeigt das „+“ in der Tipp-Leiste wie auf dem Smartphone.
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'prefers-color-scheme', value: scheme },
      { name: 'prefers-reduced-motion', value: 'reduce' },
    ],
  });

  // Gespeicherten Tipp löschen, sonst zeigt „#lotto“ den Tipp der vorigen Aufnahme.
  await send('Page.navigate', { url: 'about:blank' });
  await send('Storage.clearDataForOrigin', { origin: new URL(BASE_URL).origin, storageTypes: 'local_storage' });
  await send('Page.navigate', { url: new URL(hash, BASE_URL).href });

  let ready = false;
  for (let i = 0; i < 150 && !ready; i++) {
    await sleep(100);
    ready = await evaluate(`document.readyState === 'complete'
      && !document.querySelector('.result-loading')
      && document.querySelector('.data-summary')?.textContent.trim().length > 0`);
  }
  if (!ready) throw new Error(`${hash}: Daten nicht geladen`);
  await evaluate('document.fonts.ready.then(() => true)');
  await evaluate(scroll ?? `scrollTo({ top: 0, behavior: 'instant' })`);
  await sleep(500);

  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  return data;
}

async function composeCollage({ send, evaluate }, tiles, background, profile) {
  const size = 2 * (TILE + 2 * MARGIN);
  const html = `<!doctype html><meta charset="utf-8">
    <style>
      html, body { margin: 0; background: ${background}; }
      body { display: grid; grid-template-columns: repeat(2, ${TILE}px); gap: ${2 * MARGIN}px; padding: ${MARGIN}px; }
      img { display: block; width: ${TILE}px; height: ${TILE}px; }
    </style>
    ${tiles.map((t) => `<img src="data:image/png;base64,${t}">`).join('')}`;
  const file = join(profile, 'collage.html');
  writeFileSync(file, html);

  await send('Emulation.setDeviceMetricsOverride', {
    width: size,
    height: size,
    deviceScaleFactor: SCALE,
    mobile: false,
  });
  await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await send('Page.navigate', { url: pathToFileURL(file).href });
  for (let i = 0; i < 50 && !(await evaluate(`document.readyState === 'complete'`)); i++) await sleep(100);
  await evaluate('Promise.all([...document.images].map((img) => img.decode())).then(() => true)');

  const { data } = await send('Page.captureScreenshot', { format: 'png' });
  return Buffer.from(data, 'base64');
}

const profile = mkdtempSync(join(tmpdir(), 'retro-lotto-screenshots-'));
let browser;
try {
  browser = await launch(profile);
  await browser.send('Page.enable');
  await browser.send('Runtime.enable');
  mkdirSync(OUT_DIR, { recursive: true });
  console.log(`Quelle: ${BASE_URL}`);

  for (const { file, scheme, background, shots } of COLLAGES) {
    const tiles = [];
    for (const shot of shots) {
      tiles.push(await captureTile(browser, shot, scheme));
      console.log(`  ✓ ${shot.hash} (${scheme})`);
    }
    const target = join(OUT_DIR, file);
    writeFileSync(target, await composeCollage(browser, tiles, background, profile));
    console.log(`→ ${target}`);
  }
} finally {
  browser?.close();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
}
