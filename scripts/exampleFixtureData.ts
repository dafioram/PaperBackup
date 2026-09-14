// Pure data, no side effects - safe to import from both
// scripts/generate-example.ts (which writes files as a side effect) and
// test/integration/exampleFixture.test.ts (which must NOT regenerate the
// fixture just by importing this module).

export const EXAMPLE_TITLE = "Paper Backup demo document";
export const EXAMPLE_PASSPHRASE = "paper-backup-demo";
export const EXAMPLE_TEXT = `This is a demonstration document for the Paper Backup format.

It was encrypted with the passphrase "paper-backup-demo" and encoded at
the Standard print-quality profile, then rendered exactly the way the
"Generate pages" button in the app does it - so decoding these exact
files proves the whole round trip, not just the underlying math.

If you can read this after scanning the generated page(s), the format
works: encryption, Reed-Solomon erasure coding across QR tiles, and the
QR rendering/scanning pipeline all did their job.

Erasure coding means this document would still decode correctly even if
one of the pages below were lost or unreadable, as long as enough of the
other tiles came through - that's the entire point of spreading a
document across redundant, independently-recoverable pieces instead of
a single fragile QR code.
`.repeat(3);
