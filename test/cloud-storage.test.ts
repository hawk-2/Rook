import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { createStudentStore, studentKey, type Sql } from '../src/index.ts';

const identity = { provider: 'example', instance: 'school-one', kind: 'RESOURCE_KIND_USER' };
const ref = { provider_id: 'example', instance_id: 'school-one', kind: 'RESOURCE_KIND_USER', resource_id: 'u-1' };

test('the student key is fixed for one provider, instance and kind, and nothing else', () => {
  assert.equal(studentKey(ref, identity), '["example","school-one","u-1"]');
  for (const other of [
    { ...ref, provider_id: 'other' },
    { ...ref, instance_id: 'school-two' },
    { ...ref, kind: 'RESOURCE_KIND_GROUP' },
    { ...ref, resource_id: '' },
    { ...ref, resource_id: undefined },
  ]) {
    assert.equal(studentKey(other, identity), undefined);
  }
  assert.equal(studentKey(undefined, identity), undefined);
  assert.equal(studentKey(ref, { ...identity, instance: 'school-two' }), undefined);
});

interface Call { text: string; values: unknown[] }

function fakeSql() {
  const calls: Call[] = [];
  let failNext = false;
  let rows: Record<string, unknown>[] = [];
  const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ text: strings.join('?'), values });
    if (failNext) {
      failNext = false;
      return Promise.reject(new Error('connection refused'));
    }
    return Promise.resolve(rows);
  };
  const sql: Sql = Object.assign(tag, {
    begin: async <T>(callback: (tx: Sql) => Promise<T>): Promise<T> => callback(tx),
  });
  const tx: Sql = Object.assign(tag, { begin: sql.begin });
  return { sql, calls, fail: () => { failNext = true; }, rows: (next: Record<string, unknown>[]) => { rows = next; } };
}

test('the schema is created once inside a transaction that takes a lock', async () => {
  const { sql, calls } = fakeSql();
  const store = createStudentStore(sql);
  assert.deepEqual(await store.read('key', 'doc'), null);
  await store.save('key', 'doc', { a: 1 }, new Date('2026-01-02T03:04:05.000Z'));
  const schema = calls.slice(0, 2).map((call) => call.text.trim().split('\n')[0]);
  assert.deepEqual(schema, ['SELECT pg_advisory_xact_lock(826410732)', 'CREATE TABLE IF NOT EXISTS student_documents (']);
  assert.ok(calls[1].text.includes('PRIMARY KEY (student_key, document)'));
  assert.equal(calls.filter((call) => call.text.includes('CREATE TABLE')).length, 1, 'later calls reuse the schema');
});

test('a failed connection is retried on the next call', async () => {
  const { sql, calls, fail } = fakeSql();
  const store = createStudentStore(sql);
  fail();
  await assert.rejects(store.read('key', 'doc'), /connection refused/);
  assert.deepEqual(await store.read('key', 'doc'), null);
  assert.equal(calls.filter((call) => call.text.includes('pg_advisory_xact_lock')).length, 2);
});

test('a document is saved as JSON with its time, and an older save does not overwrite', async () => {
  const { sql, calls } = fakeSql();
  let time = Date.parse('2026-05-06T07:08:09.000Z');
  const store = createStudentStore(sql, { now: () => new Date(time) });
  await store.save('["example","school-one","u-1"]', 'notes', { done: [1, 2] });
  const save = calls.find((call) => call.text.includes('INSERT INTO'))!;
  assert.ok(save.text.includes('ON CONFLICT (student_key, document) DO UPDATE'));
  assert.ok(save.text.includes('WHERE student_documents.updated_at <= EXCLUDED.updated_at'));
  assert.ok(save.text.includes('?::jsonb, ?::timestamptz'));
  assert.deepEqual(save.values, ['["example","school-one","u-1"]', 'notes', '{"done":[1,2]}', '2026-05-06T07:08:09.000Z']);
  time += 1000;
  await store.save('k', 'notes', {}, new Date('2020-01-01T00:00:00.000Z'));
  const explicit = calls.filter((call) => call.text.includes('INSERT INTO'))[1];
  assert.equal(explicit.values[3], '2020-01-01T00:00:00.000Z', 'a given time wins over the clock');
});

test('a stored document comes back as it was saved, from JSON text or an object', async () => {
  const { sql, calls, rows } = fakeSql();
  const store = createStudentStore(sql);
  rows([{ data: '{"a":1}' }]);
  assert.deepEqual(await store.read('k', 'doc'), { a: 1 });
  rows([{ data: { a: 2 } }]);
  assert.deepEqual(await store.read('k', 'doc'), { a: 2 });
  rows([{ data: null }]);
  assert.equal(await store.read('k', 'doc'), null);
  const read = calls.find((call) => call.text.includes('SELECT data'))!;
  assert.ok(read.text.includes('WHERE student_key = ? AND document = ?'));
  assert.deepEqual(read.values, ['k', 'doc']);
});
