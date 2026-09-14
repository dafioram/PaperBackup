// Galois Field GF(2^8) arithmetic.
//
// Used as the math underneath the Reed-Solomon erasure coder. This is a
// *separate* Reed-Solomon layer from the one built into every QR code -
// QR's own RS protects a single symbol against local pixel damage; this
// layer protects the whole document against losing entire tiles/pages.
//
// Primitive polynomial: x^8 + x^4 + x^3 + x^2 + 1  (0x11D), the same
// polynomial used by QR codes and AES. Any primitive polynomial would do;
// re-using a well-known one just makes this easier to cross-check.

const PRIMITIVE_POLYNOMIAL = 0x11d;
const FIELD_SIZE = 256;

const expTable = new Uint8Array(FIELD_SIZE * 2); // doubled to avoid % during multiply
const logTable = new Uint8Array(FIELD_SIZE);

function buildTables(): void {
  let x = 1;
  for (let i = 0; i < FIELD_SIZE - 1; i++) {
    expTable[i] = x;
    logTable[x] = i;
    x <<= 1;
    if (x & FIELD_SIZE) {
      x ^= PRIMITIVE_POLYNOMIAL;
    }
  }
  // Duplicate the table so gfMul can index [logA + logB] without wrapping.
  for (let i = FIELD_SIZE - 1; i < FIELD_SIZE * 2; i++) {
    expTable[i] = expTable[i - (FIELD_SIZE - 1)];
  }
}
buildTables();

export function gfAdd(a: number, b: number): number {
  return a ^ b; // addition and subtraction are XOR in GF(2^n)
}

export const gfSub = gfAdd;

export function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return expTable[logTable[a] + logTable[b]];
}

export function gfDiv(a: number, b: number): number {
  if (b === 0) throw new Error("gfDiv: division by zero");
  if (a === 0) return 0;
  return expTable[logTable[a] + (FIELD_SIZE - 1) - logTable[b]];
}

export function gfInverse(a: number): number {
  if (a === 0) throw new Error("gfInverse: 0 has no inverse");
  return expTable[FIELD_SIZE - 1 - logTable[a]];
}

export function gfPow(a: number, n: number): number {
  if (a === 0) return n === 0 ? 1 : 0;
  const e = ((logTable[a] * n) % (FIELD_SIZE - 1) + (FIELD_SIZE - 1)) % (FIELD_SIZE - 1);
  return expTable[e];
}
