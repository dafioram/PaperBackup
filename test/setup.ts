import { webcrypto } from "node:crypto";

// The app's source code calls the standard `crypto.subtle` / `crypto.getRandomValues`
// Web Crypto API, which is available natively in every browser. Node also ships a
// Web Crypto implementation, just not always wired up to the global `crypto` name
// depending on the Node version/context - so tests polyfill it explicitly here.
if (!globalThis.crypto) {
  // @ts-expect-error - Node's webcrypto is API-compatible with the DOM lib types
  globalThis.crypto = webcrypto;
}
