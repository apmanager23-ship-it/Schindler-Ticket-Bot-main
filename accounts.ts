// Konta logowania w KV.
//   deno task accounts                 — lista kont i ich stan
//   deno task accounts reset <login>   — wlacz ponownie wylaczone konto
//   deno task accounts reset all       — wlacz wszystkie
import { accountLabel, ACCOUNTS } from './src/config.ts';
import {
  deleteAccountState,
  getCurrentAccount,
  listAccountStates,
} from './src/store.ts';

const [cmd, arg] = Deno.args;

if (cmd === 'reset') {
  if (!arg) {
    console.error('uzycie: deno task accounts reset <login|all>');
    Deno.exit(1);
  }
  const states = await listAccountStates();
  const targets = arg === 'all'
    ? states.filter((s) => s.disabled)
    : states.filter((s) => s.login === arg);
  if (targets.length === 0) {
    console.log(arg === 'all' ? 'brak wylaczonych kont.' : `brak stanu dla "${arg}" w KV.`);
    Deno.exit(0);
  }
  for (const s of targets) {
    await deleteAccountState(s.login);
    console.log(`wlaczono: ${accountLabel(s.login)}`);
  }
  Deno.exit(0);
}

const current = await getCurrentAccount();
const states = new Map((await listAccountStates()).map((s) => [s.login, s]));
for (const a of ACCOUNTS) {
  const s = states.get(a.login);
  const flag = a.login === current ? ' (biezace)' : '';
  const state = s?.disabled
    ? `WYLACZONE ${s.disabledAt} — ${s.reason}`
    : `wlaczone, ostatnie logowanie: ${s?.lastLoginAt ?? '—'}`;
  console.log(`${accountLabel(a.login)}${flag}: ${state}`);
}
