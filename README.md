# Paper Backup

Turn text into printable, camera-readable pages — a paper backup format
with more headroom than a single QR code. Text goes in, one or more pages
of QR tiles come out; a photo, scan, or PDF of those pages goes in, the
original text comes out. Runs entirely client-side (no server, nothing
uploaded anywhere) and is built to be hosted as a static site.

**[Try the live app](#deploying)** once you've deployed it, or run it
locally with the Quickstart below.

## How it works

1. **Encrypt (optional).** If you give a passphrase, the text is
   encrypted with AES-256-GCM, keyed by PBKDF2 (200,000 iterations).
2. **Erasure-code.** The (possibly encrypted) bytes are split into
   fixed-size shards, and extra parity shards are added using
   Reed-Solomon erasure coding over GF(256) — the same math behind RAID6
   and QR codes' own internal error correction, just applied across
   whole tiles instead of within one symbol. Any *k* of the resulting
   *k + m* shards reconstruct the original data, regardless of which
   ones are missing. That's what lets the reader tolerate a torn corner,
   a glare spot, or a lost page, as long as enough of the *other* tiles
   came through.
3. **Tile.** Each shard becomes one QR code, prefixed with a small
   header (document ID, shard index, block info, a truncated checksum).
4. **Page.** Tiles are laid out in a grid on a page, with a
   human-readable title/date/page-number strip and a printed scale
   reference so a mis-scaled print can still be sanity-checked by eye.
5. **Decode reverses this**: locate tiles in an image → group by their
   erasure-coding block → reconstruct each block once enough shards are
   in → verify the checksum → decrypt if needed.

See [`src/core`](src/core) for the implementation; each file has a
comment explaining its piece of the pipeline.

## Quickstart

```bash
npm install
npm run dev        # local dev server with hot reload
npm run build      # production build -> dist/
npm run preview    # serve the production build locally
```

Requires Node 20+.

## Using the app

**Encode tab:** paste text, optionally set a title and a passphrase,
pick a print-quality profile and page size, and click "Generate pages".
You get a downloadable PNG per page and one combined PDF. **When
printing, choose "Actual size" in the print dialog, not "Fit to page"**
— auto-scaling changes the tile spacing this format assumes.

**Decode tab:** upload a photo, a scan, or a PDF (you can select several
files at once — extra pages, or a couple of retry photos of the same
page), or use "Use camera instead" to scan continuously: hover the phone
over the page and tiles accumulate automatically as different regions
come into view, with a live progress readout. Enter the passphrase if
the document was encrypted, click Decode.

## Print-quality profiles

Each profile bundles a QR version/error-correction level, a physical
tile size, an export DPI, and a parity (redundancy) ratio. Effective
density figures below are for a single-page US Letter document, and are
engineering estimates from the QR capacity table and page geometry —
**not** lab-measured guarantees. See "Tuning the density profiles"
below before relying on them for anything irreplaceable.

| Profile  | QR version/ECC | Tile size | DPI | Parity | ~Effective density |
|----------|-----------------|-----------|-----|--------|---------------------|
| Robust   | V8 / Q          | 28mm      | 300 | 50%    | ~2.5 KB/page |
| Standard | V12 / M         | 26mm      | 300 | 35%    | ~10.5 KB/page |
| Archival | V24 / M         | 24mm      | 600 | 25%    | ~49.6 KB/page |

- **Robust** assumes a single, possibly imperfect handheld phone photo in
  average light.
- **Standard** (the default) assumes one reasonably careful handheld
  photo.
- **Archival** assumes a flatbed scan or a steady tripod macro shot, not
  a casual snapshot — the modules are small enough that handheld capture
  is genuinely harder.

The page-count estimate updates live in the Encode tab as you type, so
you don't need to do this math yourself.

## Wire format

Every QR tile's payload is a 29-byte header followed by shard data:

| Bytes | Field | Notes |
|---|---|---|
| 1 | magic | `0xA5` |
| 1 | format version | currently `1` |
| 1 | flags | bit 0 = encrypted |
| 1 | reserved | |
| 4 | document ID | random per encode; lets a decode session ignore tiles from an unrelated document |
| 4 | total payload length | length of the full (encrypted or raw) payload |
| 2 | shard payload size | bytes of data per shard (constant across the document) |
| 2 | block size | max data shards per erasure-coding block |
| 1 | block index | which block this shard belongs to |
| 2 | local shard index | index within its block (data shards first, then parity) |
| 2 | local parity count | parity shard count for this block |
| 8 | payload hash prefix | first 8 bytes of SHA-256(payload), replicated in every tile |

GF(256) caps a single Reed-Solomon block at 255 total shards, so
documents needing more shards than that span multiple independent
blocks automatically (see `computeBlockSize`/`planBlockSizing` in
[`src/core/protocol.ts`](src/core/protocol.ts)) — losing an entire block
doesn't affect any other block's recoverability.

DPI/print settings are **not** encoded anywhere — QR decoding is
resolution-agnostic, and the decoder self-calibrates to whatever pixel
resolution the input image actually has (see `locateTilesByKnownGrid` in
[`src/core/decode.ts`](src/core/decode.ts)) rather than trusting a
nominal print DPI.

## Testing

```bash
npm test              # unit + integration tests (Vitest)
npm run typecheck     # tsc --noEmit
npm run test:e2e        # end-to-end tests, headless (CI-friendly)
npm run test:e2e:headed # end-to-end tests, a real visible browser window
```

The unit/integration suite (`test/unit`, `test/integration`) covers the
GF(256)/Reed-Solomon math, encryption, the wire format, density
profiles, PDF export, and — most importantly — full round trips that
render real pages with `node-canvas` and decode them back with the exact
same code the browser UI uses, including an encrypted round trip, a
wrong-passphrase rejection, page-level erasure tolerance, and
cross-document contamination prevention. None of that needs a browser.

`test/integration/exampleFixture.test.ts` loads the committed example
at [`examples/sample-encoded/`](examples/sample-encoded) from disk and
decodes it — a real, working example you can also try by hand (open the
app, Decode tab, upload `document.pdf`, passphrase `paper-backup-demo`).
Regenerate it after any wire-format change with:

```bash
npx vite-node scripts/generate-example.ts
```

`test/e2e/app.spec.ts` (Playwright) drives the actual UI: generate →
download → switch tabs → re-upload → decode, for a plain document, an
encrypted one (including a wrong-passphrase check), and a PDF download.
First-time setup needs real browser binaries:

```bash
npx playwright install chromium
npm run test:e2e:headed   # visible browser window
npm run test:e2e          # headless, e.g. in CI
```

On a headless Linux machine/CI runner, headed mode needs a virtual
display: `xvfb-run npm run test:e2e:headed`.

## Known limitations

- **No perspective/rotation correction.** The decoder assumes a
  reasonably flat, reasonably page-filling capture (it self-calibrates
  scale, but not skew). A photo taken at a sharp angle may not decode
  via the known-grid path — retake it flatter, or use the live camera
  scanner, which works at closer range per-tile and is more forgiving.
- **jsQR only locates one QR symbol per call**, and — this is the more
  important discovery — it actually finds *nothing at all* when 2+
  symbols are visible in a single call, not just "the first one." The
  decoder works around this by slicing images into precomputed grid
  cells (this format only ever produces 6 possible page layouts: 3
  density profiles × 2 page sizes) and decoding one cell at a time; a
  sparse fallback handles close-up frames with just a few tiles. See the
  comment at the top of `src/core/decode.ts`.
- **Density figures are estimates**, not measurements. Print real test
  pages at each profile and photograph them under realistic conditions
  (dim room, angled, cheap phone vs. flagship) before depending on this
  for anything you can't reproduce another way.
- Camera scanning needs HTTPS (or `localhost`) — a browser requirement
  for `getUserMedia`, not something this app can work around.

## Deploying

The included GitHub Actions workflow (`.github/workflows/deploy.yml`)
builds and deploys to GitHub Pages automatically on every push to
`main`. To enable it: push this repo to GitHub, then in **Settings →
Pages**, set "Source" to "GitHub Actions". `vite.config.ts` uses a
relative base path, so the build works at any subpath without further
configuration — GitHub Pages or otherwise (Netlify, Vercel, Cloudflare
Pages, or just `npm run build` and serve `dist/` from any static host).

`.github/workflows/ci.yml` runs type-checking, the unit/integration
suite, and a production build on every push and pull request.

## Tuning the density profiles

The three profiles in [`src/core/density.ts`](src/core/density.ts) are a
reasonable starting point, not a final answer. If you print test pages
and find a profile is more (or less) reliable than expected under your
own camera/printer/lighting, adjust `qrVersion`, `qrEcc`, `tileSizeMm`,
`dpi`, or `parityRatio` for that profile — every other part of the
pipeline (chunking, block sizing, page layout, the decoder's known-grid
search) derives itself from those five numbers, so nothing else needs to
change.

## Security notes

- Encryption is AES-256-GCM with a PBKDF2-SHA256 key (200,000
  iterations), both via the browser's native Web Crypto API — no
  encryption code was hand-rolled.
- There is no password recovery. Losing the passphrase means losing the
  data, by design.
- Everything happens in your browser. No network request is ever made
  with your text, passphrase, or scanned images.

## License

MIT — see [LICENSE](LICENSE).
