// The `qrcode` package computes the ISO/IEC 18004 byte-mode capacity table
// internally but doesn't expose it on its public API surface. We reach into
// its internal module for the exact numbers rather than hand-copying a
// capacity table (which is easy to get subtly wrong). This is pinned down
// by a unit test against known reference values, so if a future `qrcode`
// upgrade ever restructures its internals, the test fails loudly instead
// of silently shipping wrong capacities.
//
// eslint-disable-next-line @typescript-eslint/no-var-requires
import QrVersion from "qrcode/lib/core/version.js";
// eslint-disable-next-line @typescript-eslint/no-var-requires
import QrMode from "qrcode/lib/core/mode.js";
// eslint-disable-next-line @typescript-eslint/no-var-requires
import QrECLevel from "qrcode/lib/core/error-correction-level.js";

export type QrEccLevel = "L" | "M" | "Q" | "H";

/** Maximum byte-mode payload (bytes) a QR code of this version/ECC level can hold. */
export function qrByteCapacity(version: number, ecc: QrEccLevel): number {
  return QrVersion.getCapacity(version, QrECLevel[ecc], QrMode.BYTE);
}

export function qrModuleCount(version: number): number {
  return 4 * version + 17;
}
