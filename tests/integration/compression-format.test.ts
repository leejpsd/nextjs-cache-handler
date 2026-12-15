/**
 * 'use cache' compression against a real Redis 7, over both adapters.
 *
 * The payload is compressed before base64 and the envelope carries the
 * `__ncgz2__:` / `__ncbr2__:` marker. These tests check what the unit tests
 * can't: the marked string survives the real clients and the Lua
 * SET-with-tags path byte for byte, and entries in the format written up to
 * 1.1.2 (whole envelope compressed) still read back.
 */

import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createCacheComponentsHandler } from "../../src/cache-components/index.js";
import { compressValue } from "../../src/shared/compress.js";
import type { CacheComponentsEntry, RedisClientLike } from "../../src/types.js";
import { adaptRedisV5, createRedisV5Client } from "../../src/shared/client/adapter-redis.js";
import {
  adaptIoredis,
  createIoredisClient,
} from "../../src/shared/client/adapter-ioredis.js";

import {
  bufferToStream,
  flushAll,
  getRedisUrl,
  isRedisReachable,
  readStreamFully,
} from "./_redis-helpers.js";

const NAMESPACE = "it-compress";
const entryKey = (cacheKey: string) =>
  `next-cache:entry:${NAMESPACE}:${cacheKey}`;

// RSC-shaped rows followed by bytes that are not valid UTF-8.
const payload = Buffer.concat([
  Buffer.from(
    Array.from(
      { length: 150 },
      (_, i) =>
        `${i.toString(16)}:["$","li","post-${i * 7}",{"children":"Post ${i}"}]\n`
    ).join("")
  ),
  Buffer.from(Array.from({ length: 512 }, (_, i) => (i * 131 + 7) & 0xff)),
]);

function makeEntry(
  overrides: Partial<CacheComponentsEntry> = {}
): CacheComponentsEntry {
  return {
    value: bufferToStream(payload),
    tags: ["posts"],
    stale: 60,
    timestamp: Date.now(),
    expire: 3600,
    revalidate: 60,
    ...overrides,
  };
}

let reachable = true;
let probed = false;

beforeAll(async () => {
  reachable = await isRedisReachable();
  probed = true;
  if (!reachable) {
    console.warn(
      "[integration] Redis unreachable at",
      getRedisUrl(),
      "— skipping tests. Bring up `docker compose -f docker-compose.test.yml up -d`."
    );
  }
});

const adapters = [
  {
    name: "redis@5",
    build: (): RedisClientLike =>
      adaptRedisV5(createRedisV5Client({ type: "redis", url: getRedisUrl() })),
  },
  {
    name: "ioredis",
    build: (): RedisClientLike =>
      adaptIoredis(createIoredisClient({ type: "ioredis", url: getRedisUrl() })),
  },
];

for (const adapter of adapters) {
  describe(`integration: compression format over ${adapter.name}`, () => {
    let client: RedisClientLike;
    const make = (compression?: "gzip" | "brotli") =>
      createCacheComponentsHandler({
        client: () => client,
        keyPrefix: "next-cache:",
        buildNamespace: () => NAMESPACE,
        abortTimeoutMs: 3000,
        ...(compression ? { compression } : {}),
      });

    beforeAll(async () => {
      if (!probed) reachable = await isRedisReachable();
      if (!reachable) return;
      client = adapter.build();
      if (!client.isOpen) await client.connect();
    });

    beforeEach(async () => {
      if (!reachable) return;
      await flushAll(client);
    });

    it.skipIf(!reachable)(
      "gzip: the marked entry goes through SET-with-tags and reads back byte for byte",
      async () => {
        const handler = make("gzip");
        await handler.set("page", Promise.resolve(makeEntry()));

        const stored = await client.get(entryKey("page"));
        expect(stored?.startsWith("__ncgz2__:")).toBe(true);
        expect(stored!.length).toBeLessThan(payload.length);

        const got = await handler.get("page", []);
        expect((await readStreamFully(got!.value)).equals(payload)).toBe(true);
        expect(got!.tags).toEqual(["posts"]);
      }
    );

    it.skipIf(!reachable)(
      "brotli: a handler without compression reads the entry",
      async () => {
        await make("brotli").set("page", Promise.resolve(makeEntry()));
        const stored = await client.get(entryKey("page"));
        expect(stored?.startsWith("__ncbr2__:")).toBe(true);

        const got = await make().get("page", []);
        expect((await readStreamFully(got!.value)).equals(payload)).toBe(true);
      }
    );

    it.skipIf(!reachable)(
      "reads an entry in the format written up to 1.1.2",
      async () => {
        await make().set("legacy", Promise.resolve(makeEntry()));
        const plain = await client.get(entryKey("legacy"));
        // The plain envelope plus compressValue() is what 1.1.2 stored.
        await client.set(entryKey("legacy"), await compressValue(plain!, "gzip"), {
          EX: 3600,
        });

        const got = await make("gzip").get("legacy", []);
        expect((await readStreamFully(got!.value)).equals(payload)).toBe(true);
      }
    );
  });
}
