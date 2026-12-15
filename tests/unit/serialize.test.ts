import { describe, expect, it } from "vitest";

import { brotliDecompressSync, gunzipSync } from "node:zlib";

import {
  bufferToStream,
  decodeEnvelope,
  decodeStoredEntry,
  encodeEnvelope,
  encodeWireEnvelope,
  readStreamFully,
} from "../../src/cache-components/serialize.js";
import { compressValue } from "../../src/shared/compress.js";
import {
  deserializeCacheRecord,
  serializeCacheRecord,
} from "../../src/incremental/serialize.js";

describe("cache-components/serialize", () => {
  it("encodes and decodes a stream round-trip", async () => {
    const original = Buffer.from("hello world");
    const stream = bufferToStream(original);
    const buf = await readStreamFully(stream);
    expect(buf.equals(original)).toBe(true);
  });

  it("envelope round-trip preserves all metadata", async () => {
    const buf = Buffer.from("payload");
    const envelope = encodeEnvelope(buf, {
      tags: ["a", "b"],
      stale: 60,
      timestamp: 1_700_000_000_000,
      expire: 3600,
      revalidate: 120,
    });
    const decoded = decodeEnvelope(envelope);
    expect(decoded).not.toBeNull();
    expect(decoded?.tags).toEqual(["a", "b"]);
    expect(decoded?.stale).toBe(60);
    expect(decoded?.timestamp).toBe(1_700_000_000_000);
    expect(Buffer.from(decoded!.value, "base64").toString("utf8")).toBe("payload");
  });

  it("decodeEnvelope returns null on malformed JSON", () => {
    expect(decodeEnvelope("not json")).toBeNull();
  });

  it("decodeEnvelope returns null on missing fields", () => {
    expect(decodeEnvelope(JSON.stringify({ tags: [] }))).toBeNull();
  });
});

describe("incremental/serialize — Buffer + Map preservation", () => {
  it("Buffer round-trip", () => {
    const record = {
      lastModified: 1,
      value: { kind: "APP_PAGE", body: Buffer.from("html body") },
    };
    const wire = serializeCacheRecord(record);
    const back = deserializeCacheRecord<typeof record>(wire);
    expect(back).not.toBeNull();
    const body = (back as typeof record).value.body;
    expect(Buffer.isBuffer(body)).toBe(true);
    expect((body as Buffer).toString("utf8")).toBe("html body");
  });

  it("Map round-trip", () => {
    const m = new Map<string, number>([
      ["a", 1],
      ["b", 2],
    ]);
    const record = { lastModified: 1, value: { kind: "APP_PAGE", meta: m } };
    const wire = serializeCacheRecord(record);
    const back = deserializeCacheRecord<typeof record>(wire);
    const meta = (back as typeof record).value.meta;
    expect(meta).toBeInstanceOf(Map);
    expect((meta as Map<string, number>).get("a")).toBe(1);
    expect((meta as Map<string, number>).get("b")).toBe(2);
  });

  it("legacy Buffer shape (Node default toJSON) is also revived", () => {
    // Node Buffer.toJSON() => { type: 'Buffer', data: number[] }
    const wire = JSON.stringify({
      lastModified: 1,
      value: { type: "Buffer", data: [104, 105] }, // "hi"
    });
    const back = deserializeCacheRecord<{ value: Buffer }>(wire);
    expect(back).not.toBeNull();
    expect(Buffer.isBuffer(back?.value)).toBe(true);
    expect((back?.value as Buffer).toString("utf8")).toBe("hi");
  });

  it("returns null on parse failure", () => {
    expect(deserializeCacheRecord("not json")).toBeNull();
  });
});

describe("Buffer encoding regression (0.4.1)", () => {
  it("encodes Buffers as base64 envelopes, never as toJSON byte arrays", () => {
    const html = Buffer.from("x".repeat(1000));
    const s = serializeCacheRecord({ value: { html } });
    expect(s).toContain('"__type":"Buffer"');
    // toJSON leak would look like {"type":"Buffer","data":[120,120,...]}
    expect(s).not.toMatch(/"type":"Buffer","data":\[/);
  });

  it("base64 encoding keeps payload near 4/3 of raw size (not ~3.7x byte arrays)", () => {
    const buf = Buffer.alloc(30_000, 7);
    const s = serializeCacheRecord({ buf });
    expect(s.length).toBeLessThan(buf.length * 1.5);
  });

  it("still deserializes 0.4.0-era records written in toJSON shape", () => {
    const legacy = '{"value":{"html":{"type":"Buffer","data":[104,105]}}}';
    const rec = deserializeCacheRecord<{ value: { html: Buffer } }>(legacy)!;
    expect(Buffer.isBuffer(rec.value.html)).toBe(true);
    expect(rec.value.html.toString()).toBe("hi");
  });

  it("encodes Buffers nested inside Maps (PPR segmentData) as base64 too", () => {
    const seg = new Map([["/x", Buffer.from("seg")]]);
    const s = serializeCacheRecord({ value: { segmentData: seg } });
    expect(s).not.toMatch(/"type":"Buffer","data":\[/);
    const rec = deserializeCacheRecord<{ value: { segmentData: Map<string, Buffer> } }>(s)!;
    expect(rec.value.segmentData.get("/x")?.toString()).toBe("seg");
  });
});

describe("cache-components stored entry formats", () => {
  const meta = {
    tags: ["posts"],
    stale: 60,
    timestamp: 1,
    expire: 3600,
    revalidate: 60,
  };
  const body = Buffer.from(
    Array.from(
      { length: 80 },
      (_, i) => `${i}:["$","p",null,{"children":"row ${i * 31}"}]\n`
    ).join("")
  );
  const plain = encodeEnvelope(body, meta);

  it("without compression the wire value is the plain envelope", async () => {
    expect(await encodeWireEnvelope(body, meta, plain, undefined)).toBe(plain);
  });

  it("envelopes under 1 KiB stay plain with compression on", async () => {
    const small = Buffer.from("tiny");
    const smallPlain = encodeEnvelope(small, meta);
    expect(await encodeWireEnvelope(small, meta, smallPlain, "gzip")).toBe(
      smallPlain
    );
  });

  // 1.1.2 checked the size of the plain envelope, not of the payload, so a
  // payload under 1 KiB in an envelope over 1 KiB was compressed. Checking
  // the payload would store such entries plain, larger than 1.1.2 did.
  it.each(["gzip", "brotli"] as const)(
    "%s: compresses a payload under 1 KiB whose envelope is over it",
    async (algo) => {
      const mid = body.subarray(0, 900);
      const midPlain = encodeEnvelope(mid, meta);
      expect(Buffer.byteLength(midPlain)).toBeGreaterThanOrEqual(1024);
      const wire = await encodeWireEnvelope(mid, meta, midPlain, algo);
      const marker = algo === "gzip" ? "__ncgz2__:" : "__ncbr2__:";
      expect(wire.startsWith(marker)).toBe(true);
      const legacy = await compressValue(midPlain, algo);
      expect(wire.length).toBeLessThan(legacy.length);
      expect((await decodeStoredEntry(wire))?.body.equals(mid)).toBe(true);
    }
  );

  it.each(["gzip", "brotli"] as const)(
    "%s: the marked envelope round-trips body and metadata",
    async (algo) => {
      const wire = await encodeWireEnvelope(body, meta, plain, algo);
      const marker = algo === "gzip" ? "__ncgz2__:" : "__ncbr2__:";
      expect(wire.startsWith(marker)).toBe(true);
      const decoded = await decodeStoredEntry(wire);
      expect(decoded?.meta).toEqual(meta);
      expect(decoded?.body.equals(body)).toBe(true);
    }
  );

  it.each(["gzip", "brotli"] as const)(
    "reads the %s format written up to 1.1.2",
    async (algo) => {
      const decoded = await decodeStoredEntry(await compressValue(plain, algo));
      expect(decoded?.meta).toEqual(meta);
      expect(decoded?.body.equals(body)).toBe(true);
    }
  );

  it("reads the plain envelope", async () => {
    const decoded = await decodeStoredEntry(plain);
    expect(decoded?.meta).toEqual(meta);
    expect(decoded?.body.equals(body)).toBe(true);
  });

  it("returns null for values that are not entries", async () => {
    expect(await decodeStoredEntry("1765700000000")).toBeNull();
    expect(await decodeStoredEntry("__ncgz2__:not json")).toBeNull();
  });

  it("rejects on corrupt compressed data", async () => {
    const wire = "__ncgz2__:" + encodeEnvelope(Buffer.from("not gzip"), meta);
    await expect(decodeStoredEntry(wire)).rejects.toThrow();
  });

  // The read path as released in 1.1.2 (decompressValue, decodeEnvelope,
  // then base64), frozen here so the test keeps describing an old instance
  // even if the live helpers change.
  function readAs112(raw: string): Buffer | null {
    let json = raw;
    if (raw.startsWith("__ncgz__:")) {
      json = gunzipSync(Buffer.from(raw.slice(9), "base64")).toString("utf8");
    } else if (raw.startsWith("__ncbr__:")) {
      const packed = Buffer.from(raw.slice(9), "base64");
      json = brotliDecompressSync(packed).toString("utf8");
    }
    try {
      const parsed = JSON.parse(json) as { value?: unknown } | null;
      if (!parsed || typeof parsed.value !== "string") return null;
      return Buffer.from(parsed.value, "base64");
    } catch {
      return null;
    }
  }

  it.each(["gzip", "brotli"] as const)(
    "a 1.1.2 instance reads the new %s format as a miss, not as a payload",
    async (algo) => {
      const wire = await encodeWireEnvelope(body, meta, plain, algo);
      expect(readAs112(wire)).toBeNull();
      // The frozen reader does read what 1.1.2 itself wrote.
      const legacy = await compressValue(plain, algo);
      expect(readAs112(legacy)?.equals(body)).toBe(true);
    }
  );
});
