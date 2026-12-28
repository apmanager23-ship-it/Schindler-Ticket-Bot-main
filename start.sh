#!/bin/sh
# Start workera pod wirtualnym ekranem (Cloudflare blokuje headless).
# Xvfb odpalany bezposrednio (xvfb-run potrafi wisiec w kontenerze bez logow).
echo "[start] Xvfb=$(command -v Xvfb || echo BRAK) deno=$(command -v deno || echo BRAK) PORT=${PORT:-brak}"
if command -v Xvfb >/dev/null 2>&1; then
  Xvfb :99 -screen 0 1280x900x24 -nolisten tcp -ac >/tmp/xvfb.log 2>&1 &
  XPID=$!
  export DISPLAY=:99
  sleep 2
  if kill -0 "$XPID" 2>/dev/null; then
    echo "[start] Xvfb dziala (pid $XPID), DISPLAY=$DISPLAY"
  else
    echo "[start] Xvfb NIE wystartowal:"; cat /tmp/xvfb.log
  fi
else
  echo "[start] UWAGA: brak Xvfb — start bez ekranu (Cloudflare zablokuje przegladarke)"
fi
if [ "$DIAG" = "1" ]; then
  echo "[start] DIAG=1 — tryb diagnostyczny (bot nie startuje)"
  deno run -A --unstable-kv diag.ts
  echo "[start] diagnostyka zakonczona; czekam (usun zmienna DIAG i zrob redeploy)"
  exec sleep infinity
fi
echo "[start] $(deno --version | head -1) — uruchamiam worker"
exec deno run --unstable-kv --allow-net --allow-read --allow-env --allow-write --allow-run --allow-sys worker.ts
