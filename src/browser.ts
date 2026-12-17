// ---------------------------------------------------------------------
//  Przegladarka + sesja (login). Wspoldzielone przez wszystkie moduly.
// ---------------------------------------------------------------------

import { chromium } from 'npm:playwright';
import { Account, accountLabel, ACCOUNTS, DEBUG, GROUP_URL, LOGIN_URL, ProxyCfg, PROXIES } from './config.ts';
import {
  getCurrentAccount,
  listAccountStates,
  putAccountState,
  setCurrentAccount,
} from './store.ts';
import { notify } from './notify.ts';

// Biezacy indeks w puli proxy — trzymamy ten sam adres, dopoki odpowiada.
let proxyIdx = 0;

// Test proxy: GET na strone rezerwacji, oczekiwane 200 (403 = IP zablokowane).
async function proxyWorks(p: ProxyCfg): Promise<boolean> {
  const u = new URL(p.server);
  u.username = encodeURIComponent(p.username);
  u.password = encodeURIComponent(p.password);
  const client = Deno.createHttpClient({ proxy: { url: u.toString() } });
  try {
    const res = await fetch(GROUP_URL, {
      client,
      signal: AbortSignal.timeout(15_000),
    });
    await res.body?.cancel();
    return res.status === 200;
  } catch (_) {
    return false;
  } finally {
    client.close();
  }
}

// Wybiera dzialajace proxy z puli (od biezacego, cyklicznie). null = brak puli
// (polaczenie bezposrednie). Gdy zadne nie odpowiada — blad (przebieg sie ponowi).
async function pickProxy(): Promise<ProxyCfg | null> {
  if (PROXIES.length === 0) return null;
  if (PROXIES.length === 1) return PROXIES[0]; // pojedyncze (PROXY_URL) — bez testu
  for (let i = 0; i < PROXIES.length; i++) {
    const idx = (proxyIdx + i) % PROXIES.length;
    if (await proxyWorks(PROXIES[idx])) {
      if (i > 0) {
        console.log(
          `[proxy] przelaczono na ${PROXIES[idx].server} (${idx + 1}/${PROXIES.length}); poprzednie nie odpowiadalo`,
        );
      }
      proxyIdx = idx;
      return PROXIES[idx];
    }
    console.log(`[proxy] ${PROXIES[idx].server} nie odpowiada (403/timeout) — probuje nastepne`);
  }
  throw new Error(`Zadne z ${PROXIES.length} proxy nie laczy sie ze strona.`);
}

export async function launch() {
  const proxy = await pickProxy();
  const browser = await chromium.launch({
    headless: !DEBUG,
    // flagi dla kontenera (Railway/Docker): mniej RAM + stabilnosc.
    // --disable-dev-shm-usage praktycznie obowiazkowe (male /dev/shm -> crashe).
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-zygote',
    ],
    ...(DEBUG && { slowMo: 400 }),
    ...(proxy && { proxy }),
  });
  if (proxy) console.log(`[browser] proxy: ${proxy.server}`);
  const context = await browser.newContext();
  const page = await context.newPage();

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
      await session.page.goto(GROUP_URL, { waitUntil: 'networkidle' });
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
  await page.context().clearCookies().catch(() => {});
  await page.goto(LOGIN_URL, { waitUntil: 'networkidle' });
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
