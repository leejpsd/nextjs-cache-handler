#!/usr/bin/env node
// #40: what `compression` stores and costs in the 'use cache' handler, per
// payload, against a real Redis. Each payload is written through the Lua
// SET-with-tags path (one tag) and read back with get() plus a full stream
// drain, RUNS times each, with compression off, gzip and brotli.
//
//   npm run build
//   REDIS_URL=redis://127.0.0.1:6390 node scripts/bench-compression-format.mjs <payload files...>
//
// Payload files hold RSC bytes, e.g. `.next/server/app/**/*.rsc` from a build.
// To compare with a published release, unpack it inside this repo (so it
// resolves the same `redis`) and point BASELINE at it:
//
//   mkdir -p .cache/baseline
//   npm pack @leejpsd/nextjs-cache-handler@1.1.2 --pack-destination .cache/baseline
//   tar xzf .cache/baseline/leejpsd-nextjs-cache-handler-1.1.2.tgz -C .cache/baseline
//   BASELINE=.cache/baseline/package node scripts/bench-compression-format.mjs ...
//
// The target database is FLUSHED. The script refuses to run against a
// non-empty database unless BENCH_FLUSH=1 is set.

import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

import { createClient } from "redis";

import { createCacheComponentsHandler as createCurrent } from "../dist/cache-components/index.js";

const files = process.argv.slice(2);
const RUNS = Number(process.env.RUNS ?? 50);
const url = process.env.REDIS_URL ?? "redis://127.0.0.1:6390";

if (files.length === 0 || !Number.isFinite(RUNS)) {
  console.error("usage: bench-compression-format.mjs <payload files...>");
  process.exit(1);
}

const builds = [{ name: "this build", create: createCurrent, ns: "bench-cur" }];
if (process.env.BASELINE) {
  const entry = path.resolve(process.env.BASELINE, "dist/cache-components/index.js");
  const { createCacheComponentsHandler } = await import(pathToFileURL(entry).href);
  const { version } = JSON.parse(
    fs.readFileSync(path.resolve(process.env.BASELINE, "package.json"), "utf8")
  );
  builds.unshift({ name: version, create: createCacheComponentsHandler, ns: "bench-base" });
}

const raw = createClient({ url });
raw.on("error", () => {});
await raw.connect();
if ((await raw.dbSize()) > 0 && process.env.BENCH_FLUSH !== "1") {
  console.error(`${url} is not empty; set BENCH_FLUSH=1 to flush it.`);
  await raw.quit();
  process.exit(1);
}
await raw.flushAll();

function entryOf(buf) {
  return {
    value: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(buf));
        controller.close();
      },
    }),
    tags: ["bench"],
    stale: 60,
    timestamp: Date.now(),
    expire: 3600,
    revalidate: 60,
  };
}

async function drain(stream) {
  const reader = stream.getReader();
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return bytes;
    bytes += value.byteLength;
  }
}

const p50 = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

// Builds take turns going first on each run, so neither gets a warmer
// process or Redis by always running second. With compression off both
// builds run the same code, which makes those rows a noise check.
async function measure(handlers, key, buf) {
  const samples = handlers.map(() => ({ set: [], get: [] }));
  for (let i = 0; i < RUNS + 5; i++) {
    const order = handlers.map((_, j) => (i % 2 === 0 ? j : handlers.length - 1 - j));
    for (const j of order) {
      let t = performance.now();
      await handlers[j].handler.set(key, Promise.resolve(entryOf(buf)));
      const s = performance.now() - t;
      t = performance.now();
      const got = await handlers[j].handler.get(key, []);
      const n = got ? await drain(got.value) : -1;
      const g = performance.now() - t;
      if (n !== buf.length) throw new Error(`read back ${n} bytes, expected ${buf.length}`);
      if (i >= 5) {
        samples[j].set.push(s);
        samples[j].get.push(g);
      }
    }
  }
  return Promise.all(
    handlers.map(async ({ ns }, j) => ({
      stored: await raw.strLen(`next-cache:entry:${ns}:${key}`),
      set: p50(samples[j].set),
      get: p50(samples[j].get),
    }))
  );
}

const info = await raw.info("server");
console.log(
  `node ${process.version}, redis ${/redis_version:(\S+)/.exec(info)?.[1]}, ${RUNS} runs, p50\n`
);
console.log(
  `| payload | compression | ${builds.map((b) => `stored (${b.name})`).join(" | ")} | ` +
    `${builds.map((b) => `set ms (${b.name})`).join(" | ")} | ` +
    `${builds.map((b) => `get ms (${b.name})`).join(" | ")} |`
);
console.log(`|---|---|${builds.map(() => "---:|").join("").repeat(3)}`);

const kib = (n) => `${(n / 1024).toFixed(1)} KiB`;
for (const file of files) {
  const buf = fs.readFileSync(file);
  for (const compression of [undefined, "gzip", "brotli"]) {
    const handlers = builds.map((b) => ({
      ns: b.ns,
      handler: b.create({
        client: { type: "redis", url },
        buildNamespace: b.ns,
        abortTimeoutMs: 10_000,
        ...(compression ? { compression } : {}),
      }),
    }));
    const rows = await measure(handlers, `/p-${compression ?? "none"}`, buf);
    console.log(
      `| ${kib(buf.length)} | ${compression ?? "off"} | ` +
        `${rows.map((r) => kib(r.stored)).join(" | ")} | ` +
        `${rows.map((r) => r.set.toFixed(3)).join(" | ")} | ` +
        `${rows.map((r) => r.get.toFixed(3)).join(" | ")} |`
    );
  }
}

await raw.flushAll();
await raw.quit();
process.exit(0);
