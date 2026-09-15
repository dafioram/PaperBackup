// Strict parsers for the Hex and Base64 input modes. "Strict" is
// deliberate: silently stripping or guessing around malformed input is
// the wrong instinct for something meant to protect a secret - better to
// reject clearly than to guess wrong. Whitespace/newlines ARE stripped
// first, since pasting from a terminal or a wrapped text file commonly
// introduces those without changing the actual data.

export function parseHex(input: string): Uint8Array {
  const cleaned = input.replace(/\s+/g, "");
  if (cleaned.length === 0) {
    throw new Error("No hex data entered.");
  }
  if (cleaned.length % 2 !== 0) {
    throw new Error("Hex string has an odd number of characters - each byte needs exactly two hex digits.");
  }
  if (!/^[0-9a-fA-F]+$/.test(cleaned)) {
    throw new Error("Not valid hex: only the digits 0-9 and letters a-f/A-F are allowed.");
  }
  const bytes = new Uint8Array(cleaned.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;

export function parseBase64(input: string): Uint8Array {
  const cleaned = input.replace(/\s+/g, "");
  if (cleaned.length === 0) {
    throw new Error("No base64 data entered.");
  }
  if (!BASE64_PATTERN.test(cleaned)) {
    throw new Error("Not valid base64: only A-Z, a-z, 0-9, +, /, and trailing = padding are allowed.");
  }
  if (cleaned.length % 4 !== 0) {
    throw new Error("Base64 length must be a multiple of 4 - check for missing padding (=) characters.");
  }
  let binaryStr: string;
  try {
    binaryStr = atob(cleaned);
  } catch {
    throw new Error("Not valid base64.");
  }
  const bytes = new Uint8Array(binaryStr.length);
  for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binaryStr = "";
  for (const b of bytes) binaryStr += String.fromCharCode(b);
  return btoa(binaryStr);
}
