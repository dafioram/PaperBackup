import { describe, it, expect } from "vitest";
import { parseHex, bytesToHex, parseBase64, bytesToBase64 } from "../../src/core/binaryEncodings";

describe("hex", () => {
  it("round-trips arbitrary bytes", () => {
    const bytes = new Uint8Array([0, 1, 16, 127, 128, 255, 254]);
    expect([...parseHex(bytesToHex(bytes))]).toEqual([...bytes]);
  });

  it("parses a known hex string correctly", () => {
    expect([...parseHex("48656c6c6f")]).toEqual([0x48, 0x65, 0x6c, 0x6c, 0x6f]);
  });

  it("accepts uppercase and mixed case", () => {
    expect([...parseHex("DEADBEEF")]).toEqual([...parseHex("deadbeef")]);
    expect([...parseHex("DeAdBeEf")]).toEqual([...parseHex("deadbeef")]);
  });

  it("strips whitespace and newlines before parsing", () => {
    expect([...parseHex("de ad\nbe ef\n")]).toEqual([...parseHex("deadbeef")]);
  });

  it("rejects odd-length hex", () => {
    expect(() => parseHex("abc")).toThrow(/odd number/);
  });

  it("rejects non-hex characters", () => {
    expect(() => parseHex("zzzz")).toThrow(/not valid hex/i);
    expect(() => parseHex("12g4")).toThrow(/not valid hex/i);
  });

  it("rejects empty input", () => {
    expect(() => parseHex("")).toThrow(/no hex data/i);
    expect(() => parseHex("   ")).toThrow(/no hex data/i);
  });

  it("bytesToHex is always lowercase and zero-padded", () => {
    expect(bytesToHex(new Uint8Array([0, 5, 255]))).toBe("0005ff");
  });
});

describe("base64", () => {
  it("round-trips arbitrary bytes", () => {
    const bytes = new Uint8Array([0, 1, 16, 127, 128, 255, 254, 200, 33]);
    expect([...parseBase64(bytesToBase64(bytes))]).toEqual([...bytes]);
  });

  it("parses a known base64 string correctly", () => {
    expect([...parseBase64("SGVsbG8=")]).toEqual([...new TextEncoder().encode("Hello")]);
  });

  it("strips whitespace and newlines before parsing", () => {
    expect([...parseBase64("SGVs\nbG8=\n")]).toEqual([...parseBase64("SGVsbG8=")]);
  });

  it("rejects invalid characters", () => {
    expect(() => parseBase64("not valid base64!!!")).toThrow(/not valid base64/i);
  });

  it("rejects a length that isn't a multiple of 4", () => {
    expect(() => parseBase64("SGVsbG8")).toThrow(/multiple of 4/i);
  });

  it("rejects empty input", () => {
    expect(() => parseBase64("")).toThrow(/no base64 data/i);
  });

  it("round-trips through many random byte lengths", () => {
    for (let len = 0; len < 20; len++) {
      const bytes = new Uint8Array(len).map((_, i) => (i * 37 + len) % 256);
      if (len === 0) continue; // empty is a degenerate case handled separately
      expect([...parseBase64(bytesToBase64(bytes))]).toEqual([...bytes]);
    }
  });
});
