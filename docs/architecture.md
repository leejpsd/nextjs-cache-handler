# Architecture

## Two handlers, one infrastructure

Next.js 16 has two distinct cache handler interfaces (see
[`docs/next16-spec.md`](./next16-spec.md)). This package ships both, sharing
infrastructure but isolating per-handler state.

```
┌───────────────────────────────────────────────────────────────┐
│ Your app                                                      │
│   'use cache' fn ───► cacheHandlers.default ──┐               │
│   ISR / Pages Router / fetch tags ─► cacheHandler ──┐         │
└──────────────────────────────────────────────┼─────┼──────────┘
                                               ▼     ▼
              ┌──────────────────┐  ┌────────────────────────┐
              │ cache-components │  │ incremental            │
              │ /handler.ts      │  │ /handler.ts            │
              │  (5 methods)     │  │  (4 methods)           │
              └──────────────────┘  └────────────────────────┘
                       │                       │
                       └─────────┬─────────────┘
                                 ▼
              ┌────────────────────────────────────────┐
              │ shared/                                │
              │  build-phase.ts   abort.ts             │
              │  memory-fallback  namespace            │
              │  metrics  logger  client adapters      │
              │  lua/{set-with-tags, revalidate-hard}  │
              └────────────────────────────────────────┘
                                 │
                                 ▼
                         ┌──────────────┐
                         │ Redis client │   redis@5 / ioredis / Cluster
                         └──────────────┘
```

## Key prefixes

| Use | Prefix | Namespaced? | Why |
|---|---|---|---|
| `'use cache'` entry | `next-cache:entry:{ns}:{cacheKey}` | yes | Deploy isolation (a v1 entry is invisible to v2) |
| `'use cache'` tag set | `next-cache:tag:{ns}:{tag}` | yes | Tag membership scoped to deploy |
| `'use cache'` tag-expiration marker | `next-cache:tag-expiration:{ns}:{tag}` | yes | Cross-instance tag freshness sync |
| ISR entry | `next-incremental:entry:{ns}:{cacheKey}` | yes | Same reason — old prerender HTML can't bleed across deploys |
| ISR tag state | `next-incremental:tag:{tag}` | **no** | Intentional: `revalidateTag` from a new deploy must invalidate entries written by an old one |

`{ns}` is `process.env.DEPLOYMENT_VERSION || process.env.GIT_HASH || "unversioned"` —
see [`docs/build-phase.md`](./build-phase.md).

When running on Redis Cluster, set `hashTag: true` to wrap `{ns}` in `{}`,
forcing every multi-key Lua script to land on the same hash slot:
`next-cache:entry:{ns42}:cacheKey`.

## Read path (cacheHandlers.get)

```
get(cacheKey, softTags)
├── shouldUseRedis() — gate (build-phase, fallback policy)
├── withAbortSignal(1.5s) → client.get(entryKey)
│     │  Redis miss / timeout? → memory fallback
│     ▼
├── decodeStoredEntry(raw) — marker check, JSON parse, base64, decompress
├── partitionEntry(entry) — 3-axis SWR (fresh / stale / expired)
│     │  expired or staleWhileRevalidate=false → MISS, evict, return undefined
│     ▼
├── soft-tag freshness check — localTagTimestamps vs entry.timestamp
│     │  any soft tag invalidated after entry? → MISS
│     ▼
├── bufferToStream(body) → ReadableStream (one chunk; views body, copies it only if it is a slice of a larger allocation)
└── return CacheEntry { value, tags, stale, timestamp, expire, revalidate }
```

## Write path (cacheHandlers.set)

```
set(cacheKey, pendingEntry: Promise<CacheEntry>)
├── await pendingEntry  (per spec — stream may still be writing)
├── readStreamFully(value) — Buffer materialization
│     │  partial-write error? → discard, emit cache.set.failed
│     ▼
├── encodeEnvelope(buf, meta) — JSON + base64 (the memory fallback stores this)
├── shouldUseRedis() — gate
│     │  build phase / no Redis? → memory fallback only
│     ▼
└── withAbortSignal(1.5s)
      ├── encodeWireEnvelope() — with `compression` on and an envelope ≥ 1 KiB,
      │     compress the payload, then base64, marked __ncgz2__: / __ncbr2__:
      └── execLuaScript("setWithTags",
                        [entryKey, ...tagKeys],
                        [wirePayload, ttl, ttl, tagCount])
            │  EVALSHA → on NOSCRIPT → SCRIPT LOAD → EVALSHA again
            ▼  (atomic SET + N×SADD + N×EXPIRE in one round trip)
          done.
```

## Tag invalidation

| Caller | `durations.expire` | Path |
|---|---|---|
| `revalidateTag(tag, profile)` | `undefined` | Soft. `SET tag-expiration:{ns}:{tag} <now>`; entries linger until natural revalidate |
| `updateTag(tag)` (Server Action) | `0` | Hard. Lua: `SMEMBERS tag → DEL entries → DEL tag → SET marker` atomically |
| `revalidatePath(path)` | `undefined` | Iterates the path's soft tags through soft path |

## Distributed coordination

For multi-instance deployments:

1. `updateTags()` writes a per-tag timestamp to Redis (the marker key).
2. `refreshTags()` is called before each request. In the default
   `tagReadMode: "scan"` it scans `next-cache:tag-expiration:{ns}:*` and
   updates `localTagTimestamps`. Redis SCAN walks the whole keyspace, so
   this costs about 20 ms per request at 20k keys and 65–170 ms at 100k
   (local Redis), whatever the number of tags.
3. `getExpiration([t1, t2])` returns `Math.max(timestamps)` from the local
   mirror.
4. `get(cacheKey, softTags)` consults `localTagTimestamps` and treats the
   entry as stale if any soft tag was invalidated after `entry.timestamp`.

With `tagReadMode: "on-demand"` (#31) step 2 is a no-op and steps 3 and 4
read the markers for exactly the tags they are given with one `MGET`,
merging them into the local mirror, so Redis stays the source of truth and
no request pays for a scan.

The singular (ISR) handler has always read tags on demand too. Since #34 it
reads all of an entry's tag states with one `MGET`, so a page carrying five
`_N_T_` layout tags costs two commands per `get()` (entry + markers), not
six. On Redis Cluster that `MGET` fails with `CROSSSLOT`, because ISR tag
keys are deliberately un-namespaced and so never share a slot; there the
handler reads key by key (one auto-pipelined round trip, one command per
tag). It knows it is on Cluster from the adapter's `isCluster` flag or
`hashTag: true`, and otherwise latches to per-key reads on the first
`CROSSSLOT` reply, retrying that read in place. The same latch covers the
other cases where `MGET` can never work: a Redis user whose ACL allows `GET`
but not `MGET`, a server or proxy that does not know the command, and a
custom client whose `mGet` is missing or malformed. Timeouts and dropped
connections do not latch. `scripts/bench-isr-tag-read.mjs`
prints the command count per `get()` for both strategies against a local
Redis.

The reference implementation in next-redis-cache-demo measured **6.4 ms**
mean propagation across two ECS tasks under sustained load with this
exact pattern.

## Memory fallback

The fallback path mirrors Redis semantics but exists to keep the app up
when Redis is unreachable. It is **per-process**, so multi-instance
correctness degrades to per-instance correctness.

`MemoryStore<T>` and `MemorySetStore` use `setTimeout(..., ttl*1000)` with
two safeguards:
- `unref()` so a pending timer doesn't keep the process alive on SIGTERM
- 32-bit timer clamp (`MAX_TIMER_MS = 2^31-1`) — `cacheLife({expire:
  Infinity})` resolves to a 1-year TTL which exceeds Node's signed
  setTimeout limit

The `expiresAt` check in `get()` handles entries whose timer was clamped.

### Caveats and limits of the memory fallback

The memory fallback is a graceful-degradation path, not a primary cache
backend. Two specific behaviors that surprise people:

1. **Per-process, not per-app.** Each Next.js process has its own
   `MemoryStore` instance. Two ECS tasks running the same image have
   independent fallback caches. When Redis is unreachable, you lose
   cross-instance consistency for the duration of the outage. This is
   the right trade-off (availability over correctness), but it does mean
   that during a Redis outage two users can see different content.

2. **TTLs longer than ~24.85 days are clamped at the timer level.**
   Node's `setTimeout` accepts a 32-bit signed millisecond value, so any
   TTL beyond `2^31-1 ms` (≈ 24.85 days) gets capped when the eviction
   timer is scheduled. The `expiresAt` field stored in the entry remains
   accurate (e.g. one year), and the lazy check inside `get()` always
   honors it — but if a 1-year entry is read after 25 days, the timer
   has already fired and removed it. This only matters when you both
   (a) configure `cacheLife({expire: Infinity})` (which we map to one
   year), AND (b) operate without Redis for more than 24 days, which is
   not a realistic scenario. The behavior is documented here so future
   readers don't have to dig through `src/shared/memory-fallback.ts` to
   understand the clamp constant.

## Single-flight refresh lock (v0.2+)

Stale entries are served instantly while Next.js triggers the
background refresh. With many instances all crossing the `revalidate`
boundary at the same moment, each one runs its own refresh — N parallel
re-renders for the same key.

The opt-in `singleFlight: true` mode adds a Lua-atomic SETNX over a
per-(namespace, cacheKey) lock with a configurable TTL (default 10
seconds). Only the leader's stale read triggers the actual refresh:

```
get(cacheKey, softTags)
  ├─ entry partition → "stale"
  ├─ singleFlight enabled?
  │    ├─ no  → emit "cache.stale", return entry
  │    └─ yes → execLuaScript("refreshTagLock", [lockKey], [instanceId, ttlSec])
  │              ├─ returned 1 → leader  → emit "cache.stale.refresh.leader"
  │              ├─ returned 0 → follower → emit "cache.stale.refresh.follower"
  │              └─ Redis error → safe default = follower
  └─ return the (stale) entry either way
```

The Lua body (`src/shared/lua/refresh-tag-lock.lua`):

```lua
if redis.call('GET', KEYS[1]) then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', tonumber(ARGV[2]))
return 1
```

Three deliberate constraints:

1. **Best-effort, never blocks the user response.** Lock acquisition
   failures (Redis timeout, NOSCRIPT race, network blip) all fall
   through to the follower path. The stale entry is always returned.
2. **Observability primitive, not a correctness primitive.** The
   handler doesn't *prevent* a follower instance from refreshing — it
   couldn't, since Next.js drives the refresh after the handler
   returns. The lock surfaces "who should refresh" through metrics
   (`cache.stale.refresh.{leader,follower}`) so operators can verify
   leadership balance and tune fleet sizing.
3. **TTL bounded.** A crashed leader doesn't block followers for long.
   10 seconds is long enough for most refreshes (sub-second is
   typical) and short enough that recovery is automatic.

When not to enable: small fleets (1–2 instances) where Next's
per-process refresh serialization already covers the stampede risk.
Adding a Redis round-trip per stale read isn't free.

The matching Lua loader (`src/shared/lua/index.ts`) handles the
EVALSHA → NOSCRIPT → EVAL fallback so the cost is one packet on every
call after the first.
