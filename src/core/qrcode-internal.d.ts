// The `qrcode` package's public types (@types/qrcode) don't cover its
// internal modules, which we import directly in qrCapacity.ts to reuse
// its exact ISO/IEC 18004 capacity table instead of hand-copying one.

declare module "qrcode/lib/core/version.js" {
  const Version: {
    getCapacity(version: number, errorCorrectionLevel: unknown, mode: unknown): number;
  };
  export default Version;
}

declare module "qrcode/lib/core/mode.js" {
  const Mode: { BYTE: unknown; NUMERIC: unknown; ALPHANUMERIC: unknown; KANJI: unknown };
  export default Mode;
}

declare module "qrcode/lib/core/error-correction-level.js" {
  const ECLevel: { L: unknown; M: unknown; Q: unknown; H: unknown };
  export default ECLevel;
}
