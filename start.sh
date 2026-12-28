#!/bin/sh
# Start workera pod wirtualnym ekranem (Cloudflare blokuje headless).
echo "[start] xvfb-run=$(command -v xvfb-run || echo BRAK) deno=$(command -v deno || echo BRAK) PORT=${PORT:-brak}"
DENO_ARGS="--unstable-kv --allow-net --allow-read --allow-env --allow-write --allow-run --allow-sys worker.ts"
if command -v xvfb-run >/dev/null 2>&1; then
  # shellcheck disable=SC2086
  exec xvfb-run -a -s "-screen 0 1280x900x24" deno run $DENO_ARGS
fi
echo "[start] UWAGA: brak xvfb-run — start bez ekranu (Cloudflare zablokuje przegladarke)"
# shellcheck disable=SC2086
exec deno run $DENO_ARGS
