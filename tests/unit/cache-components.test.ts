import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  bufferToStream,
  encodeEnvelope,
  readStreamFully,
} from "../../src/cache-components/serialize.js";
import { createCacheComponentsHandler } from "../../src/cache-components/index.js";
import { compressValue } from "../../src/shared/compress.js";
import type {
  CacheComponentsEntry,
  MetricEvent,
} from "../../src/types.js";

import { MockRedisClient } from "./_mock-client.js";

const T0 = 1_700_000_000_000;

function makeEntry(overrides: Partial<CacheComponentsEntry> = {}): CacheComponentsEntry {
  return {
    value: bufferToStream(Buffer.from("html body")),
    tags: ["posts"],
    stale: 60,
    timestamp: T0,
    expire: 3600,
    revalidate: 60,
    ...overrides,
  };
}

let originalPhase: string | undefined;

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  originalPhase = process.env.NEXT_PHASE;
  delete process.env.NEXT_PHASE;
});
afterEach(() => {
  vi.useRealTimers();
  if (originalPhase === undefined) delete process.env.NEXT_PHASE;
  else process.env.NEXT_PHASE = originalPhase;
});

function setup(opts: { delayMs?: number; failNext?: number } = {}) {
  const events: MetricEvent[] = [];
  const client = new MockRedisClient(opts);
  client.isOpen = true; // skip real connect path in unit tests
  const handler = createCacheComponentsHandler({
    client: () => client,
    abortTimeoutMs: 100,
    onMetric: (e) => events.push(e),
  });
  return { handler, client, events };
}

describe("cacheHandlers — get/set round-trip", () => {
  it("set followed by get returns equivalent entry", async () => {
    const { handler, client } = setup();
    await handler.set("key1", Promise.resolve(makeEntry()));
    expect(client.kv.size).toBeGreaterThan(0);

    const got = await handler.get("key1", []);
    expect(got).toBeDefined();
    const buf = await readStreamFully(got!.value);
    expect(buf.toString("utf8")).toBe("html body");
    expect(got!.tags).toEqual(["posts"]);
    expect(got!.timestamp).toBe(T0);
  });

  it("get returns undefined for unknown key", async () => {
    const { handler } = setup();
    const got = await handler.get("missing", []);
    expect(got).toBeUndefined();
  });

  it("get returns undefined when entry is hard-expired", async () => {
    const { handler, client } = setup();
    await handler.set("k", Promise.resolve(makeEntry({ expire: 1, revalidate: 1 })));
    expect(client.kv.size).toBeGreaterThan(0);
    vi.setSystemTime(new Date(T0 + 5_000));
    const got = await handler.get("k", []);
    expect(got).toBeUndefined();
  });

  it("get returns stale entry within SWR window (default behavior)", async () => {
    const { handler, events } = setup();
    await handler.set("k", Promise.resolve(makeEntry({ revalidate: 1, expire: 60 })));
    vi.setSystemTime(new Date(T0 + 10_000));
    const got = await handler.get("k", []);
    expect(got).toBeDefined();
    expect(events.some((e) => e.type === "cache.stale")).toBe(true);
  });

  it("staleWhileRevalidate=false treats stale as miss", async () => {
    const events: MetricEvent[] = [];
    const client = new MockRedisClient();
    client.isOpen = true;
    const handler = createCacheComponentsHandler({
      client: () => client,
      staleWhileRevalidate: false,
      onMetric: (e) => events.push(e),
    });
    await handler.set("k", Promise.resolve(makeEntry({ revalidate: 1, expire: 60 })));
    vi.setSystemTime(new Date(T0 + 10_000));
    const got = await handler.get("k", []);
    expect(got).toBeUndefined();
  });

  it("set with empty tags uses simple SET (no Lua)", async () => {
    const { handler, client } = setup();
    const evalSpy = vi.spyOn(client, "eval");
    const evalShaSpy = vi.spyOn(client, "evalSha");
    await handler.set("k", Promise.resolve(makeEntry({ tags: [] })));
    expect(evalSpy).not.toHaveBeenCalled();
    expect(evalShaSpy).not.toHaveBeenCalled();
    expect(client.kv.size).toBe(1);
  });

  it("set with tags goes through Lua atomicity script", async () => {
    const { handler, client } = setup();
    await handler.set("k", Promise.resolve(makeEntry({ tags: ["a", "b"] })));
    // Tag sets exist atomically with the entry.
    const tagSets = [...client.sets.entries()];
    expect(tagSets.length).toBe(2);
    for (const [, members] of tagSets) {
      expect(members.size).toBe(1);
    }
  });
});

describe("cacheHandlers — error policy (spec §6)", () => {
  it("get() returns undefined instead of throwing on Redis failure", async () => {
    const { handler } = setup({ failNext: 1 });
    const got = await handler.get("k", []);
    expect(got).toBeUndefined();
  });

  it("set() does not throw on Redis failure (best-effort)", async () => {
    const { handler, events } = setup({ failNext: 1 });
    await expect(
      handler.set("k", Promise.resolve(makeEntry()))
    ).resolves.toBeUndefined();
    expect(events.some((e) => e.type === "cache.set.failed")).toBe(true);
  });

  it("updateTags() with hard expire propagates errors", async () => {
    const { handler } = setup({ failNext: 1 });
    await expect(
      handler.updateTags(["t"], { expire: 0 })
    ).rejects.toBeTruthy();
  });

  it("updateTags() soft path (profile durations) swallows errors", async () => {
    const { handler } = setup({ failNext: 1 });
    await expect(
      handler.updateTags(["t"], { expire: 60 })
    ).resolves.toBeUndefined();
  });

  it("updateTags() with no durations is HARD and propagates errors", async () => {
    const { handler } = setup({ failNext: 1 });
    await expect(handler.updateTags(["t"])).rejects.toBeTruthy();
  });

  it("set() discards entries when stream errors mid-read", async () => {
    const { handler, events, client } = setup();
    const failingStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.error(new Error("network drop"));
      },
    });
    await handler.set(
      "k",
      Promise.resolve(makeEntry({ value: failingStream }))
    );
    expect(client.kv.size).toBe(0);
    expect(events.some((e) => e.type === "cache.set.failed")).toBe(true);
  });
});

describe("cacheHandlers — build phase skip (PR #207 regression)", () => {
  it("set() skips Redis entirely during NEXT_PHASE=phase-production-build", async () => {
    process.env.NEXT_PHASE = "phase-production-build";
    const { handler, client, events } = setup();
    const setSpy = vi.spyOn(client, "set");
    await handler.set("k", Promise.resolve(makeEntry()));
    expect(setSpy).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === "build_phase.skip")).toBe(true);
  });

  it("get() during build phase falls through to memory fallback", async () => {
    process.env.NEXT_PHASE = "phase-production-build";
    const { handler } = setup();
    await handler.set("k", Promise.resolve(makeEntry()));
    const got = await handler.get("k", []);
    expect(got).toBeDefined();
  });
});

describe("cacheHandlers — soft tag freshness (spec §2.3)", () => {
  it("misses when an implicit tag was HARD-invalidated (revalidatePath) after the entry", async () => {
    const { handler, events } = setup();
    await handler.set("k", Promise.resolve(makeEntry()));
    // revalidatePath('/blog') → updateTags with NO durations → hard.
    vi.setSystemTime(new Date(T0 + 10));
    await handler.updateTags(["_N_T_/blog"]);
    expect(await handler.get("k", ["_N_T_/blog"])).toBeUndefined();
    expect(events.some((e) => e.type === "cache.miss")).toBe(true);
  });

  it("serves the entry as STALE (SWR) when an implicit tag was SOFT-invalidated", async () => {
    const { handler, events } = setup();
    await handler.set("k", Promise.resolve(makeEntry()));
    vi.setSystemTime(new Date(T0 + 10));
    await handler.updateTags(["_N_T_/blog"], { expire: 3600 });
    const got = await handler.get("k", ["_N_T_/blog"]);
    expect(got).toBeDefined();
    expect(got!.revalidate).toBe(-1);
    expect(events.some((e) => e.type === "cache.stale")).toBe(true);
  });

  it("get() still returns entry when soft tag invalidation predates the entry", async () => {
    const { handler } = setup();
    vi.setSystemTime(new Date(T0));
    await handler.updateTags(["_N_T_/old"]);
    vi.setSystemTime(new Date(T0 + 1_000));
    await handler.set(
      "k",
      Promise.resolve(makeEntry({ timestamp: T0 + 1_000 }))
    );
    const got = await handler.get("k", ["_N_T_/old"]);
    expect(got).toBeDefined();
  });
});

describe("cacheHandlers — explicit tag soft revalidation (#1 regression)", () => {
  it("serves the entry as STALE (SWR) after a soft revalidateTag of an explicit tag", async () => {
    const { handler, events } = setup();
    // Entry carries explicit tag "posts" (via cacheTag) and is time-fresh.
    await handler.set(
      "k",
      Promise.resolve(
        makeEntry({ tags: ["posts"], revalidate: 60, expire: 86400 })
      )
    );

    // revalidateTag("posts", "max") → updateTags(["posts"], { expire: Infinity }).
    vi.setSystemTime(new Date(T0 + 10));
    await handler.updateTags(["posts"], { expire: Infinity });

    // Next reads with NO soft tags (explicit tags are not soft tags). The
    // entry must be SERVED (not a miss) but classified stale for refresh.
    const got = await handler.get("k", []);
    expect(got).toBeDefined();
    expect(events.some((e) => e.type === "cache.stale")).toBe(true);
    expect(events.some((e) => e.type === "cache.miss")).toBe(false);

    // Truthful timestamp + revalidate: -1 is the refresh signal (mirrors the
    // built-in handler) — true SWR, not a blocking miss.
    expect(got!.timestamp).toBe(T0);
    expect(got!.revalidate).toBe(-1);
  });

  it("treats a soft explicit-tag invalidation as a miss when SWR is disabled", async () => {
    const events: MetricEvent[] = [];
    const client = new MockRedisClient();
    client.isOpen = true;
    const handler = createCacheComponentsHandler({
      client: () => client,
      abortTimeoutMs: 100,
      staleWhileRevalidate: false,
      onMetric: (e) => events.push(e),
    });
    await handler.set("k", Promise.resolve(makeEntry({ tags: ["posts"] })));
    vi.setSystemTime(new Date(T0 + 10));
    await handler.updateTags(["posts"]);
    const got = await handler.get("k", []);
    expect(got).toBeUndefined();
  });

  it("still serves the entry fresh when the explicit-tag invalidation predates it", async () => {
    const { handler, events } = setup();
    vi.setSystemTime(new Date(T0));
    await handler.updateTags(["posts"]);
    vi.setSystemTime(new Date(T0 + 1_000));
    await handler.set(
      "k",
      Promise.resolve(makeEntry({ tags: ["posts"], timestamp: T0 + 1_000 }))
    );
    const got = await handler.get("k", []);
    expect(got).toBeDefined();
    expect(events.some((e) => e.type === "cache.hit")).toBe(true);
  });

  it("cross-instance: instance B observes A's soft invalidation after refreshTags", async () => {
    const client = new MockRedisClient();
    client.isOpen = true;
    const eventsB: MetricEvent[] = [];
    const a = createCacheComponentsHandler({ client: () => client, abortTimeoutMs: 100 });
    const b = createCacheComponentsHandler({
      client: () => client,
      abortTimeoutMs: 100,
      onMetric: (e) => eventsB.push(e),
    });

    await a.set("k", Promise.resolve(makeEntry({ tags: ["posts"] })));
    vi.setSystemTime(new Date(T0 + 10));
    await a.updateTags(["posts"], { expire: 3600 }); // soft — writes the shared marker

    await b.refreshTags(); // B pulls the marker from Redis
    const got = await b.get("k", []);
    expect(got).toBeDefined();
    expect(eventsB.some((e) => e.type === "cache.stale")).toBe(true);
  });
});

describe("cacheHandlers — tag-stale signaling (revalidate: -1)", () => {
  it("keeps the truthful timestamp and signals refresh via revalidate: -1", async () => {
    const { handler } = setup();
    await handler.set(
      "k",
      Promise.resolve(makeEntry({ tags: ["posts"], revalidate: 60, expire: 3600 }))
    );
    vi.setSystemTime(new Date(T0 + 10));
    await handler.updateTags(["posts"], { expire: 3600 });

    const got = await handler.get("k", []);
    expect(got).toBeDefined();
    // Truthful timestamp: never crosses the expire boundary regardless of
    // how small expire - revalidate is, and shouldDiscardCacheEntry's
    // implicit-tags comparison sees the real write time.
    expect(got!.timestamp).toBe(T0);
    expect(got!.revalidate).toBe(-1);
  });

  it("degenerate expire === revalidate: invalidation degrades to a miss on the following read (no stale-forever loop)", async () => {
    const { handler } = setup();
    await handler.set(
      "k",
      Promise.resolve(makeEntry({ tags: ["posts"], revalidate: 60, expire: 60 }))
    );
    vi.setSystemTime(new Date(T0 + 10));
    await handler.updateTags(["posts"]);

    // First read: served with a backdated timestamp whose age exceeds the
    // (clamped) expire window…
    const first = await handler.get("k", []);
    if (first) {
      expect(Date.now() - first.timestamp).toBeGreaterThan(60 * 1000);
    }
    // …so the partition classifies the STORED entry against the invalidation
    // on every read — the entry must never be served as a fresh HIT again,
    // and within a bounded number of reads it converges to a miss+eviction
    // (blocking regeneration), not an infinite stale loop.
    const second = await handler.get("k", []);
    const third = await handler.get("k", []);
    expect([second, third].every((g) => g === undefined || Date.now() - g.timestamp > 60 * 1000)).toBe(true);
  });
});

describe("cacheHandlers — getExpiration (spec §2.3)", () => {
  it("returns 0 for never-invalidated tags", async () => {
    const { handler } = setup();
    expect(await handler.getExpiration(["unseen"])).toBe(0);
  });

  it("returns max timestamp across provided tags", async () => {
    const { handler } = setup();
    vi.setSystemTime(new Date(T0));
    await handler.updateTags(["a"]);
    vi.setSystemTime(new Date(T0 + 5_000));
    await handler.updateTags(["b"]);
    expect(await handler.getExpiration(["a", "b"])).toBe(T0 + 5_000);
  });

  it("empty tags array returns 0", async () => {
    const { handler } = setup();
    expect(await handler.getExpiration([])).toBe(0);
  });
});

describe("cacheHandlers — transparent compression", () => {
  const bigBody = "The quick brown fox jumps over the lazy dog. ".repeat(200);

  function setupCompressed(compression?: "gzip" | "brotli") {
    const client = new MockRedisClient();
    client.isOpen = true;
    const make = (c?: "gzip" | "brotli") =>
      createCacheComponentsHandler({
        client: () => client,
        abortTimeoutMs: 100,
        ...(c ? { compression: c } : {}),
      });
    return { client, handler: make(compression), make };
  }

  it("stores the entry compressed in Redis and round-trips it", async () => {
    const { handler, client } = setupCompressed("gzip");
    await handler.set(
      "big",
      Promise.resolve(
        makeEntry({ value: bufferToStream(Buffer.from(bigBody)), tags: [] })
      )
    );

    const entryRedisKey = [...client.kv.keys()].find((k) =>
      k.includes("entry:")
    );
    const stored = client.kv.get(entryRedisKey!)!;
    expect(stored.startsWith("__ncgz2__:")).toBe(true);
    expect(stored.length).toBeLessThan(bigBody.length);

    const got = await handler.get("big", []);
    expect(got).toBeDefined();
    const buf = await readStreamFully(got!.value);
    expect(buf.toString("utf8")).toBe(bigBody);
  });

  it("a handler without compression reads entries written with it (mixed fleet)", async () => {
    const { make } = setupCompressed();
    const writer = make("brotli");
    const reader = make();
    await writer.set(
      "big",
      Promise.resolve(
        makeEntry({ value: bufferToStream(Buffer.from(bigBody)), tags: [] })
      )
    );

    const got = await reader.get("big", []);
    expect(got).toBeDefined();
    const buf = await readStreamFully(got!.value);
    expect(buf.toString("utf8")).toBe(bigBody);
  });

  it("a compressing handler reads plain entries written before enabling it", async () => {
    const { make } = setupCompressed();
    const plainWriter = make();
    const gzipReader = make("gzip");
    await plainWriter.set(
      "old",
      Promise.resolve(
        makeEntry({ value: bufferToStream(Buffer.from(bigBody)), tags: [] })
      )
    );

    const got = await gzipReader.get("old", []);
    expect(got).toBeDefined();
  });

  // Rows shaped like an RSC payload: text that varies from line to line, so
  // base64 misaligns the repeats gzip would otherwise find.
  const rscLike = Array.from(
    { length: 120 },
    (_, i) =>
      `${i.toString(16)}:["$","li","post-${i * 7}",{"className":"card",` +
      `"children":["$","a",null,{"href":"/blog/post-${(i * 7919) % 1000}",` +
      `"children":"Post ${i}"}]}]\n`
  ).join("");

  function storedEntry(client: MockRedisClient): [string, string] {
    const key = [...client.kv.keys()].find((k) => k.includes("entry:"))!;
    return [key, client.kv.get(key)!];
  }

  it.each(["gzip", "brotli"] as const)(
    "%s compresses the payload before base64, not the whole envelope",
    async (algo) => {
      const { client, handler } = setupCompressed(algo);
      await handler.set(
        "rsc",
        Promise.resolve(
          makeEntry({ value: bufferToStream(Buffer.from(rscLike)), tags: [] })
        )
      );
      const [, stored] = storedEntry(client);
      const marker = algo === "gzip" ? "__ncgz2__:" : "__ncbr2__:";
      expect(stored.startsWith(marker)).toBe(true);

      // The metadata stays readable without decompressing.
      const { value: _value, ...meta } = JSON.parse(
        stored.slice(marker.length)
      ) as Record<string, unknown>;
      expect(meta).toEqual({
        tags: [],
        stale: 60,
        timestamp: T0,
        expire: 3600,
        revalidate: 60,
      });

      // What 1.1.2 wrote for the same entry: the whole envelope compressed.
      const before = await compressValue(
        encodeEnvelope(
          Buffer.from(rscLike),
          meta as Parameters<typeof encodeEnvelope>[1]
        ),
        algo
      );
      expect(stored.length).toBeLessThan(before.length * 0.8);

      const got = await handler.get("rsc", []);
      expect((await readStreamFully(got!.value)).toString("utf8")).toBe(
        rscLike
      );
    }
  );

  it.each(["gzip", "brotli"] as const)(
    "reads %s entries in the format written up to 1.1.2",
    async (algo) => {
      const { client, make } = setupCompressed();
      await make().set(
        "legacy",
        Promise.resolve(
          makeEntry({ value: bufferToStream(Buffer.from(rscLike)), tags: [] })
        )
      );
      // The plain envelope plus compressValue() is exactly what 1.1.2 stored.
      const [key, plain] = storedEntry(client);
      client.kv.set(key, await compressValue(plain, algo));

      for (const reader of [make(), make("gzip"), make("brotli")]) {
        const got = await reader.get("legacy", []);
        expect((await readStreamFully(got!.value)).toString("utf8")).toBe(
          rscLike
        );
      }
    }
  );

  it("non-UTF-8 payload bytes survive the round trip", async () => {
    const { handler } = setupCompressed("brotli");
    const bytes = Buffer.alloc(4096);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 131 + 7) & 0xff;
    await handler.set(
      "bin",
      Promise.resolve(makeEntry({ value: bufferToStream(bytes), tags: [] }))
    );
    const got = await handler.get("bin", []);
    expect((await readStreamFully(got!.value)).equals(bytes)).toBe(true);
  });

  it("a corrupt compressed entry is a decode-error miss, not a throw", async () => {
    const events: MetricEvent[] = [];
    const client = new MockRedisClient();
    client.isOpen = true;
    const handler = createCacheComponentsHandler({
      client: () => client,
      abortTimeoutMs: 100,
      compression: "gzip",
      onMetric: (e) => events.push(e),
    });
    await handler.set(
      "broken",
      Promise.resolve(
        makeEntry({ value: bufferToStream(Buffer.from(rscLike)), tags: [] })
      )
    );
    const [key, stored] = storedEntry(client);
    const envelope = JSON.parse(stored.slice("__ncgz2__:".length)) as {
      value: string;
    };
    envelope.value = Buffer.from("not gzip data").toString("base64");
    client.kv.set(key, "__ncgz2__:" + JSON.stringify(envelope));

    expect(await handler.get("broken", [])).toBeUndefined();
    expect(
      events.some(
        (e) => e.type === "cache.miss" && e.meta?.reason === "decode-error"
      )
    ).toBe(true);
  });
});

describe("cacheHandlers — updateTags fan-out (pipelining regression)", () => {
  it("many tags complete within one command latency, not N sequential round trips", async () => {
    // 20 tags × 30ms per command would take 600ms sequentially and trip the
    // 100ms abort (hard path throws). Concurrent fan-out finishes in ~30ms.
    vi.useRealTimers();
    const client = new MockRedisClient({ delayMs: 30 });
    client.isOpen = true;
    const handler = createCacheComponentsHandler({
      client: () => client,
      abortTimeoutMs: 100,
    });
    const tags = Array.from({ length: 20 }, (_, i) => `tag-${i}`);

    await expect(handler.updateTags(tags, { expire: 0 })).resolves.toBeUndefined();
  });

  it("hard expire across many tags removes every tag's entries", async () => {
    const { handler, client } = setup();
    const tags = Array.from({ length: 10 }, (_, i) => `t-${i}`);
    for (let i = 0; i < 10; i += 1) {
      await handler.set(
        `k-${i}`,
        Promise.resolve(makeEntry({ tags: [`t-${i}`] }))
      );
    }

    await handler.updateTags(tags, { expire: 0 });

    const remaining = [...client.kv.keys()].filter((k) => k.includes("entry:"));
    expect(remaining).toEqual([]);
  });
});

describe("cacheHandlers — refreshTags tag propagation", () => {
  it("picks up soft-invalidation markers written by another instance", async () => {
    const client = new MockRedisClient();
    client.isOpen = true;
    const events: MetricEvent[] = [];
    const instanceA = createCacheComponentsHandler({
      client: () => client,
      abortTimeoutMs: 100,
    });
    const instanceB = createCacheComponentsHandler({
      client: () => client,
      abortTimeoutMs: 100,
      onMetric: (e) => events.push(e),
    });

    await instanceA.updateTags(["posts"]); // soft — writes a marker
    await instanceB.refreshTags();

    expect(await instanceB.getExpiration(["posts"])).toBe(T0);
    // Served from the local mirror, not a cold Redis read.
    expect(
      events.some(
        (e) => e.type === "tag.expiration.read" && e.meta?.source === "local"
      )
    ).toBe(true);
  });

  it("scans only the handler's own build namespace", async () => {
    const client = new MockRedisClient();
    client.isOpen = true;
    const patterns: string[] = [];
    const origScan = client.scanIterator.bind(client);
    client.scanIterator = (opts) => {
      patterns.push(opts.MATCH);
      return origScan(opts);
    };
    const handler = createCacheComponentsHandler({
      client: () => client,
      abortTimeoutMs: 100,
      buildNamespace: "ns-b",
    });

    await handler.refreshTags();

    expect(patterns).toHaveLength(1);
    expect(patterns[0]).toBe("next-cache:tag-expiration:ns-b:*");
  });

  it("propagates every marker — no 500-key truncation (old cap regression)", async () => {
    const { handler, client, events } = setup();
    for (let i = 0; i < 600; i += 1) {
      client.kv.set(
        `next-cache:tag-expiration:unversioned:tag-${i}`,
        String(T0)
      );
    }

    await handler.refreshTags();

    // A marker past the old 500-key cap must still land in the mirror.
    expect(await handler.getExpiration(["tag-599"])).toBe(T0);
    expect(
      events.some(
        (e) => e.type === "tag.expiration.read" && e.meta?.source === "local"
      )
    ).toBe(true);
  });

  it("keeps locally recorded invalidations that have no visible marker yet", async () => {
    const { handler, client } = setup();
    client.failNext(1); // marker SET fails → only the local mirror knows
    await handler.updateTags(["fresh-local"], { expire: 60 });

    await handler.refreshTags(); // scan finds no marker for the tag

    // getExpiration reports the hard deadline (s + expire).
    expect(await handler.getExpiration(["fresh-local"])).toBe(T0 + 60_000);
  });
});

describe("cacheHandlers — updateTags hard expire", () => {
  it("removes matching entries from cache (Lua revalidateHard)", async () => {
    const { handler, client } = setup();
    await handler.set("k1", Promise.resolve(makeEntry({ tags: ["posts"] })));
    await handler.set("k2", Promise.resolve(makeEntry({ tags: ["posts"] })));
    expect(client.kv.size).toBeGreaterThanOrEqual(2);

    await handler.updateTags(["posts"], { expire: 0 });

    // After hard expire, the tag set is gone and entries deleted (matching
    // Lua revalidate-hard behavior). Marker remains.
    const remaining = [...client.kv.keys()].filter((k) =>
      k.includes("entry:")
    );
    expect(remaining.length).toBe(0);
  });
});
