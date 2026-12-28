// ---------------------------------------------------------------------
//  Diagnostyka Cloudflare na serwerze. Uruchamiana przez DIAG=1 (start.sh).
//  Testuje kilka konfiguracji przegladarki na JEDNYM proxy i loguje, ktora
//  przechodzi "Just a moment...". Nie dotyka kont, KV ani rezerwacji.
// ---------------------------------------------------------------------

import { chromium } from 'npm:phantomwright';
import { GROUP_URL, PROXIES } from './src/config.ts';

const BAD =
  /moment|attention|verify|forbidden|^loading|cierpliwo|wymagana|zabroniony|weryfik/i;
const WAIT_MS = Number(Deno.env.get('DIAG_WAIT_MS') ?? 90_000);

const GL = [
  '--use-gl=angle',
  '--use-angle=swiftshader',
  '--enable-unsafe-swiftshader',
  '--ignore-gpu-blocklist',
];
const BASE = ['--no-sandbox', '--disable-dev-shm-usage'];

// Podmiana renderera WebGL na "zwykly" (SwiftShader to znany znacznik bota).
const SPOOF_GL = `(() => {
  const patch = (proto) => {
    const orig = proto.getParameter;
    proto.getParameter = function (p) {
      if (p === 0x9245) return 'Google Inc. (Intel)';
      if (p === 0x9246) return 'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)';
      return orig.call(this, p);
    };
  };
  if (window.WebGLRenderingContext) patch(WebGLRenderingContext.prototype);
  if (window.WebGL2RenderingContext) patch(WebGL2RenderingContext.prototype);
})();`;

interface Combo {
  name: string;
  args: string[];
  ctx?: Record<string, unknown>;
  init?: string;
}
const COMBOS: Combo[] = [
  { name: 'A obecna (swiftshader)', args: [...BASE, ...GL] },
  { name: 'B bez flag GL (gl=brak)', args: [...BASE] },
  { name: 'C swiftshader-webgl', args: [...BASE, '--use-gl=angle', '--use-angle=swiftshader-webgl', '--ignore-gpu-blocklist'] },
  { name: 'D swiftshader + podmiana renderera', args: [...BASE, ...GL], init: SPOOF_GL },
  { name: 'E swiftshader + viewport 1920x1080', args: [...BASE, ...GL, '--window-size=1920,1080'], ctx: { viewport: { width: 1920, height: 1080 } } },
  { name: 'G swiftshader + locale pl-PL/Warsaw', args: [...BASE, ...GL], ctx: { locale: 'pl-PL', timezoneId: 'Europe/Warsaw' } },
  { name: 'H bez flag GL + locale pl-PL/Warsaw', args: [...BASE], ctx: { locale: 'pl-PL', timezoneId: 'Europe/Warsaw' } },
  { name: 'F swiftshader + --disable-blink-features=AutomationControlled', args: [...BASE, ...GL, '--disable-blink-features=AutomationControlled'] },
];

async function run(proxy: (typeof PROXIES)[number] | null, c: Combo) {
  const b = await chromium.launch({ headless: false, args: c.args, ...(proxy && { proxy }) });
  const t0 = Date.now();
  try {
    const ctx = await b.newContext(c.ctx ?? {});
    if (c.init) await ctx.addInitScript(c.init);
    const p = await ctx.newPage();
    await p.goto(GROUP_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
    let title = '';
    let ok = false;
    while (Date.now() - t0 < WAIT_MS) {
      await p.waitForTimeout(2000);
      title = await p.title().catch(() => '');
      if (title && !BAD.test(title)) {
        ok = true;
        break;
      }
    }
    const env = await p.evaluate(() => {
      const n = (globalThis as any).navigator;
      const s = (globalThis as any).screen;
      return `cpu=${n.hardwareConcurrency} mem=${n.deviceMemory} screen=${s.width}x${s.height} tz=${Intl.DateTimeFormat().resolvedOptions().timeZone}`;
    }).catch(() => '?');
    console.log(
      `[diag] ${ok ? 'PASS ' : 'STUCK'} ${c.name} — "${title}" po ${Math.round((Date.now() - t0) / 1000)}s | ${env}`,
    );
  } catch (e) {
    console.log(`[diag] ERR   ${c.name} — ${e instanceof Error ? e.message.split('\n')[0] : e}`);
  } finally {
    await b.close().catch(() => {});
  }
}

const proxy = PROXIES[0] ?? null;
console.log(`[diag] start: proxy=${proxy ? proxy.server : 'BRAK (polaczenie bezposrednie)'} limit=${WAIT_MS / 1000}s na konfiguracje`);
console.log(`[diag] DISPLAY=${Deno.env.get('DISPLAY')} cpu=${navigator.hardwareConcurrency}`);
for (const c of COMBOS) await run(proxy, c);
// kontrola: to samo bez proxy (czy samo IP serwera jest przepuszczane)
await run(null, { name: 'K kontrola BEZ proxy (obecna konfiguracja)', args: [...BASE, ...GL] });
console.log('[diag] KONIEC — usun zmienna DIAG, zeby uruchomic bota');
