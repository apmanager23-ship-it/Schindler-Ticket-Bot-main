// ---------------------------------------------------------------------
//  Reconciler — jedyna operacja utrzymywania rezerwacji.
//  Cel = desiredSpecs(): kazdy dzien okna x SLOTS_PER_DAY rezerwacji.
//
//  Kluczowe ograniczenie: nie da sie trzymac dwoch nakladajacych sie holdow
//  na to samo miejsce. Rekordu, ktorego hold jeszcze zyje (expiresAt w
//  przyszlosci), NIE ruszamy. Odtwarzamy dopiero po wygasnieciu.
//
//  Co przebieg:
//    a) kasuje rekordy poza celem (data minela / zmiana okna / mniejszy SLOTS_PER_DAY),
//    b) buduje liste "do zrobienia" = pozycje BEZ zywego holdu, wg pilnosci:
//         tier 0: rekord wygasly (expiresAt + grace juz minal) lub "refreshing"
//                 — sort rosnaco po expiresAt (najwczesniej wygasle pierwsze),
//         tier 1: brak rekordu (nowy dzien okna) — sort po dacie,
//         tier 2: unavailable / failed po backoffie,
//    c) odtwarza max CREATE_BUDGET_PER_CYCLE, dla istniejacych z exactTime.
//       Gdy na danym dniu nie ma zadnej wolnej godziny, pozostale sloty tego
//       dnia (bez przypietej godziny) oznacza "brak miejsc" bez wchodzenia
//       na strone i bez zuzywania budzetu.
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
  LOST_RETRY_MS,
  MAX_ATTEMPTS,
  MIDNIGHT_WINDOW_MS,
  msSinceMidnightWarsaw,
  RECREATE_GRACE_MS,
  ReservationSpec,
  UNAVAILABLE_RETRY_MS,
} from './config.ts';
import { makeReservation, UnavailableError } from './flow.ts';
import {
  deleteGuests,
  deleteRecord,
  listRecords,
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
  tier: 0 | 1 | 2;
  key: number; // sort w obrebie tier (ms)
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

  const now = Date.now();

  // zajete godziny per dzien (wszystkie rekordy celu z bookedTime — exactTime
  // pinuje slot danego rekordu, wiec sasiadom trzeba go omijac)
  const usedByDate = new Map<string, Set<string>>();
  for (const rec of records) {
    if (!desiredIds.has(rec.id) || !rec.bookedTime) continue;
    if (!usedByDate.has(rec.spec.date)) usedByDate.set(rec.spec.date, new Set());
    usedByDate.get(rec.spec.date)!.add(rec.bookedTime);
  }

  // b) lista do zrobienia + najblizszy moment kolejnej roboty
  const tasks: Task[] = [];
  let nextWakeAt: number | null = null;
  const note = (t: number) => {
    if (t > now && (nextWakeAt === null || t < nextWakeAt)) nextWakeAt = t;
  };

  for (const spec of specs) {
    const rec = byId.get(spec.id);

    if (!rec) {
      tasks.push({ spec, tier: 1, key: Date.parse(spec.date) });
      continue;
    }

    if (rec.status === 'refreshing') {
      tasks.push({
        spec,
        rec,
        tier: 0,
        key: rec.expiresAt ? Date.parse(rec.expiresAt) : 0,
      });
      continue;
    }

    if (rec.status === 'active') {
      const exp = rec.expiresAt ? Date.parse(rec.expiresAt) : now;
      if (exp + RECREATE_GRACE_MS <= now) {
        tasks.push({ spec, rec, tier: 0, key: exp });
      } else {
        note(exp + RECREATE_GRACE_MS);
      }
      continue;
    }

    // unavailable / failed
    const at = rec.nextAttemptAt ? Date.parse(rec.nextAttemptAt) : now;
    if (at <= now) tasks.push({ spec, rec, tier: 2, key: at });
    else note(at);
  }

  // Tuz po polnocy (Warsaw): najpierw NOWE rezerwacje (tier 1), poczawszy od
  // najpozniejszej daty w oknie — nowy dzien wlasnie sie otworzyl, trwa wyscig.
  // Poza tym oknem: normalnie (tier 0 -> 1 -> 2, w obrebie tier rosnaco).
  const midnightRun = msSinceMidnightWarsaw() < MIDNIGHT_WINDOW_MS;
  const rank = (t: Task): [number, number] => {
    if (midnightRun) {
      if (t.tier === 1) return [0, -t.key]; // nowe pierwsze, najpozniejsza data
      if (t.tier === 0) return [1, t.key];
      return [2, t.key];
    }
    return [t.tier, t.key];
  };
  tasks.sort((a, b) => {
    const [pa, ka] = rank(a);
    const [pb, kb] = rank(b);
    return pa - pb || ka - kb;
  });
  if (midnightRun && tasks.some((t) => t.tier === 1)) {
    console.log('[reconcile] przebieg po polnocy — nowe daty od najpozniejszej');
  }

  const held = records.filter(
    (r) =>
      desiredIds.has(r.id) &&
      r.status === 'active' &&
      r.expiresAt &&
      Date.parse(r.expiresAt) > now,
  ).length;

  if (tasks.length === 0) {
    console.log(
      `[reconcile] okno ${dateWindow().length} dni, cel ${specs.length}, trzymane ${held} — nic pilnego`,
    );
    return { moreWork: false, nextWakeAt };
  }

  console.log(
    `[reconcile] cel ${specs.length}, trzymane ${held}, do zrobienia ${tasks.length}, budzet ${CREATE_BUDGET_PER_CYCLE}`,
  );

  // Dni, na ktorych w TYM przebiegu wyszukiwanie dowolnej wolnej godziny nic
  // nie znalazlo — kolejne sloty bez przypietej godziny widzialyby to samo
  // (maja tyle samo lub wiecej wykluczen), wiec nie wchodzimy dla nich znowu
  // w kalendarz. Sloty z exactTime (nasz wygasly hold) probujemy normalnie.
  const soldOut = new Map<string, string>(); // data -> komunikat
  let spent = 0;
  let skipped = 0;
  let processed = 0;

  for (const task of tasks) {
    if (shouldStop()) {
      console.log('[reconcile] zatrzymanie workera — przerywam przebieg');
      break;
    }
    const generic = !task.rec?.bookedTime;
    const soldMsg = soldOut.get(task.spec.date);
    if (generic && soldMsg !== undefined) {
      await markSoldOut(task, now, soldMsg, account);
      skipped++;
      processed++;
      continue;
    }
    if (spent >= CREATE_BUDGET_PER_CYCLE) break;

    if (!usedByDate.has(task.spec.date)) {
      usedByDate.set(task.spec.date, new Set());
    }
    const used = usedByDate.get(task.spec.date)!;
    const res = await recreateOne(page, task, now, used, account, shouldStop);
    spent++;
    processed++;
    if (res.booked) used.add(res.booked);
    if (generic && res.noSlot) soldOut.set(task.spec.date, res.noSlot);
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
  const { spec, rec } = task;
  await putRecord({
    id: spec.id,
    spec,
    bookedTime: rec?.bookedTime ?? null,
    siteRef: rec?.siteRef ?? null,
    summaryUrl: rec?.summaryUrl ?? null,
    orderUrl: rec?.orderUrl ?? null,
    amount: rec?.amount ?? null,
    createdAt: rec?.createdAt ?? null,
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
  usedTimes: Set<string>,
  account: string,
  shouldStop: () => boolean,
): Promise<{ booked: string | null; noSlot: string | null }> {
  const { spec, rec } = task;
  const label = `${spec.date}#${spec.slot}`;
  const wasHeld = !!rec &&
    (rec.status === 'active' || rec.status === 'refreshing');

  // Istniejacy rekord: celuj w jego godzine (exactTime). Nowy: wybierz wolna,
  // omijajac godziny zajete przez rodzenstwo tego samego dnia.
  const opts = rec?.bookedTime
    ? { exactTime: rec.bookedTime }
    : { excludeTimes: [...usedTimes] };

  if (rec) await putRecord({ ...rec, status: 'refreshing' });

  try {
    const hold = await makeReservation(page, spec, opts);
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
    });
    console.log(
      `[reconcile] OK ${label}: ${hold.bookedTime}, do zaplaty ${hold.amount}, konto ${accountLabel(account)}`,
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
    const backoff = !unavailable
      ? FAILED_RETRY_MS
      : wasHeld
      ? LOST_RETRY_MS // nasze miejsce — probuj czesto je odzyskac
      : UNAVAILABLE_RETRY_MS; // nowy dzien, sprzedane

    await putRecord({
      id: spec.id,
      spec,
      bookedTime: rec?.bookedTime ?? null,
      siteRef: rec?.siteRef ?? null,
      summaryUrl: rec?.summaryUrl ?? null,
      orderUrl: rec?.orderUrl ?? null,
      amount: rec?.amount ?? null,
      createdAt: rec?.createdAt ?? null,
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
        `[reconcile] ${label}: brak miejsc${wasHeld ? ' (stracone w luce)' : ''} [konto ${accountLabel(account)}] — ${msg}`,
      );
      if (wasHeld) {
        await notify(
          `Stracono miejsca ${spec.id} [konto ${accountLabel(account)}]: ${msg}`,
        );
      }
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
      noSlot: unavailable && !opts.exactTime ? msg : null,
    };
  }
}
