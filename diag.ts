// ---------------------------------------------------------------------
//  Diagnostyka Cloudflare na serwerze (runda 2). Uruchamiana przez DIAG=1.
//  Testuje konfiguracje przegladarki na JEDNYM proxy i loguje wynik oraz to, co
//  widac na zablokowanej stronie (czy to wyzwanie interaktywne z checkboxem).
//  Nie dotyka kont, KV ani rezerwacji.
// ---------------------------------------------------------------------

import { chromium } from 'npm:phantomwright';
import { GROUP_URL, PROXIES } from './src/config.ts';

const BAD =
  /moment|attention|verify|forbidden|^loading|cierpliwo|wymagana|zabroniony|weryfik/i;
const WAIT_MS = Number(Deno.env.get('DIAG_WAIT_MS') ?? 75_000);

const GL = [
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--ignore-gpu-blocklist',
];
const BASE = ['--no-sandbox', '--disable-dev-shm-usage', ...GL];

const WIN_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const WIN_META = {
  brands: [
    { brand: 'Chromium', version: '147' },
    { brand: 'Google Chrome', version: '147' },
    { brand: 'Not.A/Brand', version: '24' },
  ],
  fullVersion: '147.0.7727.15',
  platform: 'Windows',
  platformVersion: '10.0.0',
  architecture: 'x86',
  model: '',
  mobile: false,
  bitness: '64',
  wow64: false,
};

interface Combo {
  name: string;
  hw?: number; // CDP Emulation.setHardwareConcurrencyOverride
  winUa?: boolean; // UA + platforma + client hints jak Windows (CDP)
  focus?: boolean; // bringToFront (fokus okna)
  waitMs?: number; // wlasny limit czekania (domyslnie DIAG_WAIT_MS)
}
const COMBOS: Combo[] = [
  { name: 'A baseline (z menedzerem okien openbox)' },
  { name: 'B + fokus (bringToFront)', focus: true },
  { name: 'C tozsamosc Windows + 8 rdzeni + fokus', hw: 8, winUa: true, focus: true },
  { name: 'D baseline, DLUGIE czekanie 5 min', waitMs: 300_000 },
];

async function run(proxy: (typeof PROXIES)[number] | null, c: Combo) {
  const b = await chromium.launch({ headless: false, args: BASE, ...(proxy && { proxy }) });
  const t0 = Date.now();
  try {
    const ctx = await b.newContext(c.winUa ? { userAgent: WIN_UA } : {});
    const p = await ctx.newPage();
    try {
      const cdp = await ctx.newCDPSession(p);
      if (c.hw) await cdp.send('Emulation.setHardwareConcurrencyOverride', { hardwareConcurrency: c.hw });
      if (c.winUa) {
        await cdp.send('Emulation.setUserAgentOverride', {
          userAgent: WIN_UA,
          platform: 'Win32',
          userAgentMetadata: WIN_META,
        });
      }
    } catch (e) {
      console.log(`[diag] (CDP nie zadzialalo: ${e instanceof Error ? e.message.split('\n')[0] : e})`);
    }
    await p.goto(GROUP_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    if (c.focus) {
      await p.bringToFront().catch(() => {}); // sam fokus okna; bez klikania (lokalnie klik psul przejscie)
    }
    let title = '';
    let ok = false;
    const limit = c.waitMs ?? WAIT_MS;
    let nextLog = 30_000;
    while (Date.now() - t0 < limit) {
      await p.waitForTimeout(2000);
      title = await p.title().catch(() => '');
      if (Date.now() - t0 >= nextLog) {
        console.log(`[diag]   ...${Math.round((Date.now() - t0) / 1000)}s "${title}"`);
        nextLog += 30_000;
      }
      if (title && !BAD.test(title)) {
        ok = true;
        break;
      }
    }
    const env = await p.evaluate(() => {
      const n = (globalThis as any).navigator;
      const d = (globalThis as any).document;
      const text = String(d.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 160);
      return JSON.stringify({
        cpu: n.hardwareConcurrency,
        mem: n.deviceMemory,
        plat: n.platform,
        uaPlat: n.userAgentData?.platform,
        ua: n.userAgent.slice(0, 60),
        focus: d.hasFocus(),
        vis: d.visibilityState,
        win: `${(globalThis as any).outerWidth}x${(globalThis as any).outerHeight}/${(globalThis as any).innerWidth}x${(globalThis as any).innerHeight}`,
        cfFrame: !!d.querySelector('iframe[src*="challenges.cloudflare.com"]'),
        text,
      });
    }).catch(() => '?');
    const frames = p.frames().map((f) => f.url()).filter((u) => /cloudflare/.test(u)).length;
    console.log(
      `[diag] ${ok ? 'PASS ' : 'STUCK'} ${c.name} — "${title}" po ${Math.round((Date.now() - t0) / 1000)}s | cfFrames=${frames} ${env}`,
    );
  } catch (e) {
    console.log(`[diag] ERR   ${c.name} — ${e instanceof Error ? e.message.split('\n')[0] : e}`);
  } finally {
    await b.close().catch(() => {});
  }
}

const proxy = PROXIES[Number(Deno.env.get('DIAG_PROXY') ?? 0)] ?? null;
console.log(`[diag] runda 3 (openbox): proxy=${proxy ? proxy.server : 'BRAK'} limit=${WAIT_MS / 1000}s na konfiguracje`);
console.log(`[diag] DISPLAY=${Deno.env.get('DISPLAY')} cpu=${navigator.hardwareConcurrency}`);
const only = Deno.env.get('DIAG_ONLY') ?? 'D'; // domyslnie tylko test dlugiego czekania; DIAG_ONLY= (puste) = wszystkie // np. DIAG_ONLY=C (tylko do testow lokalnych)
for (const c of COMBOS) if (!only || c.name.startsWith(only)) await run(proxy, c);
console.log('[diag] KONIEC — usun zmienna DIAG, zeby uruchomic bota');
