import { defineConfig } from "vite";

export default defineConfig({
  // Relative base so the built site works whether it's hosted at a domain
  // root or under a subpath (e.g. GitHub Pages project sites serve from
  // https://<user>.github.io/<repo>/ - an absolute "/" base would 404 there).
  base: "./",
  build: {
    // qrcode + pdf-lib + jsqr + our own crypto/erasure-coding logic land
    // around ~600kb minified for an app that does client-side encoding,
    // erasure coding, and encryption with zero server dependency - a
    // reasonable size, so the default 500kb warning is silenced here
    // rather than chased with premature code-splitting.
    chunkSizeWarningLimit: 900,
  },
});
