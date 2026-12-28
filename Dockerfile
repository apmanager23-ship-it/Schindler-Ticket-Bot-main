FROM mcr.microsoft.com/playwright:v1.57.0-jammy

WORKDIR /app

RUN apt-get update && apt-get install -y unzip curl xvfb xauth && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://deno.land/install.sh | sh
ENV DENO_INSTALL="/root/.deno"
ENV PATH="$DENO_INSTALL/bin:$PATH"

# Zaleznosci + przegladarka w osobnej warstwie: zmiana kodu nie wymusza ponownego
# pobierania Chromium (kilka minut). Obraz bazowy ma juz systemowe biblioteki,
# wiec bez --with-deps; --no-shell pomija headless shell (bot dziala "headed" pod
# xvfb, headless jest blokowany przez Cloudflare). Instalator pod Node, nie Deno —
# pod Denem ten krok trwal ~10 min (log konczyl sie na 100% pobierania).
COPY package.json deno.json deno.lock ./
RUN deno cache --node-modules-dir=auto npm:phantomwright \
 && npx --yes phantomwright-driver@1.59.1 install --no-shell chromium

COPY . .

CMD ["xvfb-run", "-a", "-s", "-screen 0 1280x900x24", "deno", "run", "--unstable-kv", "--allow-net", "--allow-read", "--allow-env", "--allow-write", "--allow-run", "--allow-sys", "worker.ts"]
