/**
 * ReadableStream <-> stored string for the cacheHandlers value field.
 *
 * Per the Next 16 spec (docs/next16-spec.md §2.2):
 *   value: ReadableStream<Uint8Array>
 *
 * Redis stores strings, so we materialize the stream into a Buffer, encode as
 * base64, persist as part of a JSON envelope, then reconstruct a single-chunk
 * ReadableStream on read. With `compression` on, the payload bytes are
 * compressed before the base64 step and the envelope gets a marker
 * (`encodeWireEnvelope`).
 *
 * Spec-mandated behavior on partial writes:
 *   "the stream may error partway through rendering. Your handler should
 *    decide whether to keep partial entries or discard them. Discarding is
 *    safer."
 * → readStreamFully throws on stream errors. The caller must catch and skip
 *   the SET operation when this throws.
 */

import {
  compressBytes,
  decompressBytes,
  decompressValue,
  MIN_COMPRESS_BYTES,
  type CompressionAlgo,
} from "../shared/compress.js";

export async function readStreamFully(
  stream: ReadableStream<Uint8Array>
): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  try {
     
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  // Buffer.concat accepts Uint8Array[] directly: one copy into the result.
  return Buffer.concat(chunks);
}

/** Wraps a Buffer in one chunk. The caller gives up the Buffer and all aliases. */
export function bufferToStream(buf: Buffer): ReadableStream<Uint8Array> {
  // Copy slices to avoid exposing bytes elsewhere in the allocation, including Node's pool.
  const chunk =
    buf.byteOffset === 0 && buf.byteLength === buf.buffer.byteLength
      ? new Uint8Array(buf.buffer, 0, buf.byteLength)
      : new Uint8Array(buf);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(chunk);
      controller.close();
    },
  });
}

export interface StoredEntryEnvelope {
  /** base64-encoded stream contents */
  value: string;
  tags: string[];
  stale: number;
  timestamp: number;
  expire: number;
  revalidate: number;
}

export function encodeEnvelope(
  buf: Buffer,
  meta: Omit<StoredEntryEnvelope, "value">
): string {
  const envelope: StoredEntryEnvelope = {
    value: buf.toString("base64"),
    ...meta,
  };
  return JSON.stringify(envelope);
}

export function decodeEnvelope(raw: string): StoredEntryEnvelope | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof (parsed as StoredEntryEnvelope).value !== "string"
    ) {
      return null;
    }
    return parsed as StoredEntryEnvelope;
  } catch {
    return null;
  }
}

export type EnvelopeMeta = Omit<StoredEntryEnvelope, "value">;

/**
 * Markers for envelopes whose `value` is the compressed payload (base64 of the
 * gzip/brotli bytes) rather than the payload itself. They are not the
 * `__ncgz__:` / `__ncbr__:` markers of `compressValue`, so a release up to
 * 1.1.2 (which knows only those) fails to parse these entries and counts them
 * as misses, instead of serving compressed bytes as an RSC payload.
 */
const GZIP_PAYLOAD_MARKER = "__ncgz2__:";
const BROTLI_PAYLOAD_MARKER = "__ncbr2__:";

/**
 * The string written to Redis. Without compression, or when the plain
 * envelope (`plain`, which the caller already built for the memory fallback)
 * is under MIN_COMPRESS_BYTES, that is `plain` itself. The size check is on
 * the envelope, as in `compressValue`, so the same entries are compressed as
 * in 1.1.2; a check on the payload would leave payloads of about 0.7–1 KiB
 * uncompressed and larger than 1.1.2 stored them. Otherwise the payload bytes
 * are compressed before base64: gzip/brotli see the payload instead of its
 * base64 text, and only the compressed bytes pay the base64 overhead.
 */
export async function encodeWireEnvelope(
  buf: Buffer,
  meta: EnvelopeMeta,
  plain: string,
  algo: CompressionAlgo | undefined
): Promise<string> {
  if (!algo || Buffer.byteLength(plain) < MIN_COMPRESS_BYTES) return plain;
  const marker = algo === "gzip" ? GZIP_PAYLOAD_MARKER : BROTLI_PAYLOAD_MARKER;
  return marker + encodeEnvelope(await compressBytes(buf, algo), meta);
}

export interface DecodedEntry {
  meta: EnvelopeMeta;
  body: Buffer;
}

/**
 * Decode any stored form of an entry: the marked envelope with a compressed
 * payload, the whole-envelope compression written up to 1.1.2 (`__ncgz__:` /
 * `__ncbr__:`), or the plain envelope. Resolves to null when the value is not
 * an entry and rejects on corrupt compressed data; callers treat both as a
 * miss.
 */
export async function decodeStoredEntry(
  raw: string
): Promise<DecodedEntry | null> {
  const algo: CompressionAlgo | undefined = raw.startsWith(GZIP_PAYLOAD_MARKER)
    ? "gzip"
    : raw.startsWith(BROTLI_PAYLOAD_MARKER)
      ? "brotli"
      : undefined;
  if (algo) {
    const marker =
      algo === "gzip" ? GZIP_PAYLOAD_MARKER : BROTLI_PAYLOAD_MARKER;
    const envelope = decodeEnvelope(raw.slice(marker.length));
    if (!envelope) return null;
    const compressed = Buffer.from(envelope.value, "base64");
    return {
      meta: metaOf(envelope),
      body: await decompressBytes(compressed, algo),
    };
  }
  const json = await decompressValue(raw);
  const envelope = json === null ? null : decodeEnvelope(json);
  if (!envelope) return null;
  return {
    meta: metaOf(envelope),
    body: Buffer.from(envelope.value, "base64"),
  };
}

function metaOf({ value: _value, ...meta }: StoredEntryEnvelope): EnvelopeMeta {
  return meta;
}
