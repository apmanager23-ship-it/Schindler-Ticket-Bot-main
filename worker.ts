// ---------------------------------------------------------------------
//  Dlugo zyjacy worker.
//  Jedna przegladarka + sesja zyja miedzy przebiegami (start na poczatku,
//  odtworzenie gdy zniknie lub padnie, restart co BROWSER_RESTART_MS
//  dla zwolnienia RAM — zawsze miedzy przebiegami).
//  Przebieg: (sesja) -> login jesli trzeba -> reconcile() -> dynamiczny sen
//  do najblizszego wygasniecia rekordu, w granicach [MIN_SLEEP_MS, MAX_SLEEP_MS].
//  Jeden proces = brak potrzeby zewnetrznej blokady.
// ---------------------------------------------------------------------

import {
  accountLabel,
  ACCOUNTS,
  BROWSER_RESTART_MS,
  dateWindowError,
  MAX_SLEEP_MS,
  MIN_SLEEP_MS,
  nextMidnightWarsawMs,
} from './src/config.ts';
import {
  browserDead,
  closeSession,
  ensureSessionLoggedIn,
  launch,
  Session,
} from './src/browser.ts';
import { BrowserGoneError, reconcile } from './src/reserve.ts';
import { notify, notifyRaw } from './src/notify.ts';
import { renderDump } from './src/report.ts';
import { startWeb } from './src/web.ts';
import { migrateGuests } from './src/store.ts';

if (ACCOUNTS.length === 0) {
  console.error('❌ Brak kont — ustaw LOGIN / PASSWORD (i ew. LOGIN_2 / PASSWORD_2 ...).');
  Deno.exit(1);
}
console.log(
  `[worker] konta: ${ACCOUNTS.map((a) => accountLabel(a.login)).join(', ')}`,
);
const windowErr = dateWindowError();
if (windowErr) {
  console.error(`❌ Stale okno dat: ${windowErr}`);
  Deno.exit(1);
}

// jednorazowo: stare imiona per id rekordu -> per termin (data + godzina)
try {
  const moved = await migrateGuests();
  if (moved) console.log(`[worker] przeniesiono imiona gosci per termin: ${moved}`);
} catch (e) {
  console.error('[worker] migracja imion:', e);
}

// panel web (nieblokujacy) — dziala rownolegle z petla ponizej
startWeb();

// TYLKO DO TESTOW: po kazdym przebiegu wysyla pelny zrzut bazy na Telegram.
// Wylaczenie: usun DEBUG_DUMP_NOTIFY albo ustaw na cokolwiek != "true".
const DEBUG_DUMP_NOTIFY = Deno.env.get('DEBUG_DUMP_NOTIFY') === 'true';

let stopping = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  try {
    Deno.addSignalListener(sig, () => {
      stopping = true;
      console.log('[worker] sygnal — koncze po biezacym przebiegu...');
    });
  } catch (_) {
    // SIGTERM nieobslugiwany na Windows — pomijamy
  }
}

const clamp = (ms: number) =>
  Math.max(MIN_SLEEP_MS, Math.min(MAX_SLEEP_MS, ms));

// Sen przerywalny sygnalem (przegladarka juz zamknieta).
async function sleep(ms: number) {
  const step = 1000;
  for (let waited = 0; waited < ms && !stopping; waited += step) {
    await new Promise((r) => setTimeout(r, Math.min(step, ms - waited)));
  }
}

console.log('[worker] start');

let session: Session | undefined;

while (!stopping) {
  const t0 = Date.now();
  let ms = MIN_SLEEP_MS;
  let dropSession = false; // po bledzie zamykamy przegladarke (nastepny przebieg da nowa)

  try {
    if (session && browserDead(session)) {
      console.error('[worker] przegladarka niedostepna — tworze nowa');
      await closeSession(session);
      session = undefined;
    } else if (session && Date.now() - session.startedAt > BROWSER_RESTART_MS) {
      console.log('[worker] planowy restart przegladarki (zwolnienie RAM)');
      await closeSession(session);
      session = undefined;
    }
    if (!session) session = await launch();
    const account = await ensureSessionLoggedIn(session);
    const { moreWork, nextWakeAt } = await reconcile(
      session.page,
      account.login,
      () => stopping,
    );

    if (moreWork) {
      ms = MIN_SLEEP_MS;
    } else {
      // Najblizsza polnoc (Warsaw) to zawsze punkt przebudzenia — wtedy
      // pojawiaja sie sloty na kolejny dzien okna. Jesli inny cel wypadlby
      // tuz po polnocy, i tak trafiamy dokladnie w 00:00.
      const midnight = nextMidnightWarsawMs();
      const target = nextWakeAt === null
        ? midnight
        : Math.min(nextWakeAt, midnight);
      const raw = Math.max(0, target - Date.now());
      // przy celu = polnoc nie stosujemy dolnego progu MIN_SLEEP
      ms = target === midnight
        ? Math.min(MAX_SLEEP_MS, raw)
        : clamp(raw);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (stopping) {
      // zatrzymanie kontenera (redeploy) — oczekiwane, bez powiadomienia
      console.log(`[worker] przebieg przerwany przez zatrzymanie: ${msg.split('\n')[0]}`);
    } else if (e instanceof BrowserGoneError) {
      console.error(`[worker] przegladarka padla — przebieg przerwany, rekordy bez zmian: ${msg}`);
      await notify(`worker: ${msg}`);
    } else {
      console.error('[worker] przebieg przerwany bledem:', msg);
      await notify(`worker: ${msg}`);
    }
    dropSession = true;
    ms = MIN_SLEEP_MS;
  }

  if (dropSession && session) {
    await closeSession(session);
    session = undefined;
  }

  if (stopping) break;

  // TYLKO DO TESTOW — zrzut bazy na Telegram po przebiegu
  if (DEBUG_DUMP_NOTIFY) {
    try {
      const snapshot = await renderDump();
      console.log(`[DEBUG dump]\n${snapshot}`);
      await notifyRaw(`🧪 [TEST] dump bazy po przebiegu\n\n${snapshot}`);
    } catch (e) {
      console.error('[worker] DEBUG_DUMP_NOTIFY:', e);
    }
  }

  ms = Math.min(MAX_SLEEP_MS, Math.max(0, ms));
  console.log(
    `[worker] przebieg ${Math.round((Date.now() - t0) / 1000)} s, sen ${Math.round(ms / 1000)} s`,
  );
  await sleep(ms);
}

if (session) await closeSession(session);
console.log('[worker] zatrzymany');
Deno.exit(0);
