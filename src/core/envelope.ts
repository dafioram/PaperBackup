// The envelope wraps the *content* (text or arbitrary binary) with just
// enough metadata for the decoder to know what it got back - a content
// type tag, compression method, and an optional filename if the input
// came from a file. This wrapping happens BEFORE encryption, so the
// content type, compression flag, and filename are covered by the
// passphrase too.
//
// Layout (v2):
//   [ 1 byte  envelope version ]  (2)
//   [ 1 byte  content type     ]  (0 = text, 1 = binary)
//   [ 1 byte  compression      ]  (0 = none, 1 = deflate)
//   [ 1 byte  filename length  ]  (0-255, 0 = no filename)
//   [ N bytes filename, UTF-8  ]  (only present if filename length > 0)
//   [ remaining bytes: content ]  (raw or deflate-compressed)
//
// v1 envelopes (3-byte header, no compression byte) are still decoded
// for backward compatibility with previously printed pages.

export const ENVELOPE_VERSION = 2;
export const ENVELOPE_HEADER_BYTES = 4; // version + content type + compression + filename length
const ENVELOPE_V1_HEADER_BYTES = 3;
const MAX_FILENAME_BYTES = 255;

export const ContentType = {
  TEXT: 0,
  BINARY: 1,
} as const;
export type ContentTypeValue = (typeof ContentType)[keyof typeof ContentType];

export const Compression = {
  NONE: 0,
  DEFLATE: 1,
} as const;
export type CompressionValue = (typeof Compression)[keyof typeof Compression];

export interface Envelope {
  contentType: ContentTypeValue;
  compression?: CompressionValue;
  filename: string | null;
  content: Uint8Array;
}

export interface UnpackedEnvelope {
  contentType: ContentTypeValue;
  compression: CompressionValue;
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
  const compression = env.compression ?? Compression.NONE;
  const filenameBytes = env.filename ? new TextEncoder().encode(env.filename) : new Uint8Array(0);
  if (filenameBytes.length > MAX_FILENAME_BYTES) {
    throw new Error(`Filename too long: ${filenameBytes.length} bytes (max ${MAX_FILENAME_BYTES})`);
  }

  const out = new Uint8Array(ENVELOPE_HEADER_BYTES + filenameBytes.length + env.content.length);
  out[0] = ENVELOPE_VERSION;
  out[1] = env.contentType;
  out[2] = compression;
  out[3] = filenameBytes.length;
  out.set(filenameBytes, ENVELOPE_HEADER_BYTES);
  out.set(env.content, ENVELOPE_HEADER_BYTES + filenameBytes.length);
  return out;
}

export function unpackEnvelope(bytes: Uint8Array): UnpackedEnvelope {
  if (bytes.length < ENVELOPE_V1_HEADER_BYTES) {
    throw new InvalidEnvelopeError("Content too short to contain a valid envelope header.");
  }
  const version = bytes[0];
  if (version !== 1 && version !== ENVELOPE_VERSION) {
    throw new InvalidEnvelopeError(
      `Unrecognized content format (envelope version ${version}) - this may have been created by an incompatible version of this app.`,
    );
  }

  const headerBytes = version === 1 ? ENVELOPE_V1_HEADER_BYTES : ENVELOPE_HEADER_BYTES;
  if (bytes.length < headerBytes) {
    throw new InvalidEnvelopeError("Content too short to contain a valid envelope header.");
  }

  const contentType = bytes[1] as ContentTypeValue;
  if (contentType !== ContentType.TEXT && contentType !== ContentType.BINARY) {
    throw new InvalidEnvelopeError(`Unrecognized content type byte: ${contentType}`);
  }

  let compression: CompressionValue = Compression.NONE;
  let filenameLength: number;
  if (version === 1) {
    filenameLength = bytes[2];
  } else {
    compression = bytes[2] as CompressionValue;
    if (compression !== Compression.NONE && compression !== Compression.DEFLATE) {
      throw new InvalidEnvelopeError(`Unrecognized compression byte: ${compression}`);
    }
    filenameLength = bytes[3];
  }

  if (bytes.length < headerBytes + filenameLength) {
    throw new InvalidEnvelopeError("Content is shorter than its declared filename length.");
  }
  const filename =
    filenameLength > 0 ? new TextDecoder().decode(bytes.slice(headerBytes, headerBytes + filenameLength)) : null;
  const content = bytes.slice(headerBytes + filenameLength);
  return { contentType, compression, filename, content };
}
