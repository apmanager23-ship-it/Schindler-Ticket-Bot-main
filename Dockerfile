FROM mcr.microsoft.com/playwright:v1.57.0-jammy

WORKDIR /app

RUN apt-get update && apt-get install -y unzip curl xvfb xauth && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://deno.land/install.sh | sh
ENV DENO_INSTALL="/root/.deno"
ENV PATH="$DENO_INSTALL/bin:$PATH"

COPY . .

RUN deno cache --reload --node-modules-dir=auto npm:phantomwright && deno run -A --node-modules-dir=auto npm:phantomwright-driver install --with-deps chromium

CMD ["xvfb-run", "-a", "-s", "-screen 0 1280x900x24", "deno", "run", "--unstable-kv", "--allow-net", "--allow-read", "--allow-env", "--allow-write", "--allow-run", "--allow-sys", "worker.ts"]
