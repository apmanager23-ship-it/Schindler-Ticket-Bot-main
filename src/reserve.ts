// ---------------------------------------------------------------------
//  Reconciler — zbiera rezerwacje do wymaganego minimum.
//  Cel = desiredSpecs(): kazdy dzien okna x SLOTS_PER_DAY AKTYWNYCH holdow.
//  Nie utrzymujemy konkretnych slotow: pozycja bez zywego holdu (brak,
//  wygasly, unavailable/failed po backoffie) dostaje DOWOLNA wolna godzine
//  (>= QUANTITY miejsc) z okna godzinowego; godziny z naszych holdow tez sie
//  licza (wolne na stronie = bierzemy). Zywych holdow nie ruszamy.
//
//  Co przebieg:
//    a) kasuje rekordy poza celem (data minela / zmiana okna / mniejszy SLOTS_PER_DAY),
//    b) lista do zrobienia = pozycje bez zywego holdu, daty rosnaco
//       (tuz po polnocy: od najpozniejszej),
//    c) tworzy max CREATE_BUDGET_PER_CYCLE. Gdy na dniu nie ma zadnej wolnej
//       godziny, reszta jego pozycji jest pomijana w tym przebiegu.
//  Zwraca, czy zostalo wiecej roboty i kiedy najblizej cos bedzie do zrobienia
//  (worker uzywa tego do dynamicznego snu).
// ---------------------------------------------------------------------

import {
  accountLabel,
  CREATE_BUDGET_PER_CYCLE,
  dateWindow,
  desiredSpecs,
  FAILED_RETRY_MS,
  HOLD_MS,
  MAX_ATTEMPTS,
  MIDNIGHT_WINDOW_MS,
  msSinceMidnightWarsaw,
  ReservationSpec,
  todayInWarsaw,
  UNAVAILABLE_RETRY_MS,
  VERIFY_DAYS,
} from './config.ts';
import { makeReservation, probeDay, UnavailableError } from './flow.ts';
import {
  deleteGuests,
  deleteRecord,
  listRecords,
  pruneGuestsBefore,
  putRecord,
  ReservationRecord,
} from './store.ts';
import { notify } from './notify.ts';

export interface ReconcileResult {
  moreWork: boolean; // bylo wiecej do zrobienia niz budzet
  nextWakeAt: number | null; // epoch ms — najblizszy moment, gdy cos bedzie do zrobienia
}

interface Task {
  spec: ReservationSpec;
  rec?: ReservationRecord;
  key: number; // data (ms) — do sortowania
}

// Przegladarka zamknieta / padla albo worker dostal sygnal zatrzymania —
// przebieg przerwany, rekordy NIE dostaja statusu "blad".
export class BrowserGoneError extends Error {}

const GONE_RE =
  /Target page, context or browser has been closed|Target crashed|Browser has been closed|browser has disconnected/i;

function browserGone(page: any, msg: string, shouldStop: () => boolean): boolean {
  if (shouldStop()) return true;
  if (GONE_RE.test(msg)) return true;
  try {
    if (page.isClosed()) return true;
    const browser = page.context().browser();
    if (browser && !browser.isConnected()) return true;
  } catch (_) {
    return true;
  }
  return false;
}

export async function reconcile(
  page: any,
  account: string, // login konta, na ktorym dziala ten przebieg
  shouldStop: () => boolean = () => false, // sygnal zatrzymania workera
): Promise<ReconcileResult> {
  const specs = desiredSpecs();
  if (specs.length === 0) {
    console.error(
      '[reconcile] brak dat w oknie — sprawdz POLICY (DATE_FROM/DATE_TO/LEAD_DAYS/weekdays/skipDates). Pomijam.',
    );
    return { moreWork: false, nextWakeAt: null };
  }
  const desiredIds = new Set(specs.map((s) => s.id));
  const records = await listRecords();
  const byId = new Map<string, ReservationRecord>(
    records.map((r) => [r.id, r]),
  );

  // a) sprzataj rekordy poza celem — hold sam wygasa, nie anulujemy
  let dropped = 0;
  for (const rec of records) {
    if (!desiredIds.has(rec.id)) {
      await deleteRecord(rec.id);
      await deleteGuests(rec.id);
      dropped++;
    }
  }
  if (dropped) console.log(`[reconcile] usunieto ${dropped} rekordow poza celem`);
  await pruneGuestsBefore(todayInWarsaw()); // imiona dla minionych terminow

  const now = Date.now();
  const isLive = (r?: ReservationRecord) =>
    !!r && r.status === 'active' && !!r.expiresAt && Date.parse(r.expiresAt) > now;

  // a2) patrol: dni z zywymi holdami otwieramy i sprawdzamy, czy serwer nie
  //     zwolnil naszego slotu przed expiresAt. Zwolniony hold = wygasniety
  //     (zaraz nizej trafia na liste zadan i jest odbierany). Poza oknem po polnocy.
  if (VERIFY_DAYS && msSinceMidnightWarsaw() >= MIDNIGHT_WINDOW_MS) {
    const liveByDate = new Map<string, ReservationRecord[]>();
    for (const spec of specs) {
      const r = byId.get(spec.id);
      if (!isLive(r) || !r!.bookedTime) continue;
      if (!liveByDate.has(spec.date)) liveByDate.set(spec.date, []);
      liveByDate.get(spec.date)!.push(r!);
    }
    for (const [date, recs] of liveByDate) {
      if (shouldStop()) break;
      let slots;
      try {
        slots = await probeDay(page, date);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (browserGone(page, msg, shouldStop)) {
          throw new BrowserGoneError(
            `${date}: przegladarka niedostepna${shouldStop() ? ' (zatrzymanie workera)' : ''} — ${msg.split('\n')[0]}`,
          );
        }
        console.error(`[reconcile] patrol ${date}: blad — ${msg.split('\n')[0]}`);
        continue;
      }
      if (!slots) continue;
      for (const rec of recs) {
        const s = slots.find((x) => x.time === rec.bookedTime);
        if (!s || s.available < rec.spec.quantity) continue;
        const released = {
          ...rec,
          expiresAt: new Date(now).toISOString(),
          lastError: `zwolniony przez serwer (wolne ${s.available})`,
        };
        await putRecord(released);
        byId.set(rec.id, released);
        console.log(
          `[reconcile] ${rec.id}: serwer zwolnil hold ${rec.bookedTime} (wolne ${s.available}) — odbieram`,
        );
        await notify(
          `Hold ${rec.id} (${rec.bookedTime}) zwolniony przez serwer przed czasem — odbieram [konto ${accountLabel(account)}].`,
        );
      }
    }
  }

  // b) zadania = pozycje bez zywego holdu (brak / wygasly / unavailable / failed
  //    po backoffie). Zadnego przypinania do starej godziny — bierzemy dowolny
  //    wolny slot, az kazdy dzien ma SLOTS_PER_DAY aktywnych.
  const tasks: Task[] = [];
  let nextWakeAt: number | null = null;
  const note = (t: number) => {
    if (t > now && (nextWakeAt === null || t < nextWakeAt)) nextWakeAt = t;
  };

  for (const spec of specs) {
    const rec = byId.get(spec.id);
    if (isLive(rec)) {
      note(Date.parse(rec!.expiresAt!)); // obudz sie, gdy zacznie brakowac
      continue;
    }
    if (rec && (rec.status === 'unavailable' || rec.status === 'failed')) {
      const at = rec.nextAttemptAt ? Date.parse(rec.nextAttemptAt) : now;
      if (at > now) {
        note(at);
        continue;
      }
    }
    tasks.push({ spec, rec, key: Date.parse(spec.date) });
  }

  // Tuz po polnocy (Warsaw): od NAJPOZNIEJSZEJ daty w oknie (nowy dzien wlasnie
  // sie otworzyl — wyscig). Poza tym oknem: daty rosnaco.
  const midnightRun = msSinceMidnightWarsaw() < MIDNIGHT_WINDOW_MS;
  tasks.sort((a, b) => (midnightRun ? b.key - a.key : a.key - b.key));
  if (midnightRun && tasks.length) {
    console.log('[reconcile] przebieg po polnocy — daty od najpozniejszej');
  }

  const held = specs.length - tasks.length -
    specs.filter((s) => {
      const r = byId.get(s.id);
      return !isLive(r) && !!r && (r.status === 'unavailable' || r.status === 'failed') &&
        (r.nextAttemptAt ? Date.parse(r.nextAttemptAt) : now) > now;
    }).length;

  if (tasks.length === 0) {
    console.log(
      `[reconcile] okno ${dateWindow().length} dni, cel ${specs.length}, trzymane ${held} — nic do zrobienia`,
    );
    return { moreWork: false, nextWakeAt };
  }

  console.log(
    `[reconcile] cel ${specs.length}, trzymane ${held}, do zrobienia ${tasks.length}, budzet ${CREATE_BUDGET_PER_CYCLE}`,
  );

  // Dni, na ktorych w TYM przebiegu nie znaleziono zadnej wolnej godziny —
  // pozostale sloty tego dnia pomijamy bez wchodzenia w kalendarz.
  const soldOut = new Map<string, string>(); // data -> komunikat
  let spent = 0;
  let skipped = 0;
  let processed = 0;

  for (const task of tasks) {
    if (shouldStop()) {
      console.log('[reconcile] zatrzymanie workera — przerywam przebieg');
      break;
    }
    const soldMsg = soldOut.get(task.spec.date);
    if (soldMsg !== undefined) {
      await markSoldOut(task, now, soldMsg, account);
      skipped++;
      processed++;
      continue;
    }
    if (spent >= CREATE_BUDGET_PER_CYCLE) break;

    const res = await recreateOne(page, task, now, account, shouldStop);
    spent++;
    processed++;
    if (res.noSlot) soldOut.set(task.spec.date, res.noSlot);
  }

  if (skipped) {
    console.log(
      `[reconcile] pominieto ${skipped} slotow na dniach bez wolnych terminow (${[...soldOut.keys()].join(', ')})`,
    );
  }

  return { moreWork: processed < tasks.length, nextWakeAt };
}

// Slot bez przypietej godziny na dniu, ktory w tym przebiegu okazal sie
// wyprzedany — zapis jak po nieudanej probie, ale bez wchodzenia na strone.
async function markSoldOut(
  task: Task,
  now: number,
  msg: string,
  account: string,
) {
  const { spec } = task;
  await putRecord({
    id: spec.id,
    spec,
    bookedTime: null,
    siteRef: null,
    summaryUrl: null,
    orderUrl: null,
    amount: null,
    createdAt: null,
    expiresAt: null,
    status: 'unavailable',
    attempts: 0,
    lastError: msg,
    lastRefreshAt: new Date().toISOString(),
    nextAttemptAt: new Date(now + UNAVAILABLE_RETRY_MS).toISOString(),
    account,
  });
}

async function recreateOne(
  page: any,
  task: Task,
  now: number,
  account: string,
  shouldStop: () => boolean,
): Promise<{ booked: string | null; noSlot: string | null }> {
  const { spec, rec } = task;
  const label = `${spec.date}#${spec.slot}`;

  // Strona jest zrodlem prawdy: widac wolny slot (>= QUANTITY) = bierzemy,
  // takze gdy baza ma na tej godzinie nasz hold (serwer mogl go zwolnic).
  if (rec) await putRecord({ ...rec, status: 'refreshing' });

  try {
    const hold = await makeReservation(page, spec);
    await putRecord({
      id: spec.id,
      spec,
      bookedTime: hold.bookedTime,
      siteRef: hold.siteRef,
      summaryUrl: hold.summaryUrl,
      orderUrl: hold.orderUrl,
      amount: hold.amount,
      createdAt: hold.createdAt,
      expiresAt: new Date(Date.parse(hold.createdAt) + HOLD_MS).toISOString(),
      status: 'active',
      attempts: 0,
      lastError: null,
      lastRefreshAt: new Date().toISOString(),
      nextAttemptAt: null,
      account,
      guestsUsed: hold.guestsUsed,
    });
    console.log(
      `[reconcile] OK ${label}: ${hold.bookedTime}, do zaplaty ${hold.amount}, imiona: ${hold.guestsUsed ? `${hold.guestsUsed} prawdziwe` : 'zastepcze'}, konto ${accountLabel(account)}`,
    );
    return { booked: hold.bookedTime, noSlot: null };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);

    // Przegladarka padla / zatrzymanie kontenera — to nie wina terminu.
    // Przywroc rekord sprzed proby (bez backoffu) i przerwij caly przebieg.
    if (browserGone(page, msg, shouldStop)) {
      if (rec) await putRecord(rec);
      throw new BrowserGoneError(
        `${label}: przegladarka niedostepna${shouldStop() ? ' (zatrzymanie workera)' : ''} — ${msg.split('\n')[0]}`,
      );
    }

    const unavailable = e instanceof UnavailableError;
    const attempts = unavailable ? 0 : (rec?.attempts ?? 0) + 1;
    const backoff = unavailable ? UNAVAILABLE_RETRY_MS : FAILED_RETRY_MS;

    await putRecord({
      id: spec.id,
      spec,
      bookedTime: null,
      siteRef: null,
      summaryUrl: null,
      orderUrl: null,
      amount: null,
      createdAt: null,
      expiresAt: null,
      status: unavailable ? 'unavailable' : 'failed',
      attempts,
      lastError: msg,
      lastRefreshAt: new Date().toISOString(),
      nextAttemptAt: new Date(now + backoff).toISOString(),
      account,
    });

    if (unavailable) {
      console.log(
        `[reconcile] ${label}: brak miejsc [konto ${accountLabel(account)}] — ${msg}`,
      );
    } else {
      console.error(
        `[reconcile] ${label}: blad [konto ${accountLabel(account)}] — ${msg}`,
      );
      if (attempts <= MAX_ATTEMPTS) {
        await notify(
          `Nie odtworzono ${spec.id} [konto ${accountLabel(account)}], proba ${attempts}: ${msg}`,
        );
      }
    }
    return {
      booked: null,
      noSlot: unavailable ? msg : null,
    };
  }
}
