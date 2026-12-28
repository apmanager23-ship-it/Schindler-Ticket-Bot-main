// ---------------------------------------------------------------------
//  Konfiguracja wspolna dla wszystkich modulow
// ---------------------------------------------------------------------

export const DEBUG = Deno.env.get('DEBUG') === 'true';
// Cloudflare przepuszcza tylko przegladarke z oknem (headless dostaje 403), dlatego
// domyslnie jest "headed"; na serwerze okno daje wirtualny ekran (xvfb-run).
// HEADLESS=true wylacza okno (tylko gdy strona nie jest za Cloudflare).
export const HEADLESS = Deno.env.get('HEADLESS') === 'true';
export const LOGIN = Deno.env.get('LOGIN') ?? '';
export const PASSWORD = Deno.env.get('PASSWORD') ?? '';

// Konta: #1 = LOGIN/PASSWORD, kolejne LOGIN_2/PASSWORD_2 .. LOGIN_100/PASSWORD_100
// (luki dozwolone). Worker loguje sie na biezace konto; gdy strona odrzuci
// logowanie, konto jest trwale wylaczane i bierze nastepne.
export interface Account {
  idx: number; // numer konta (1 = LOGIN/PASSWORD)
  login: string;
  password: string;
}

export const ACCOUNTS: Account[] = (() => {
  const out: Account[] = [];
  for (let i = 1; i <= 100; i++) {
    const sfx = i === 1 ? '' : `_${i}`;
    const login = (Deno.env.get(`LOGIN${sfx}`) ?? '').trim();
    const password = Deno.env.get(`PASSWORD${sfx}`) ?? '';
    if (login && password) out.push({ idx: i, login, password });
  }
  return out;
})();

// "#2 jan@x.pl" — do logow / dumpa; nieznany login (konto usuniete z env) bez numeru
export function accountLabel(login: string | null | undefined): string {
  if (!login) return '—';
  const acc = ACCOUNTS.find((a) => a.login === login);
  return acc ? `#${acc.idx} ${login}` : login;
}

// Proxy dla ruchu przegladarki (np. webshare.io). Playwright chce osobne pola.
export interface ProxyCfg {
  server: string; // http://host:port (bez danych logowania)
  username: string;
  password: string;
}

// Wpis: "ip:port:user:pass" (format listy Webshare) albo URL
// "http://user:pass@host:port/".
function parseProxy(raw: string): ProxyCfg {
  const t = raw.trim();
  if (/^[a-z]+:\/\//i.test(t)) {
    const u = new URL(t);
    return {
      server: `${u.protocol}//${u.host}`,
      username: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
    };
  }
  const [host, port, username = '', ...rest] = t.split(':');
  if (!host || !/^\d+$/.test(port ?? '')) {
    throw new Error(`proxy "${t.replace(/:[^:]*:[^:]*$/, ':***:***')}" — wymagane ip:port:user:pass albo http://user:pass@host:port/`);
  }
  return { server: `http://${host}:${port}`, username, password: rest.join(':') };
}

// PROXY_LIST: wiele proxy (jedno na linie / po przecinku / spacji). Bot przed
// startem przegladarki testuje biezace i trzyma je, dopoki odpowiada; gdy
// padnie (np. 403 ze strony) — bierze nastepne. Ma pierwszenstwo przed PROXY_URL.
// PROXY_URL: pojedyncze proxy (stare zachowanie). Brak obu = polaczenie bezposrednie.
export const PROXIES: ProxyCfg[] = (() => {
  const list = (Deno.env.get('PROXY_LIST') ?? '')
    .split(/[\s,]+/)
    .filter(Boolean);
  const raw = list.length ? list : [(Deno.env.get('PROXY_URL') ?? '').trim()].filter(Boolean);
  try {
    return raw.map(parseProxy);
  } catch (e) {
    throw new Error(`PROXY_LIST/PROXY_URL nieprawidlowy: ${e instanceof Error ? e.message : e}`);
  }
})();

// Co ile ms restartowac przegladarke (zwolnienie RAM). Restart tylko MIEDZY
// przebiegami; w miedzyczasie jedna przegladarka i sesja zyja caly czas.
export const BROWSER_RESTART_MS = Number(
  Deno.env.get('BROWSER_RESTART_MS') ?? 60 * 60_000,
);

// Plik Deno KV (SQLite) — tworzony sam, razem z katalogiem (patrz store.ts).
// Lokalnie: domyslnie ./.data/kv.sqlite (gitignorowane).
// Na Railway: KV_PATH=/data/kv.sqlite + podepnij Volume pod /data.
export const KV_PATH = Deno.env.get('KV_PATH') || './.data/kv.sqlite';

export const GROUP_URL =
  'https://bilety.mhk.pl/rezerwacja/termin.html?idl=1&idg=0&idw=2&d=3';
export const LOGIN_URL = 'https://bilety.mhk.pl/uzytkownik/login.html';

// --- strojenie utrzymywania rezerwacji ---
// Deklarowany czas zycia rezerwacji (wygasa po ~5 h). Przyblizenie.
export const HOLD_MS = Number(Deno.env.get('HOLD_MS') ?? 5 * 60 * 60_000);
// Dynamiczny sen workera: budzi sie na najblizsze wygasniecie, w tych granicach.
export const MIN_SLEEP_MS = Number(Deno.env.get('MIN_SLEEP_MS') ?? 60_000);
export const MAX_SLEEP_MS = Number(
  Deno.env.get('MAX_SLEEP_MS') ?? Deno.env.get('CYCLE_MS') ?? 15 * 60_000,
);
// Patrol dni z kompletem zywych holdow: co przebieg otwiera takie dni i sprawdza,
// czy serwer nie zwolnil naszego slotu przed expiresAt. false = wylaczony.
export const VERIFY_DAYS = (Deno.env.get('VERIFY_DAYS') ?? 'true') !== 'false';
// Po tylu nieudanych probach (blad techniczny) z rzedu -> status "failed".
export const MAX_ATTEMPTS = Number(Deno.env.get('MAX_ATTEMPTS') ?? 5);

// --- reconciler ---
// Ile rezerwacji odtwarzac / tworzyc na jeden przebieg.
export const CREATE_BUDGET_PER_CYCLE = Number(Deno.env.get('CREATE_BUDGET') ?? 5);
// Backoff: dzien bez wolnych miejsc (sprzedane) — rzadkie ponawianie.
export const UNAVAILABLE_RETRY_MS = Number(
  Deno.env.get('UNAVAILABLE_RETRY_MS') ?? 1_000,
);
// Backoff: blad techniczny.
export const FAILED_RETRY_MS = Number(
  Deno.env.get('FAILED_RETRY_MS') ?? 60 * 60_000,
);
// Ile po polnocy (Warsaw) przebiegi maja specjalna kolejnosc: najpierw nowe
// rezerwacje, poczawszy od NAJPOZNIEJSZEJ daty w oknie (nowy dzien wlasnie sie
// otworzyl — wyscig z innymi kupujacymi).
export const MIDNIGHT_WINDOW_MS = Number(
  Deno.env.get('MIDNIGHT_WINDOW_MS') ?? 5 * 60_000,
);

// ---------------------------------------------------------------------
//  Polityka: opisuje jak ma wygladac pokrycie DOWOLNEGO dnia z okna.
//  Konkretne daty/sloty nie sa nigdzie trzymane — liczy je desiredSpecs().
// ---------------------------------------------------------------------

export interface ReservationPolicy {
  dateFrom: string; // "YYYY-MM-DD" wlacznie — poczatek STALEGO okna dat
  dateTo: string; // "YYYY-MM-DD" wlacznie — koniec stalego okna
  leadDays: number; // minimum dzis + tyle (grupowe wymagaja wyprzedzenia) — blizsze daty odpadaja
  weekdays: number[]; // 0=niedziela .. 6=sobota — ktore dni obejmowac
  skipDates: string[]; // "YYYY-MM-DD" — swieta / dni zamkniecia
  slotsPerDay: number; // ile osobnych rezerwacji na dobe (rozne godziny)
  preferredTimes: string[]; // "HH:MM" — probowac w tej kolejnosci PRZED zakresem
  timeFrom: string; // "HH:MM" wlacznie — dolna granica okna godzinowego (fallback)
  timeTo: string; // "HH:MM" wlacznie — gorna granica
  quantity: number; // biletow grupowych na jedna rezerwacje
  withCertifiedGuide: boolean;
}

export const POLICY: ReservationPolicy = {
  dateFrom: (Deno.env.get('DATE_FROM') ?? '').trim(),
  dateTo: (Deno.env.get('DATE_TO') ?? '').trim(),
  leadDays: Number(Deno.env.get('LEAD_DAYS') ?? 2),
  weekdays: (Deno.env.get('WEEKDAYS') ?? '0,1,2,3,4,5,6')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6),
  skipDates: (Deno.env.get('SKIP_DATES') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  slotsPerDay: Math.max(1, Number(Deno.env.get('SLOTS_PER_DAY') ?? 1)),
  preferredTimes: (Deno.env.get('PREFERRED_TIMES') ?? '')
    .split(',')
    .map((s) => s.trim().replace(/^(\d):/, '0$1:'))
    .filter((s) => /^\d{2}:\d{2}$/.test(s)),
  timeFrom: Deno.env.get('TIME_FROM') ?? '10:00',
  timeTo: Deno.env.get('TIME_TO') ?? '14:00',
  quantity: Number(Deno.env.get('QUANTITY') ?? 15),
  withCertifiedGuide: (Deno.env.get('WITH_GUIDE') ?? 'true') === 'true',
};

// Konkretna specyfikacja jednej rezerwacji — data + indeks slotu w obrebie dnia.
export interface ReservationSpec {
  id: string; // "schindler-YYYY-MM-DD#N" — deterministyczne
  date: string; // "YYYY-MM-DD"
  slot: number; // 0-based indeks rezerwacji w obrebie dnia
  preferredTimes: string[]; // probowac w tej kolejnosci przed [timeFrom, timeTo]
  timeFrom: string;
  timeTo: string;
  quantity: number;
  withCertifiedGuide: boolean;
}

export function specForDate(date: string, slot = 0): ReservationSpec {
  return {
    id: `schindler-${date}#${slot}`,
    date,
    preferredTimes: POLICY.preferredTimes,
    slot,
    timeFrom: POLICY.timeFrom,
    timeTo: POLICY.timeTo,
    quantity: POLICY.quantity,
    withCertifiedGuide: POLICY.withCertifiedGuide,
  };
}

// ---------------------------------------------------------------------
//  Kalendarz (strefa Europe/Warsaw — muzeum jest w Krakowie)
// ---------------------------------------------------------------------

export function todayInWarsaw(): string {
  // en-CA => "YYYY-MM-DD"
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Warsaw' });
}

export function addDays(dateStr: string, n: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`); // poludnie UTC => brak potkniec na DST
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function weekday(dateStr: string): number {
  return new Date(`${dateStr}T12:00:00Z`).getUTCDay();
}

// Polnoc lokalna (Europe/Warsaw) danego dnia jako epoch ms.
// Offset liczony z poludnia UTC, zeby ominac przejscia DST (w Polsce zmiana
// o 03:00, nie o polnocy).
function warsawMidnightMs(dateStr: string): number {
  const hourAtNoonUtc = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Warsaw',
      hour: '2-digit',
      hour12: false,
    }).format(new Date(`${dateStr}T12:00:00Z`)),
  );
  const offsetH = hourAtNoonUtc - 12; // +1 (CET) lub +2 (CEST)
  return Date.parse(`${dateStr}T00:00:00Z`) - offsetH * 3_600_000;
}

// Najblizsza polnoc (Warsaw) — worker celuje dokladnie w ten moment, bo
// wtedy pojawiaja sie sloty na kolejny dzien okna.
export function nextMidnightWarsawMs(): number {
  return warsawMidnightMs(addDays(todayInWarsaw(), 1));
}

// Ile ms minelo od ostatniej polnocy (Warsaw).
export function msSinceMidnightWarsaw(): number {
  return Date.now() - warsawMidnightMs(todayInWarsaw());
}

// Walidacja stalego okna dat — null gdy OK, inaczej opis bledu.
export function dateWindowError(): string | null {
  const re = /^\d{4}-\d{2}-\d{2}$/;
  const valid = (s: string) => {
    if (!re.test(s)) return false;
    const d = new Date(`${s}T12:00:00Z`);
    return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  };
  if (!valid(POLICY.dateFrom)) return `DATE_FROM="${POLICY.dateFrom}" — wymagane YYYY-MM-DD`;
  if (!valid(POLICY.dateTo)) return `DATE_TO="${POLICY.dateTo}" — wymagane YYYY-MM-DD`;
  if (POLICY.dateFrom > POLICY.dateTo) return `DATE_FROM (${POLICY.dateFrom}) > DATE_TO (${POLICY.dateTo})`;
  return null;
}

// Daty w STALYM oknie [DATE_FROM, DATE_TO] po filtrach — rosnaco. Okno sie nie
// przesuwa; odpadaja tylko daty blizsze niz dzis+leadDays (za pozno na grupe).
export function dateWindow(today: string = todayInWarsaw()): string[] {
  if (dateWindowError()) return [];
  const out: string[] = [];
  const earliest = addDays(today, POLICY.leadDays);
  for (let d = POLICY.dateFrom; d <= POLICY.dateTo; d = addDays(d, 1)) {
    if (d < earliest) continue;
    if (!POLICY.weekdays.includes(weekday(d))) continue;
    if (POLICY.skipDates.includes(d)) continue;
    out.push(d);
  }
  return out;
}

// Wszystkie rezerwacje, ktore POWINNY istniec: kazdy dzien okna x slotsPerDay.
// Rosnaco: najpierw po dacie, potem po indeksie slotu.
export function desiredSpecs(today: string = todayInWarsaw()): ReservationSpec[] {
  const out: ReservationSpec[] = [];
  for (const date of dateWindow(today)) {
    for (let n = 0; n < POLICY.slotsPerDay; n++) out.push(specForDate(date, n));
  }
  return out;
}
