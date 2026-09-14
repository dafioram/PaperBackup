// Passphrase encryption using the standard Web Crypto API (available
// natively in every browser - no external crypto library needed).
//
// Scheme: PBKDF2-SHA256 (200,000 iterations) derives a 256-bit key from
// the passphrase + a random salt, then AES-256-GCM encrypts the payload.
// AES-GCM is authenticated, so a wrong passphrase or corrupted ciphertext
// fails decryption loudly rather than returning silently-wrong bytes.
//
// Wire format of the encrypted blob (all fixed-size, no length prefixes needed):
//   [ 16 bytes salt ][ 12 bytes IV ][ ciphertext + 16 byte GCM tag ]

const SALT_LENGTH = 16;
const IV_LENGTH = 12;
const PBKDF2_ITERATIONS = 200_000;

export const ENCRYPTION_OVERHEAD_BYTES = SALT_LENGTH + IV_LENGTH + 16; // +16 for the GCM auth tag

async function deriveKey(passphrase: string, salt: Uint8Array): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: salt as BufferSource,
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptWithPassphrase(
  plaintext: Uint8Array,
  passphrase: string,
): Promise<Uint8Array> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_LENGTH));
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const key = await deriveKey(passphrase, salt);

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv as BufferSource }, key, plaintext as BufferSource),
  );

  const out = new Uint8Array(SALT_LENGTH + IV_LENGTH + ciphertext.length);
  out.set(salt, 0);
  out.set(iv, SALT_LENGTH);
  out.set(ciphertext, SALT_LENGTH + IV_LENGTH);
  return out;
}

export class WrongPassphraseError extends Error {
  constructor() {
    super("Decryption failed - wrong passphrase, or the data is corrupted beyond what reconstruction caught.");
    this.name = "WrongPassphraseError";
  }
}

export async function decryptWithPassphrase(
  blob: Uint8Array,
  passphrase: string,
): Promise<Uint8Array> {
  if (blob.length < SALT_LENGTH + IV_LENGTH + 16) {
    throw new WrongPassphraseError();
  }
  const salt = blob.slice(0, SALT_LENGTH);
  const iv = blob.slice(SALT_LENGTH, SALT_LENGTH + IV_LENGTH);
  const ciphertext = blob.slice(SALT_LENGTH + IV_LENGTH);
  const key = await deriveKey(passphrase, salt);

  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      ciphertext as BufferSource,
    );
    return new Uint8Array(plaintext);
  } catch {
    throw new WrongPassphraseError();
  }
}

/** SHA-256 of arbitrary bytes, used for the payload integrity check baked into every tile header. */
export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data as BufferSource));
}
