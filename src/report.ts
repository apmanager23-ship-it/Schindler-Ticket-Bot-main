// ---------------------------------------------------------------------
//  Renderowanie stanu KV do tekstu.
//  Uzywane przez `deno task dump` oraz (testowo) przez workera do wyslania
//  zrzutu na Telegram — patrz DEBUG_DUMP_NOTIFY w worker.ts.
// ---------------------------------------------------------------------

import { accountLabel, ACCOUNTS, dateWindow, desiredSpecs } from './config.ts';
import {
  getCurrentAccount,
  listAccountStates,
  listRecords,
  ReservationStatus,
} from './store.ts';

// epoch ms -> "17:30" (dzis) albo "16.12 17:30" (inny dzien), strefa Warsaw
function fmtTime(ms: number): string {
  const tz = { timeZone: 'Europe/Warsaw' } as const;
  const day = (t: number) => new Date(t).toLocaleDateString('en-CA', tz);
  const hm = new Date(ms).toLocaleTimeString('pl-PL', {
    ...tz,
    hour: '2-digit',
    minute: '2-digit',
  });
  if (day(ms) === day(Date.now())) return hm;
  const [, m, d] = day(ms).split('-');
  return `${d}.${m} ${hm}`;
}

// ms -> "45 min" / "3 h 20 min"
function fmtIn(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60000));
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return min % 60 ? `${h} h ${min % 60} min` : `${h} h`;
}

// ISO -> "2026-12-15 17:30" (Warsaw)
function fmt(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('sv-SE', {
    timeZone: 'Europe/Warsaw',
    dateStyle: 'short',
    timeStyle: 'short',
  });
}

// Etykiety statusow po polsku (wartosc w KV zostaje ang. — bez migracji).
export const STATUS_PL: Record<ReservationStatus, string> = {
  active: 'aktywna',
  refreshing: 'odtwarzanie',
  unavailable: 'brak miejsc',
  failed: 'blad',
};

export async function renderDump(): Promise<string> {
  const recs = (await listRecords()).sort(
    (a, b) =>
      a.spec.date.localeCompare(b.spec.date) || a.spec.slot - b.spec.slot,
  );
  const now = Date.now();
  const lines: string[] = [];

  const count: Record<ReservationStatus, number> = {
    active: 0,
    refreshing: 0,
    unavailable: 0,
    failed: 0,
  };

  // nastepna proba: dla "brak miejsc"/"blad" wg nextAttemptAt, dla
  // przerwanego "odtwarzanie" od razu; aktywne — po wygasnieciu (kolumna wygasa)
  const nextAttempt = (r: typeof recs[number]): number | null => {
    if (r.status === 'active') return null;
    if (r.status === 'refreshing') return now;
    return r.nextAttemptAt ? Date.parse(r.nextAttemptAt) : now;
  };
  let dueNow = 0;
  let nearestFuture: number | null = null;

  for (const r of recs) {
    count[r.status]++;
    const exp = r.expiresAt
      ? `${Math.round((Date.parse(r.expiresAt) - now) / 60000)} min`
      : '—';
    const na = nextAttempt(r);
    let naTxt = '—';
    if (na !== null) {
      if (na <= now) {
        naTxt = 'teraz';
        dueNow++;
      } else {
        naTxt = `${fmtTime(na)} (za ${fmtIn(na - now)})`;
        if (nearestFuture === null || na < nearestFuture) nearestFuture = na;
      }
    }
    lines.push(
      `${r.spec.date} ${(r.bookedTime ?? '--:--')}  #${r.spec.slot}  ` +
        `${STATUS_PL[r.status].padEnd(12)} ${(r.siteRef ?? '—').padEnd(14)} ` +
        `wygasa: ${exp.padStart(8)}  nastepna proba: ${naTxt.padEnd(24)} ` +
        `proby=${r.attempts}  konto=${accountLabel(r.account)}` +
        (r.lastError ? `  (${r.lastError.slice(0, 60)})` : ''),
    );
  }

  let held = 0;
  let overdue = 0;
  for (const r of recs) {
    if (r.status !== 'active' && r.status !== 'refreshing') continue;
    if (r.expiresAt && Date.parse(r.expiresAt) > now) held++;
    else overdue++;
  }

  const nextExp = recs
    .filter(
      (r) =>
        r.status === 'active' && r.expiresAt && Date.parse(r.expiresAt) > now,
    )
    .map((r) => Date.parse(r.expiresAt as string) - now)
    .sort((a, b) => a - b)[0];

  lines.push(
    `\nokno ${dateWindow().length} dni | cel ${desiredSpecs().length} | aktywne ${held} | ` +
      `przeterminowane ${overdue} | brak miejsc ${count.unavailable} | bledy ${count.failed}` +
      (nextExp !== undefined
        ? ` | najblizsze wygasniecie za ${Math.round(nextExp / 60000)} min`
        : '') +
      `\nproby: do zrobienia teraz ${dueNow}` +
      (nearestFuture !== null
        ? ` | najblizsza zaplanowana ${fmtTime(nearestFuture)} (za ${fmtIn(nearestFuture - now)})`
        : ''),
  );

  // konta: biezace / wlaczone / wylaczone (+ powod)
  const current = await getCurrentAccount();
  const states = new Map((await listAccountStates()).map((s) => [s.login, s]));
  lines.push('\nkonta:');
  for (const a of ACCOUNTS) {
    const s = states.get(a.login);
    const held = recs.filter(
      (r) =>
        r.account === a.login && r.status === 'active' && r.expiresAt &&
        Date.parse(r.expiresAt) > now,
    ).length;
    const state = s?.disabled
      ? `WYLACZONE od ${fmt(s.disabledAt)} — ${s.reason ?? ''}`
      : a.login === current
      ? `biezace (ostatnie logowanie ${fmt(s?.lastLoginAt ?? null)})`
      : s?.lastLoginAt
      ? `wlaczone (ostatnie logowanie ${fmt(s.lastLoginAt)})`
      : 'wlaczone (jeszcze nieuzywane)';
    lines.push(`  ${accountLabel(a.login).padEnd(30)} aktywne holdy: ${held}  ${state}`);
  }

  return lines.join('\n');
}
