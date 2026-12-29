import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LocalDatabaseSnapshot } from './db';
import { fingerprint, mergeFromServer, pendingChanges, type ServerItem } from './librarySync';

const snapshot = (ids: string[], synced?: Record<string, string>) => ({
  posts: [], postTargets: [], templates: [], copyTemplates: [], hashtagPools: [],
  mentionContacts: ids.map((id) => ({ id, alias: id })), synced
}) as unknown as LocalDatabaseSnapshot;
const remote = (...ids: string[]): ServerItem[] => ids.map((id) => ({ kind: 'contact', id, data: { alias: id, id } as never }));
const ids = (db: LocalDatabaseSnapshot) => db.mentionContacts.map((c) => c.id);

test('sinkron: gabung pertama, hapus dari mana pun tidak hidup lagi, edit lokal menang', () => {
  const first = mergeFromServer(snapshot(['a']), remote('b'));
  assert.deepEqual(ids(first), ['a', 'b']);
  assert.deepEqual(pendingChanges(first).upsert.map((u) => u.id), ['a']);
  assert.deepEqual(pendingChanges(first).remove, []);

  const synced = { 'contact:a': fingerprint({ id: 'a', alias: 'a' }), 'contact:b': fingerprint({ id: 'b', alias: 'b' }) };
  // b dihapus di komputer lain
  assert.deepEqual(ids(mergeFromServer(snapshot(['a', 'b'], synced), remote('a'))), ['a']);
  // b dihapus di sini, server belum tahu
  const deleted = mergeFromServer(snapshot(['a'], synced), remote('a', 'b'));
  assert.deepEqual(ids(deleted), ['a']);
  assert.deepEqual(pendingChanges(deleted).remove, [{ kind: 'contact', id: 'b' }]);

  const edited = snapshot(['a'], { 'contact:a': synced['contact:a'] });
  edited.mentionContacts[0]!.alias = 'baru';
  const merged = mergeFromServer(edited, remote('a'));
  assert.equal(merged.mentionContacts[0]!.alias, 'baru');
  assert.equal(pendingChanges(merged).upsert.length, 1);
});
