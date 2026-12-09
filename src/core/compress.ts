// Deflate compression/decompression via the native Web Streams API
// (zero dependencies, works in modern browsers and Node 20+).
// Uses "deflate" (zlib-framed) rather than "deflate-raw" because Node 20
// does not yet support "deflate-raw".

/** Guard against corrupted or malicious payloads expanding unboundedly in memory. */
export const DEFAULT_MAX_DECOMPRESSED_BYTES = 25 * 1024 * 1024; // 25 MiB

export class DecompressionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecompressionError";
  }
}

async function runStream(
  data: Uint8Array,
  transform: TransformStream<Uint8Array, Uint8Array>,
  maxOutputBytes?: number,
): Promise<Uint8Array> {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      if (data.byteLength > 0) controller.enqueue(data);
      controller.close();
    },
  });

  const reader = source.pipeThrough(transform).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (maxOutputBytes !== undefined && total > maxOutputBytes) {
        await reader.cancel("Decompressed output exceeds safety limit");
        throw new DecompressionError(
          `Decompressed content exceeds maximum allowed size (${maxOutputBytes} bytes).`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function deflateBytes(data: Uint8Array): Promise<Uint8Array> {
  const stream = new CompressionStream("deflate") as unknown as TransformStream<Uint8Array, Uint8Array>;
  return runStream(data, stream);
}

export async function inflateBytes(
  data: Uint8Array,
  maxOutputBytes = DEFAULT_MAX_DECOMPRESSED_BYTES,
): Promise<Uint8Array> {
  const stream = new DecompressionStream("deflate") as unknown as TransformStream<Uint8Array, Uint8Array>;
  try {
    return await runStream(data, stream, maxOutputBytes);
  } catch (e) {
    if (e instanceof DecompressionError) throw e;
    throw new DecompressionError(
      `Failed to decompress payload: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/**
 * Compresses `data` only if the result is strictly smaller than the input.
 * Already-compressed files (ZIP, PNG, JPEG) or tiny strings automatically stay raw.
 */
export async function compressIfSmaller(
  data: Uint8Array,
): Promise<{ bytes: Uint8Array; compressed: boolean }> {
  if (data.byteLength === 0) return { bytes: data, compressed: false };
  const compressed = await deflateBytes(data);
  if (compressed.byteLength < data.byteLength) {
    return { bytes: compressed, compressed: true };
  }
  return { bytes: data, compressed: false };
}
