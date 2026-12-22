// Builds the per-call credential an LMSpec connector requires: an authorization package
// naming the instance and carrying a session or a fixture subject.
// https://github.com/hawk-2/LMSpec/blob/main/docs/authorization.md
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// LMSpec limits the whole header value, prefix included.
const MAX_HEADER_BYTES = 6144;

/** Our own failures carry a message that is safe to log, because it never quotes a credential. */
export class AuthorizationError extends Error {}

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  while (rest > 0x7f) {
    bytes.push((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  bytes.push(rest);
  return Buffer.from(bytes);
}

/** A protobuf string field: tag, length, then the UTF-8 bytes. */
function stringField(number: number, value: string | Buffer): Buffer {
  const body = typeof value === 'string' ? Buffer.from(value, 'utf8') : value;
  return Buffer.concat([varint((number << 3) | 2), varint(body.length), body]);
}

export interface AuthorizationPackage {
  instanceId?: string;
  blackbaudSession?: string;
  fixtureSubject?: string;
  profiled?: { profile: string; value: string };
}

/**
 * `LMSpec <unpadded base64url of lmspec.common.v1.AuthorizationPackage>`.
 * Field 5 carries the versioned profile. Fields 2 and 4 keep legacy peers working.
 */
export function authorizationHeader({ instanceId, blackbaudSession, fixtureSubject, profiled }: AuthorizationPackage): string {
  const value = profiled?.value ?? blackbaudSession ?? fixtureSubject;
  const count = [blackbaudSession, fixtureSubject, profiled].filter(v => v !== undefined).length;
  if (!instanceId || Buffer.byteLength(instanceId) > 128 || count !== 1 ||
      typeof value !== 'string' || !/^[!-~]+$/.test(value) ||
      (profiled && !/^[a-z][a-z0-9.-]{0,126}[.]v[1-9][0-9]*$/.test(profiled.profile))) {
    throw new AuthorizationError('An authorization package needs an instance ID and one credential.');
  }
  const credential = profiled
    ? stringField(5, Buffer.concat([stringField(1, profiled.profile), stringField(2, value)]))
    : stringField(blackbaudSession ? 2 : 4, value);
  const header = `LMSpec ${Buffer.concat([stringField(1, instanceId), credential]).toString('base64url')}`;
  if (Buffer.byteLength(header) > MAX_HEADER_BYTES) {
    throw new AuthorizationError('The authorization package is larger than LMSpec allows.');
  }
  return header;
}

export interface SavedAuthorizationOptions {
  /** Environment variable holding a session, which wins over the saved file. */
  sessionVariable: string;
  /** Environment variable that moves the saved file. */
  fileVariable: string;
  /** The saved file for a home directory, when `fileVariable` is not set. */
  file: (home: string) => string;
  /** Environment variable holding the instance ID. It wins over the one saved with the session. */
  instanceVariable: string;
  /** The instance ID when neither the environment nor the saved file names one. */
  defaultInstance: string;
  env?: Record<string, string | undefined>;
  read?: (path: string, encoding: 'utf8') => string;
  home?: string;
}

/**
 * The header for the saved login, or undefined when nobody is signed in. It is read on every
 * call, so a new login takes effect without a restart. Reading the file, the environment and the
 * home directory are injectable, so nothing here has to touch this computer to be tested.
 */
export function savedAuthorization({
  sessionVariable,
  fileVariable,
  file,
  instanceVariable,
  defaultInstance,
  env = process.env,
  read = readFileSync,
  home = homedir(),
}: SavedAuthorizationOptions): string | undefined {
  let session = env[sessionVariable] || undefined;
  let savedInstance;
  if (!session) {
    const path = env[fileVariable] || file(home);
    let saved;
    try {
      saved = JSON.parse(read(path, 'utf8'));
    } catch {
      return undefined;
    }
    session = typeof saved?.tt === 'string' && saved.tt ? saved.tt : undefined;
    savedInstance = typeof saved?.instance === 'string' ? saved.instance : undefined;
  }
  if (!session) return undefined;
  const instanceId = env[instanceVariable] || savedInstance || defaultInstance;
  return authorizationHeader({ instanceId, blackbaudSession: session });
}
