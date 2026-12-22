import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { AuthorizationError, authorizationHeader, savedAuthorization } from '../src/index.ts';

const PREFIX = 'LMSpec ';
const FIELDS: Record<number, string> = { 1: 'instanceId', 2: 'session', 4: 'subject' };

// A small protobuf reader, so the hand-written encoder is checked against the wire format.
function decode(header: string | undefined): Record<string, string> {
  assert.ok(header);
  assert.match(header, /^LMSpec [A-Za-z0-9_-]+$/, 'unpadded base64url after the prefix');
  const buffer = Buffer.from(header.slice(PREFIX.length), 'base64url');
  const out: Record<string, string> = {};
  let at = 0;
  const varint = () => {
    let value = 0;
    let shift = 0;
    for (;;) {
      const byte = buffer[at++];
      value += (byte & 0x7f) * 2 ** shift;
      if (!(byte & 0x80)) return value;
      shift += 7;
    }
  };
  while (at < buffer.length) {
    const name = FIELDS[varint() >> 3];
    const length = varint();
    out[name] = buffer.subarray(at, at + length).toString('utf8');
    at += length;
  }
  return out;
}

test('a session package decodes to the instance and the session', () => {
  const header = authorizationHeader({ instanceId: 'school-one', blackbaudSession: 'abc123' });
  assert.deepEqual(decode(header), { instanceId: 'school-one', session: 'abc123' });
});

test('a fixture subject package decodes to the subject', () => {
  assert.deepEqual(decode(authorizationHeader({ instanceId: 'fixture-instance', fixtureSubject: 'Ada' })), {
    instanceId: 'fixture-instance',
    subject: 'Ada',
  });
});

test('UTF-8 instance IDs and long printable tokens survive, including lengths that need two length bytes', () => {
  const session = 'a'.repeat(300);
  const header = authorizationHeader({ instanceId: 'écolé', blackbaudSession: session });
  assert.deepEqual(decode(header), { instanceId: 'écolé', session });
});

test('a package with no credential, or no instance, is refused', () => {
  for (const input of [{ instanceId: 'x' }, { blackbaudSession: 'abc' }, { fixtureSubject: 'Ada' }, { instanceId: 'x', blackbaudSession: '' }]) {
    assert.throws(() => authorizationHeader(input), AuthorizationError);
    assert.throws(() => authorizationHeader(input), /instance ID and one credential/);
  }
  assert.throws(() => authorizationHeader({ instanceId: 'x', blackbaudSession: 'a', fixtureSubject: 'Ada' }), AuthorizationError);
});

test('the header stays under the 6144 byte limit and the refusal never quotes the session', () => {
  const secret = 'S3CRET'.repeat(1200);
  assert.throws(
    () => authorizationHeader({ instanceId: 'x', blackbaudSession: secret }),
    (error: unknown) => error instanceof AuthorizationError && /larger than LMSpec allows/.test(error.message) && !error.message.includes('S3CRET'),
  );
  const ok = authorizationHeader({ instanceId: 'x', blackbaudSession: 'a'.repeat(4000) });
  assert.ok(Buffer.byteLength(ok) <= 6144);
});

const options = {
  sessionVariable: 'APP_SESSION',
  fileVariable: 'APP_SESSION_FILE',
  file: (home: string) => `${home}/.app/session.json`,
  instanceVariable: 'APP_INSTANCE_ID',
  defaultInstance: 'fallback-school',
};

const reader =
  (files: Record<string, string>) =>
  (path: string): string => {
    if (!(path in files)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    return files[path];
  };

test('the saved login supplies both the session and the instance', () => {
  const read = reader({ '/h/.app/session.json': JSON.stringify({ tt: 'cookie', instance: 'stlukes' }) });
  assert.deepEqual(decode(savedAuthorization({ ...options, env: {}, read, home: '/h' })), { instanceId: 'stlukes', session: 'cookie' });
});

test('the environment instance overrides the saved one, and the file variable moves the file', () => {
  const read = reader({ '/x/s.json': JSON.stringify({ tt: 'cookie', instance: 'stlukes' }) });
  const env = { APP_SESSION_FILE: '/x/s.json', APP_INSTANCE_ID: 'other' };
  assert.equal(decode(savedAuthorization({ ...options, env, read, home: '/h' })).instanceId, 'other');
  assert.equal(decode(savedAuthorization({ ...options, env: { APP_SESSION_FILE: '/x/s.json' }, read, home: '/h' })).instanceId, 'stlukes');
});

test('a saved login without an instance uses the configured one', () => {
  const read = reader({ '/h/.app/session.json': JSON.stringify({ tt: 'cookie' }) });
  assert.equal(decode(savedAuthorization({ ...options, env: {}, read, home: '/h' })).instanceId, 'fallback-school');
});

test('the environment session wins over the file and skips reading it', () => {
  const read = () => assert.fail('the file must not be read');
  const header = savedAuthorization({ ...options, env: { APP_SESSION: 'fromenv' }, read, home: '/h' });
  assert.deepEqual(decode(header), { instanceId: 'fallback-school', session: 'fromenv' });
  // Its instance still comes from the environment or the configured one.
  assert.equal(decode(savedAuthorization({ ...options, env: { APP_SESSION: 'fromenv', APP_INSTANCE_ID: 'env-school' }, read, home: '/h' })).instanceId, 'env-school');
});

test('with no login, a missing file, bad JSON or an empty cookie all mean no header', () => {
  const env = {};
  assert.equal(savedAuthorization({ ...options, env, read: reader({}), home: '/h' }), undefined);
  assert.equal(savedAuthorization({ ...options, env, read: reader({ '/h/.app/session.json': '{nope' }), home: '/h' }), undefined);
  assert.equal(savedAuthorization({ ...options, env, read: reader({ '/h/.app/session.json': '{"tt":""}' }), home: '/h' }), undefined);
  assert.equal(savedAuthorization({ ...options, env, read: reader({ '/h/.app/session.json': '{"tt":42}' }), home: '/h' }), undefined);
  // An empty environment session falls back to the file.
  assert.equal(savedAuthorization({ ...options, env: { APP_SESSION: '' }, read: reader({}), home: '/h' }), undefined);
});

test('LMSpec 1.1 profile matches generated protobuf and rejects invalid input', () => {
  const profiled = { profile: 'org.lmspec.fixture.v1', value: 'Alice' };
  const header = authorizationHeader({ instanceId: 'school', profiled });
  assert.equal(Buffer.from(header.slice(7), 'base64url').toString('hex'),
    '0a067363686f6f6c2a1e0a156f72672e6c6d737065632e666978747572652e76311205416c696365');
  for (const profile of ['example', 'a.v0', 'https://example.v1']) {
    assert.throws(() => authorizationHeader({ instanceId: 'school', profiled: { ...profiled, profile } }), AuthorizationError);
  }
  for (const value of ['a b', 'é', 'a\n']) {
    assert.throws(() => authorizationHeader({ instanceId: 'school', profiled: { ...profiled, value } }), AuthorizationError);
  }
  assert.throws(() => authorizationHeader({ instanceId: 'é'.repeat(65), profiled }), AuthorizationError);
});
