// ---------------------------------------------------------------------
//  Przegladarka + sesja (login). Wspoldzielone przez wszystkie moduly.
// ---------------------------------------------------------------------

import { chromium } from 'npm:phantomwright';
import { Account, accountLabel, ACCOUNTS, DEBUG, GROUP_URL, HEADLESS, LOGIN_URL, ProxyCfg, PROXIES } from './config.ts';
import {
  getCurrentAccount,
  listAccountStates,
  putAccountState,
  setCurrentAccount,
} from './store.ts';
import { notify } from './notify.ts';

// Biezacy indeks w puli proxy — trzymamy ten sam adres, dopoki odpowiada.
let proxyIdx = 0;

// Cloudflare: strona wyzwania ("Just a moment...", "Attention Required!") albo 403.
const CHALLENGE_TITLE =
  /moment|attention required|verify|forbidden|access denied|^loading|cierpliwo|wymagana uwaga|zabroniony|odmowa dost|weryfikac/i;

async function openBrowser(proxy: ProxyCfg | null) {
  const browser = await chromium.launch({
    headless: HEADLESS,
    // flagi dla kontenera (Railway/Docker): mniej RAM + stabilnosc.
    // --disable-dev-shm-usage praktycznie obowiazkowe (male /dev/shm -> crashe).
    // Bez --disable-gpu / --no-zygote: Cloudflare latwiej rozpoznaje taka przegladarke.
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      // Serwer bez GPU: bez tego WebGL = "brak" (log [proxy-diag] gl="brak"), a to
      // mocny sygnal bota dla Cloudflare. Programowy render SwiftShader daje WebGL.
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
    ],
    ...(DEBUG && { slowMo: 400 }),
    ...(proxy && { proxy }),
  });
  try {
    // UWAGA: bez locale/timezoneId — wymuszenie pl-PL / Europe/Warsaw przy proxy spoza
    // Polski (niezgodnosc z IP) sprawia, ze Cloudflare nie przepuszcza przegladarki.
    const context = await browser.newContext();
    const page = await context.newPage();
    return { browser, context, page };
  } catch (e) {
    await browser.close().catch(() => {});
    throw e;
  }
}

// Czy strona to wyzwanie / blokada Cloudflare — niezaleznie od jezyka (przy
// locale pl-PL tytul to "Cierpliwosci...", a nie "Just a moment..."): znaczniki
// w tresci ("Ray ID", iframe wyzwania) + znane tytuly.
async function isChallengePage(page: any): Promise<boolean> {
  try {
    const title: string = await page.title();
    if (!title || CHALLENGE_TITLE.test(title)) return true;
    return await page.evaluate(() => {
      const d = (globalThis as any).document;
      const text: string = d.body?.innerText || '';
      return (
        !!d.querySelector('iframe[src*="challenges.cloudflare.com"], #challenge-error-text, #cf-chl-widget') ||
        (/Ray ID/i.test(text) && /cloudflare/i.test(text) && text.length < 1500)
      );
    });
  } catch (_) {
    return true; // strona w trakcie nawigacji — jeszcze nie gotowa
  }
}

// Czeka, az Cloudflare przepusci strone. Dobre IP przechodza same po ~10-20 s.
// true = strona przepuszczona.
export async function waitCloudflare(page: any, timeoutMs = 35_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isChallengePage(page))) return true;
    await page.waitForTimeout(1500);
  }
  return false;
}

// Czyszczenie cookies przy zmianie konta NIE moze kasowac cookies Cloudflare
// (cf_clearance) — inaczej kazda strona znow dostaje wyzwanie "Just a moment...".
export async function clearCookiesKeepCloudflare(context: any) {
  const keep = (await context.cookies().catch(() => [])).filter((c: any) =>
    /^(cf_clearance|__cf_bm|_cfuvid|cf_chl)/i.test(c.name)
  );
  await context.clearCookies().catch(() => {});
  if (keep.length) await context.addCookies(keep).catch(() => {});
}

// Test proxy PRZEGLADARKA: zwykly fetch dostaje 403, wiec ladujemy strone
// i czekamy na prawdziwy tytul. Status pierwszej odpowiedzi jest zawsze 403.
async function passesCloudflare(page: any, timeoutMs = 35_000): Promise<boolean> {
  try {
    await page.goto(GROUP_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    return await waitCloudflare(page, timeoutMs);
  } catch (_) {
    return false; // timeout / blad polaczenia z proxy
  }
}

// Diagnostyka zablokowanego proxy: co Cloudflare widzi w przegladarce (tytul, UA,
// renderer WebGL, webdriver, strefa). Pozwala odroznic blokade IP od blokady
// samej przegladarki (np. Linux + Xvfb + programowy render).
async function logBrowserDiag(page: any) {
  try {
    const info = await page.evaluate(() => {
      let gl = 'brak';
      try {
        const c = (globalThis as any).document.createElement('canvas');
        const ctx = c.getContext('webgl');
        const ext = ctx?.getExtension('WEBGL_debug_renderer_info');
        if (ext) gl = String(ctx.getParameter(ext.UNMASKED_RENDERER_WEBGL));
      } catch (_) { /* brak webgl */ }
      const n = (globalThis as any).navigator;
      return {
        ua: n.userAgent,
        platform: n.platform,
        webdriver: n.webdriver,
        langs: (n.languages || []).join(','),
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        gl,
      };
    });
    const title = await page.title().catch(() => '?');
    console.log(`[proxy-diag] title="${title}" ${JSON.stringify(info)}`);
  } catch (e) {
    console.log(`[proxy-diag] brak danych: ${e instanceof Error ? e.message.split('\n')[0] : e}`);
  }
}

// Otwiera przegladarke przez dzialajace proxy z puli (od biezacego, cyklicznie).
// Brak puli = polaczenie bezposrednie; pojedyncze proxy (PROXY_URL) — bez testu.
// Gdy zadne nie przechodzi — blad (przebieg sie ponowi).
async function openWithProxy() {
  if (PROXIES.length === 0) return await openBrowser(null);
  if (PROXIES.length === 1) {
    console.log(`[browser] proxy: ${PROXIES[0].server}`);
    return await openBrowser(PROXIES[0]);
  }
  for (let i = 0; i < PROXIES.length; i++) {
    const idx = (proxyIdx + i) % PROXIES.length;
    const opened = await openBrowser(PROXIES[idx]);
    if (await passesCloudflare(opened.page)) {
      if (i > 0) {
        console.log(
          `[proxy] przelaczono na ${PROXIES[idx].server} (${idx + 1}/${PROXIES.length}); poprzednie nie przechodzilo Cloudflare`,
        );
      }
      console.log(`[browser] proxy: ${PROXIES[idx].server}`);
      proxyIdx = idx;
      return opened;
    }
    console.log(`[proxy] ${PROXIES[idx].server} zablokowane przez Cloudflare/timeout — probuje nastepne`);
    await logBrowserDiag(opened.page);
    await opened.browser.close().catch(() => {});
  }
  throw new Error(`Zadne z ${PROXIES.length} proxy nie przechodzi Cloudflare.`);
}

export async function launch() {
  const { browser, context, page } = await openWithProxy();

  // Diagnostyka: kiedy i dlaczego przegladarka znika w trakcie przebiegu.
  // closing=true ustawia worker tuz przed wlasnym browser.close().
  const session = {
    browser,
    context,
    page,
    closing: false,
    startedAt: Date.now(),
    account: null as string | null, // login konta zalogowanego w tej sesji
  };
  const mem = () => {
    try {
      const m = Deno.systemMemoryInfo();
      const free = m.available || m.free;
      return `RAM wolne ${Math.round(free / 1048576)} / ${Math.round(m.total / 1048576)} MB`;
    } catch (_) {
      return 'RAM ?';
    }
  };
  browser.on('disconnected', () => {
    if (session.closing) return;
    console.error(`[browser] ROZLACZONA nieoczekiwanie ${new Date().toISOString()} (${mem()})`);
  });
  page.on('crash', () => {
    console.error(`[browser] karta PADLA (crash) ${new Date().toISOString()} (${mem()})`);
  });
  return session;
}

export type Session = Awaited<ReturnType<typeof launch>>;

// Przegladarka zamknieta / odlaczona / karta padla.
export function browserDead(session: Session): boolean {
  try {
    return session.page.isClosed() || !session.browser.isConnected();
  } catch (_) {
    return true;
  }
}

export async function closeSession(session: Session) {
  session.closing = true;
  await session.browser.close().catch(() => {});
}

// Sesja trwala: pomija logowanie, gdy nadal jestesmy zalogowani na biezace
// konto; inaczej pelne ensureLoggedIn (wylaczanie / przelaczanie kont).
export async function ensureSessionLoggedIn(session: Session): Promise<Account> {
  const current = await getCurrentAccount();
  if (session.account && session.account === current) {
    const acc = ACCOUNTS.find((a) => a.login === current);
    const states = new Map((await listAccountStates()).map((s) => [s.login, s]));
    if (acc && !states.get(acc.login)?.disabled) {
      await session.page.goto(GROUP_URL, { waitUntil: 'domcontentloaded' });
      await waitCloudflare(session.page);
      await session.page.waitForLoadState('networkidle').catch(() => {});
      if (await isLoggedIn(session.page)) return acc;
      console.log('[login] sesja wygasla — loguje ponownie');
    }
  }
  const acc = await ensureLoggedIn(session.page);
  session.account = acc.login;
  return acc;
}

export async function hideLoading(page: any) {
  await page.waitForSelector('#loading', { state: 'hidden' }).catch(() => {});
}

async function isLoggedIn(page: any): Promise<boolean> {
  return await page
    .$$eval('a', (as: any[]) =>
      as.some((a) => /wyloguj/i.test(a.textContent || '')),
    )
    .catch(() => false);
}

// Strona odrzucila logowanie (formularz wrocil) — wina konta, nie sieci.
export class LoginRejectedError extends Error {}

export async function loginAs(page: any, acc: Account) {
  await clearCookiesKeepCloudflare(page.context());
  await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded' });
  if (!(await waitCloudflare(page))) throw new Error('Cloudflare nie przepuscil strony logowania.');
  await page.waitForLoadState('networkidle').catch(() => {});
  if (await isLoggedIn(page)) return; // swiezy kontekst — w praktyce nie wystepuje

  await page.fill('#login-email', acc.login);
  await page.fill('#login-haslo', acc.password);
  await page.click('#login-submit');

  // Wynik logowania: zalogowany ("Wyloguj") albo odrzucenie — modal z komunikatem
  // (np. "Uzytkownik jest zablokowany") lub bledy przy formularzu. Czekamy na
  // ktorekolwiek, zamiast polegac na adresie URL / networkidle.
  const readRejection = () =>
    page
      .evaluate(() => {
        const vis = (e: any) => !!(e.offsetWidth || e.offsetHeight || e.getClientRects().length);
        const texts = [
          ...(globalThis as any).document.querySelectorAll(
            '.modal, #notice-modal, .invalid-feedback, .alert-danger, .alert-warning',
          ),
        ]
          .filter(vis)
          .map((e: any) => (e.textContent || '').replace(/\s+/g, ' ').trim())
          .filter(Boolean);
        return texts.join(' | ');
      })
      .catch(() => '');

  const deadline = Date.now() + 20_000;
  let rejection = '';
  while (Date.now() < deadline) {
    if (await isLoggedIn(page)) return;
    rejection = await readRejection();
    if (rejection) break;
    await page.waitForTimeout(500);
  }
  if (await isLoggedIn(page)) return;

  // formularz nadal widoczny (albo komunikat odrzucenia) = konto odrzucone;
  // brak obu = nieznany stan (siec/timeout) — nie wylaczamy konta.
  if (rejection || (await page.$('#login-submit'))) {
    throw new LoginRejectedError(
      `Logowanie nie powiodlo sie${rejection ? ` (${rejection})` : ''}.`,
    );
  }
  throw new Error('Logowanie: nie rozpoznano wyniku (brak "Wyloguj" ani komunikatu).');
}

// Loguje na biezace konto; gdy strona je odrzuci — trwale je wylacza (KV)
// i probuje kolejnych wg numeru. Bledy sieci/timeouty NIE wylaczaja konta
// (przebieg konczy sie bledem, jak dotad). Zwraca konto, na ktorym jestesmy.
export async function ensureLoggedIn(page: any): Promise<Account> {
  const current = await getCurrentAccount();
  const states = new Map(
    (await listAccountStates()).map((s) => [s.login, s]),
  );
  const enabled = ACCOUNTS.filter((a) => !states.get(a.login)?.disabled);
  // najpierw biezace (jesli dalej wlaczone), potem reszta wg numeru
  const order = [
    ...enabled.filter((a) => a.login === current),
    ...enabled.filter((a) => a.login !== current),
  ];

  if (order.length === 0) {
    throw new Error(
      `Brak dzialajacego konta — wszystkie (${ACCOUNTS.length}) wylaczone po odrzuconym logowaniu. ` +
        'Sprawdz konta i zresetuj: deno task accounts reset <login|all>.',
    );
  }

  for (const acc of order) {
    try {
      await loginAs(page, acc);
    } catch (e) {
      if (!(e instanceof LoginRejectedError)) throw e;
      await putAccountState({
        login: acc.login,
        disabled: true,
        disabledAt: new Date().toISOString(),
        reason: e.message,
        lastLoginAt: states.get(acc.login)?.lastLoginAt ?? null,
      });
      await notify(
        `Konto ${accountLabel(acc.login)} wylaczone: ${e.message} Probuje nastepnego.`,
      );
      continue;
    }

    await putAccountState({
      login: acc.login,
      disabled: false,
      disabledAt: null,
      reason: null,
      lastLoginAt: new Date().toISOString(),
    });
    if (acc.login !== current) {
      await setCurrentAccount(acc.login);
      if (current) {
        await notify(
          `Przelaczono konto: ${accountLabel(current)} -> ${accountLabel(acc.login)}.`,
        );
      }
    }
    console.log(`[login] zalogowano: ${accountLabel(acc.login)}`);
    return acc;
  }

  throw new Error(
    'Logowanie odrzucone na wszystkich pozostalych kontach — wszystkie wylaczone.',
  );
}

// Zrzut ekranu + HTML do logs/ — wywolywane tylko przy bledach.
export async function saveErrorArtifacts(page: any, tag: string) {
  try {
    await Deno.mkdir('logs', { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const base = `logs/${ts}_${tag}`;
    await page.screenshot({ path: `${base}.png`, fullPage: true }).catch(() => {});
    await Deno.writeTextFile(`${base}.html`, await page.content()).catch(() => {});
    console.error(`   (zapisano ${base}.png / .html)`);
  } catch (_) {
    // ignore
  }
}
