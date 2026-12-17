// ---------------------------------------------------------------------
//  Prosty panel web serwowany z tego samego procesu co worker.
//  Zakladki:
//    dump    — stan KV, auto-odswiezanie 30 s
//    goscie  — "Przypisanie gosci": wybor TERMINU (dzien + godzina) +
//              GUEST_MIN..GUEST_MAX par imie/nazwisko (niezalezne od QUANTITY),
//              zapis do KV (["guestsAt", date, time]). Bot wpisuje je w koszyku
//              przy tworzeniu holdu; lista pokazuje, ktore holdy je maja.
//  Deno.serve jest nieblokujace — petla workera dziala dalej.
//  UI_TOKEN (opcjonalny) -> wymagane ?token=... albo naglowek Bearer,
//  dotyczy tez zapisu (POST).
// ---------------------------------------------------------------------

import { accountLabel } from './config.ts';
import { guestsInDb, guestsStatus, renderDump } from './report.ts';
import {
  getGuestsAt,
  listGuestsAt,
  listRecords,
  putGuestsAt,
} from './store.ts';

const TOKEN = Deno.env.get('UI_TOKEN') ?? '';
const QS = TOKEN ? `&token=${encodeURIComponent(TOKEN)}` : '';

// Lista gosci do faktycznej (platnej) rezerwacji — niezalezna od QUANTITY.
const GUEST_MIN = Number(Deno.env.get('GUESTS_MIN') ?? 15);
const GUEST_MAX = Number(Deno.env.get('GUESTS_MAX') ?? 25);

const esc = (s: string) =>
  s.replace(
    /[&<>"]/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string,
  );

const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

function shell(tab: string, inner: string): string {
  const link = (id: string, label: string) =>
    `<a class="${tab === id ? 'on' : ''}" href="?tab=${id}${QS}">${label}</a>`;
  return `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${tab === 'dump' ? '<meta http-equiv="refresh" content="30">' : ''}
<title>Schindler bot</title>
<style>
  :root{color-scheme:light dark}
  body{margin:0;font:14px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
  nav{display:flex;gap:.25rem;padding:.5rem;border-bottom:1px solid #8886;position:sticky;top:0;background:Canvas}
  nav a{padding:.35rem .8rem;text-decoration:none;border-radius:.4rem;color:inherit}
  nav a.on{background:#8883;font-weight:600}
  main{padding:1rem;overflow:auto}
  pre{margin:0;white-space:pre}
  label{display:block;margin-bottom:.6rem}
  select,input,button{font:inherit}
  select{padding:.25rem}
  table{border-collapse:collapse;margin:.5rem 0}
  th,td{padding:.15rem .4rem;text-align:left}
  td input{padding:.2rem .35rem;width:12rem}
  .btns{display:flex;gap:.5rem;align-items:center;margin-top:.6rem}
  button{padding:.35rem .9rem;cursor:pointer;border-radius:.4rem}
  #msg{opacity:.75}
  .hint{opacity:.6;margin:.3rem 0}
  details.bulk{margin:.4rem 0}
  details.bulk summary{cursor:pointer}
  textarea{font:inherit;width:100%;max-width:32rem;margin:.4rem 0;display:block}
</style>
<nav>${link('dump', 'dump')}${link('goscie', 'Przypisanie gości')}</nav>
<main>${inner}</main>`;
}

async function guestPage(): Promise<string> {
  const now = Date.now();
  const recs = await listRecords();
  const ga = await listGuestsAt();
  const gdb = guestsInDb(ga);

  // terminy: zywe holdy + terminy z zapisanymi imionami (takze bez holdu)
  type Term = { date: string; time: string; label: string };
  const terms = new Map<string, Term>();
  for (const r of recs) {
    const live = r.status === 'active' && !!r.expiresAt &&
      Date.parse(r.expiresAt) > now;
    if (!live || !r.bookedTime) continue;
    const key = `${r.spec.date} ${r.bookedTime}`;
    const nr = r.siteRef ?? '(brak nr)';
    const acc = r.account ? `, konto ${accountLabel(r.account)}` : '';
    terms.set(key, {
      date: r.spec.date,
      time: r.bookedTime,
      label: `${key} — hold ${nr}${acc} — imiona: ${guestsStatus(r, gdb).text}`,
    });
  }
  for (const g of ga) {
    const key = `${g.date} ${g.time}`;
    if (terms.has(key)) continue;
    terms.set(key, {
      date: g.date,
      time: g.time,
      label: `${key} — bez holdu — w bazie ${g.set.names.length} imion (wejda przy wzieciu)`,
    });
  }
  const opts = [...terms.values()]
    .sort((a, b) => (a.date + a.time).localeCompare(b.date + b.time))
    .map((t) => `<option value="${esc(t.date)}|${esc(t.time)}">${esc(t.label)}</option>`)
    .join('');

  const rows = Array.from({ length: GUEST_MAX }, (_, i) =>
    `<tr class="g-row"${i >= GUEST_MIN ? ' hidden' : ''}><td>${i + 1}</td>` +
    `<td><input class="g-first" autocomplete="off"></td>` +
    `<td><input class="g-last" autocomplete="off"></td></tr>`
  ).join('');

  const script = `
var MIN = ${GUEST_MIN}, MAX = ${GUEST_MAX};
var TOKEN = ${JSON.stringify(TOKEN)};
var sel = document.getElementById('res');
var form = document.getElementById('gform');
var msg = document.getElementById('msg');
var firsts = [].slice.call(document.querySelectorAll('.g-first'));
var lasts = [].slice.call(document.querySelectorAll('.g-last'));
var rowsEls = [].slice.call(document.querySelectorAll('.g-row'));
var vis = MIN;

function api(params){
  var u = new URL('/api/guests', location.origin);
  if (params) for (var k in params) u.searchParams.set(k, params[k]);
  if (TOKEN) u.searchParams.set('token', TOKEN);
  return u.toString();
}
function showRows(n){
  vis = Math.max(MIN, Math.min(MAX, n));
  for (var i=0;i<MAX;i++) rowsEls[i].hidden = i >= vis;
}
function setRows(names){
  for (var i=0;i<MAX;i++){
    firsts[i].value = (names[i] && names[i].first) || '';
    lasts[i].value = (names[i] && names[i].last) || '';
  }
  showRows(names.length);
}
// Zbiera kompletne pary (oba pola). bad = numer wiersza z jednym polem.
function collect(){
  var out = [], bad = 0;
  for (var i=0;i<MAX;i++){
    var f = firsts[i].value.trim(), l = lasts[i].value.trim();
    if (!f && !l) continue;
    if (!f || !l){ bad = i+1; break; }
    out.push({first:f, last:l});
  }
  return { out: out, bad: bad };
}

// Parsuje blok z Excela: wiersze przez \\n, kolumny przez \\t.
// Jedna kolumna ("Jan Kowalski") -> podzial na pierwszej spacji.
function parseBlock(text){
  var lines = text.replace(/\\r/g,'').split('\\n');
  var out = [];
  for (var i=0;i<lines.length;i++){
    if (!lines[i].trim()) continue;
    var cells = lines[i].split('\\t');
    if (cells.length === 1){
      var m = cells[0].trim().match(/^(\\S+)\\s+(.+)$/);
      cells = m ? [m[1], m[2]] : [cells[0].trim(), ''];
    }
    out.push({ first:(cells[0]||'').trim(), last:(cells[1]||'').trim() });
  }
  return out;
}
// Wpisuje pary od wiersza r0; c0=1 => start w kolumnie nazwiska.
function distribute(pairs, r0, c0){
  var n = 0;
  for (var k=0; k<pairs.length && (r0+k)<MAX; k++){
    var r = r0 + k;
    if (c0 === 1){
      lasts[r].value = pairs[k].first || pairs[k].last;
    } else {
      firsts[r].value = pairs[k].first;
      if (pairs[k].last) lasts[r].value = pairs[k].last;
    }
    n++;
  }
  if (r0 + n > vis) showRows(r0 + n);
  return n;
}
function onPaste(e){
  var cb = e.clipboardData || window.clipboardData;
  var txt = cb ? cb.getData('text') : '';
  if (!/[\\t\\n]/.test(txt)) return; // pojedyncza wartosc -> normalne wklejenie
  e.preventDefault();
  var col = e.target.classList.contains('g-last') ? 1 : 0;
  var arr = col === 1 ? lasts : firsts;
  var row = arr.indexOf(e.target);
  if (row < 0) row = 0;
  var n = distribute(parseBlock(txt), row, col);
  msg.textContent = 'wklejono ' + n + ' wierszy';
}
for (var pi=0; pi<firsts.length; pi++){
  firsts[pi].addEventListener('paste', onPaste);
  lasts[pi].addEventListener('paste', onPaste);
}
document.getElementById('spread').addEventListener('click', function(){
  var pairs = parseBlock(document.getElementById('bulk').value);
  if (!pairs.length){ msg.textContent = 'pole puste'; return; }
  msg.textContent = 'rozlozono ' + distribute(pairs, 0, 0) + ' wierszy';
});
document.getElementById('addrow').addEventListener('click', function(){ showRows(vis+1); });
document.getElementById('delrow').addEventListener('click', function(){
  if (vis <= MIN) return;
  firsts[vis-1].value = ''; lasts[vis-1].value = '';
  showRows(vis-1);
});

function term(){ var p = sel.value.split('|'); return {date:p[0], time:p[1]}; }
document.getElementById('madd').addEventListener('click', function(){
  var d = document.getElementById('mdate').value, t = document.getElementById('mtime').value;
  if (!/^\\d{4}-\\d{2}-\\d{2}$/.test(d) || !/^\\d{2}:\\d{2}$/.test(t)){ alert('Podaj date i godzine.'); return; }
  var v = d + '|' + t, found = false;
  for (var i=0;i<sel.options.length;i++) if (sel.options[i].value === v) found = true;
  if (!found){
    var o = document.createElement('option');
    o.value = v; o.textContent = d + ' ' + t + ' — nowy termin';
    sel.appendChild(o);
  }
  sel.value = v;
  sel.dispatchEvent(new Event('change'));
});
sel.addEventListener('change', function(){
  msg.textContent = '';
  if (!sel.value){ form.hidden = true; return; }
  form.hidden = false;
  fetch(api(term())).then(function(r){return r.json();})
    .then(function(d){ setRows(d.names || []); })
    .catch(function(){ msg.textContent = 'blad wczytywania'; });
});
document.getElementById('save').addEventListener('click', function(){
  var c = collect();
  if (c.bad){ alert('Wiersz ' + c.bad + ': uzupelnij imie i nazwisko.'); return; }
  if (c.out.length < MIN || c.out.length > MAX){
    alert('Podaj od ' + MIN + ' do ' + MAX + ' kompletnych par (masz ' + c.out.length + ').');
    return;
  }
  var opt = sel.options[sel.selectedIndex].textContent;
  if (!confirm('Zapisac ' + c.out.length + ' gosci dla: ' + opt + ' ?')) return;
  fetch(api(), {method:'POST', headers:{'content-type':'application/json'},
    body: JSON.stringify({date: term().date, time: term().time, names: c.out})})
    .then(function(r){ return r.json().then(function(d){ return {ok:r.ok, d:d}; }); })
    .then(function(x){ msg.textContent = x.ok ? 'zapisano' : ('blad: ' + (x.d.error||'')); })
    .catch(function(){ msg.textContent = 'blad zapisu'; });
});
document.getElementById('clear').addEventListener('click', function(){
  if (!confirm('Wyczyscic formularz? Niezapisane dane przepadna.')) return;
  setRows([]);
  document.getElementById('bulk').value = '';
  msg.textContent = 'wyczyszczono — pamietaj zapisac';
});
`;

  return `<label>Termin (dzień + godzina):
  <select id="res"><option value="">— wybierz —</option>${opts}</select>
</label>
<div class="btns">lub nowy termin:
  <input type="date" id="mdate"> <input type="time" id="mtime">
  <button type="button" id="madd">Dodaj</button>
</div>
<p class="hint">Imiona przypisane do terminu (dzień + godzina) trafiają do koszyka przy tworzeniu holdu. Hold utworzony wcześniej z imionami zastępczymi nie zmieni się — prawdziwe imiona wejdą przy kolejnym wzięciu tego terminu.</p>
<form id="gform" hidden>
  <details class="bulk">
    <summary>Wklej z Excela (imię&nbsp;⭾&nbsp;nazwisko, po jednym na wiersz)</summary>
    <textarea id="bulk" rows="6" placeholder="Jan&#9;Kowalski&#10;Anna&#9;Nowak"></textarea>
    <button type="button" id="spread">Rozłóż</button>
  </details>
  <p class="hint">Albo kliknij pierwszą komórkę i wklej cały blok (Ctrl+V). Wymagane ${GUEST_MIN}–${GUEST_MAX} osób.</p>
  <table><thead><tr><th>#</th><th>Imię</th><th>Nazwisko</th></tr></thead>
  <tbody>${rows}</tbody></table>
  <div class="btns">
    <button type="button" id="addrow">+ wiersz</button>
    <button type="button" id="delrow">− wiersz</button>
  </div>
  <div class="btns">
    <button type="button" id="save">Zapisz</button>
    <button type="button" id="clear">Wyczyść</button>
    <span id="msg"></span>
  </div>
</form>
<script>${script}</script>`;
}

async function handleGuestsApi(req: Request): Promise<Response> {
  const okDate = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d);
  const okTime = (t: string) => /^\d{2}:\d{2}$/.test(t);
  if (req.method === 'GET') {
    const q = new URL(req.url).searchParams;
    const date = q.get('date') ?? '';
    const time = q.get('time') ?? '';
    if (!okDate(date) || !okTime(time)) return json({ error: 'zly termin' }, 400);
    const g = await getGuestsAt(date, time);
    return json({ names: g?.names ?? [] });
  }
  if (req.method === 'POST') {
    let body: { date?: unknown; time?: unknown; names?: unknown };
    try {
      body = await req.json();
    } catch {
      return json({ error: 'zly JSON' }, 400);
    }
    const date = String(body?.date ?? '');
    const time = String(body?.time ?? '');
    if (!okDate(date) || !okTime(time)) return json({ error: 'zly termin' }, 400);
    const raw = Array.isArray(body?.names) ? body.names : [];
    const names = raw
      .map((n) => ({
        first: String((n as { first?: unknown })?.first ?? '').trim().slice(0, 100),
        last: String((n as { last?: unknown })?.last ?? '').trim().slice(0, 100),
      }))
      .filter((n) => n.first || n.last);
    if (
      names.length < GUEST_MIN ||
      names.length > GUEST_MAX ||
      names.some((n) => !n.first || !n.last)
    ) {
      return json(
        { error: `wymagane ${GUEST_MIN}–${GUEST_MAX} kompletnych par` },
        400,
      );
    }
    await putGuestsAt(date, time, { names, updatedAt: new Date().toISOString() });
    return json({ ok: true });
  }
  return new Response('metoda', { status: 405 });
}

export function startWeb() {
  const port = Number(Deno.env.get('PORT') ?? 8080);

  Deno.serve(
    {
      port,
      hostname: '0.0.0.0',
      onListen: ({ port }) => console.log(`[web] nasluch na :${port}`),
    },
    async (req) => {
      const url = new URL(req.url);

      if (TOKEN) {
        const given = url.searchParams.get('token') ??
          req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '';
        if (given !== TOKEN) return new Response('brak dostepu', { status: 403 });
      }

      if (url.pathname === '/api/guests') return handleGuestsApi(req);

      if (url.pathname === '/dump.txt') {
        return new Response(await renderDump(), {
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      }

      const tab = url.searchParams.get('tab') === 'goscie' ? 'goscie' : 'dump';
      const inner = tab === 'goscie'
        ? await guestPage()
        : `<pre>${esc(await renderDump())}</pre>`;

      return new Response(shell(tab, inner), {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    },
  );
}
