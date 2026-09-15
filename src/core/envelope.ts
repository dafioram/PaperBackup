// The envelope wraps the *content* (text or arbitrary binary) with just
// enough metadata for the decoder to know what it got back - a content
// type tag, and an optional filename if the input came from a file.
// This wrapping happens BEFORE encryption, so the content type and
// filename are covered by the passphrase too (nothing about what kind
// of data this is leaks to someone without the passphrase).
//
// Layout (all fixed-size except the filename itself):
//   [ 1 byte  envelope version ]
//   [ 1 byte  content type     ]
//   [ 1 byte  filename length  ]  (0-255, 0 = no filename)
//   [ N bytes filename, UTF-8 ]   (only present if filename length > 0)
//   [ remaining bytes: content ]

export const ENVELOPE_VERSION = 1;
export const ENVELOPE_HEADER_BYTES = 3; // version + content type + filename length (filename itself is variable)
const MAX_FILENAME_BYTES = 255;

export const ContentType = {
  TEXT: 0,
  BINARY: 1,
} as const;
export type ContentTypeValue = (typeof ContentType)[keyof typeof ContentType];

export interface Envelope {
  contentType: ContentTypeValue;
  filename: string | null;
  content: Uint8Array;
}

export class InvalidEnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidEnvelopeError";
  }
}

export function packEnvelope(env: Envelope): Uint8Array {
  const filenameBytes = env.filename ? new TextEncoder().encode(env.filename) : new Uint8Array(0);
  if (filenameBytes.length > MAX_FILENAME_BYTES) {
    throw new Error(`Filename too long: ${filenameBytes.length} bytes (max ${MAX_FILENAME_BYTES})`);
  }

  const out = new Uint8Array(ENVELOPE_HEADER_BYTES + filenameBytes.length + env.content.length);
  out[0] = ENVELOPE_VERSION;
  out[1] = env.contentType;
  out[2] = filenameBytes.length;
  out.set(filenameBytes, ENVELOPE_HEADER_BYTES);
  out.set(env.content, ENVELOPE_HEADER_BYTES + filenameBytes.length);
  return out;
}

export function unpackEnvelope(bytes: Uint8Array): Envelope {
  if (bytes.length < ENVELOPE_HEADER_BYTES) {
    throw new InvalidEnvelopeError("Content too short to contain a valid envelope header.");
  }
  const version = bytes[0];
  if (version !== ENVELOPE_VERSION) {
    throw new InvalidEnvelopeError(
      `Unrecognized content format (envelope version ${version}) - this may have been created by an incompatible version of this app.`,
    );
  }
  const contentType = bytes[1] as ContentTypeValue;
  if (contentType !== ContentType.TEXT && contentType !== ContentType.BINARY) {
    throw new InvalidEnvelopeError(`Unrecognized content type byte: ${contentType}`);
  }
  const filenameLength = bytes[2];
  if (bytes.length < ENVELOPE_HEADER_BYTES + filenameLength) {
    throw new InvalidEnvelopeError("Content is shorter than its declared filename length.");
  }
  const filename =
    filenameLength > 0 ? new TextDecoder().decode(bytes.slice(ENVELOPE_HEADER_BYTES, ENVELOPE_HEADER_BYTES + filenameLength)) : null;
  const content = bytes.slice(ENVELOPE_HEADER_BYTES + filenameLength);
  return { contentType, filename, content };
}
