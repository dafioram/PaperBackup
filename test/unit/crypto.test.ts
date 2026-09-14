import { describe, it, expect } from "vitest";
import {
  encryptWithPassphrase,
  decryptWithPassphrase,
  WrongPassphraseError,
  sha256,
  ENCRYPTION_OVERHEAD_BYTES,
} from "../../src/core/crypto";

describe("crypto", () => {
  it("round-trips plaintext through encrypt/decrypt", async () => {
    const plaintext = new TextEncoder().encode("The quick brown fox jumps over the lazy dog.");
    const blob = await encryptWithPassphrase(plaintext, "correct horse battery staple");
    const decrypted = await decryptWithPassphrase(blob, "correct horse battery staple");
    expect(new TextDecoder().decode(decrypted)).toBe("The quick brown fox jumps over the lazy dog.");
  });

  it("adds the expected fixed overhead", async () => {
    const plaintext = new Uint8Array(123);
    const blob = await encryptWithPassphrase(plaintext, "pw");
    expect(blob.length).toBe(plaintext.length + ENCRYPTION_OVERHEAD_BYTES);
  });

  it("rejects the wrong passphrase", async () => {
    const plaintext = new TextEncoder().encode("secret data");
    const blob = await encryptWithPassphrase(plaintext, "right-passphrase");
    await expect(decryptWithPassphrase(blob, "wrong-passphrase")).rejects.toThrow(WrongPassphraseError);
  });

  it("rejects corrupted ciphertext", async () => {
    const plaintext = new TextEncoder().encode("secret data");
    const blob = await encryptWithPassphrase(plaintext, "pw");
    const corrupted = new Uint8Array(blob);
    corrupted[corrupted.length - 1] ^= 0xff; // flip a bit in the GCM tag
    await expect(decryptWithPassphrase(corrupted, "pw")).rejects.toThrow(WrongPassphraseError);
  });

  it("produces different ciphertext for the same input each time (random salt/IV)", async () => {
    const plaintext = new TextEncoder().encode("same input");
    const a = await encryptWithPassphrase(plaintext, "pw");
    const b = await encryptWithPassphrase(plaintext, "pw");
    expect(a).not.toEqual(b);
  });

  it("sha256 is deterministic and matches a known vector", async () => {
    const empty = await sha256(new Uint8Array(0));
    const hex = [...empty].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(hex).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855".slice(0, 64));
  });
});
