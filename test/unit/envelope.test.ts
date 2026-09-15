import { describe, it, expect } from "vitest";
import { packEnvelope, unpackEnvelope, InvalidEnvelopeError, ContentType, ENVELOPE_VERSION, ENVELOPE_HEADER_BYTES } from "../../src/core/envelope";

describe("envelope", () => {
  it("round-trips text content with no filename", () => {
    const content = new TextEncoder().encode("hello world");
    const packed = packEnvelope({ contentType: ContentType.TEXT, filename: null, content });
    const unpacked = unpackEnvelope(packed);
    expect(unpacked.contentType).toBe(ContentType.TEXT);
    expect(unpacked.filename).toBeNull();
    expect([...unpacked.content]).toEqual([...content]);
  });

  it("round-trips binary content with a filename", () => {
    const content = new Uint8Array([0, 1, 2, 255, 254, 128, 0, 0]);
    const packed = packEnvelope({ contentType: ContentType.BINARY, filename: "secret-key.bin", content });
    const unpacked = unpackEnvelope(packed);
    expect(unpacked.contentType).toBe(ContentType.BINARY);
    expect(unpacked.filename).toBe("secret-key.bin");
    expect([...unpacked.content]).toEqual([...content]);
  });

  it("packed size matches header + filename + content exactly", () => {
    const content = new Uint8Array(100);
    const packed = packEnvelope({ contentType: ContentType.BINARY, filename: "abcd.txt", content });
    expect(packed.length).toBe(ENVELOPE_HEADER_BYTES + "abcd.txt".length + content.length);
  });

  it("handles empty content", () => {
    const packed = packEnvelope({ contentType: ContentType.TEXT, filename: null, content: new Uint8Array(0) });
    const unpacked = unpackEnvelope(packed);
    expect(unpacked.content.length).toBe(0);
  });

  it("supports a non-ASCII (UTF-8) filename", () => {
    const filename = "résumé-données.bin";
    const packed = packEnvelope({ contentType: ContentType.BINARY, filename, content: new Uint8Array([1, 2, 3]) });
    const unpacked = unpackEnvelope(packed);
    expect(unpacked.filename).toBe(filename);
  });

  it("rejects a filename longer than 255 bytes", () => {
    const longName = "a".repeat(256) + ".bin";
    expect(() => packEnvelope({ contentType: ContentType.BINARY, filename: longName, content: new Uint8Array(1) })).toThrow();
  });

  it("rejects an unrecognized envelope version", () => {
    const packed = packEnvelope({ contentType: ContentType.TEXT, filename: null, content: new Uint8Array([1, 2, 3]) });
    packed[0] = ENVELOPE_VERSION + 1;
    expect(() => unpackEnvelope(packed)).toThrow(InvalidEnvelopeError);
  });

  it("rejects a truncated envelope (shorter than the header)", () => {
    expect(() => unpackEnvelope(new Uint8Array([ENVELOPE_VERSION, ContentType.TEXT]))).toThrow(InvalidEnvelopeError);
  });

  it("rejects a filename length that overruns the actual data", () => {
    const packed = new Uint8Array([ENVELOPE_VERSION, ContentType.TEXT, 50, 1, 2, 3]); // claims a 50-byte filename but only has 3 bytes left
    expect(() => unpackEnvelope(packed)).toThrow(InvalidEnvelopeError);
  });

  it("rejects an unrecognized content type byte", () => {
    const packed = new Uint8Array([ENVELOPE_VERSION, 99, 0]);
    expect(() => unpackEnvelope(packed)).toThrow(InvalidEnvelopeError);
  });
});
