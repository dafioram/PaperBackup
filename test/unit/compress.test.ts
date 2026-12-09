import { describe, it, expect } from "vitest";
import { deflateBytes, inflateBytes, compressIfSmaller, DecompressionError } from "../../src/core/compress";
import { packEnvelope, unpackEnvelope, ContentType, Compression } from "../../src/core/envelope";

describe("compress", () => {
  it("round-trips UTF-8 text and shrinks repetitive content", async () => {
    const raw = new TextEncoder().encode("PaperBackup compression test. ".repeat(100));
    const { bytes, compressed } = await compressIfSmaller(raw);
    expect(compressed).toBe(true);
    expect(bytes.byteLength).toBeLessThan(raw.byteLength / 4);
    expect(await inflateBytes(bytes)).toEqual(raw);
  });

  it("auto-skips compression on tiny or incompressible data", async () => {
    const tiny = new TextEncoder().encode("hi");
    const resTiny = await compressIfSmaller(tiny);
    expect(resTiny.compressed).toBe(false);
    expect(resTiny.bytes).toEqual(tiny);

    const random = new Uint8Array(512);
    let x = 0x12345678;
    for (let i = 0; i < random.length; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      random[i] = x & 0xff;
    }
    const resRandom = await compressIfSmaller(random);
    expect(resRandom.compressed).toBe(false);
    expect(resRandom.bytes).toEqual(random);
  });

  it("enforces the decompression size limit", async () => {
    const raw = new Uint8Array(100_000);
    const compressed = await deflateBytes(raw);
    await expect(inflateBytes(compressed, 1024)).rejects.toThrow(DecompressionError);
  });

  it("decodes legacy v1 envelopes alongside v2 envelopes", () => {
    const payload = new TextEncoder().encode("legacy data");
    const v1 = new Uint8Array([1, ContentType.TEXT, 0, ...payload]);
    const unpackedV1 = unpackEnvelope(v1);
    expect(unpackedV1.compression).toBe(Compression.NONE);
    expect(unpackedV1.content).toEqual(payload);

    const v2 = packEnvelope({
      contentType: ContentType.TEXT,
      compression: Compression.DEFLATE,
      filename: null,
      content: payload,
    });
    const unpackedV2 = unpackEnvelope(v2);
    expect(unpackedV2.compression).toBe(Compression.DEFLATE);
  });
});
