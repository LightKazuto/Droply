import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { loadConfig } from './config.js';
import { YouTubeAccount } from './youtubeAccount.js';

test('tiap pengguna punya channel sendiri, tercatat di database', async () => {
  const pg = new PGlite();
  const db = { query: (sql: string, params?: unknown[]) => pg.query(sql, params as never[]), end: () => pg.close() };
  const account = await YouTubeAccount.open(db as never, loadConfig(), Buffer.alloc(32, 1));
  const bundle = (channel: string) => ({ providerUserId: channel, displayName: channel, handle: `@${channel}`, refreshToken: 'rahasia' });

  await account.save(bundle('UCsatu') as never, 'usr_a');
  assert.equal(await account.channel('usr_b'), null);
  await account.save(bundle('UCdua') as never, 'usr_b');
  assert.equal((await account.channel('usr_a'))?.id, 'UCsatu');
  assert.equal((await account.channel('usr_b'))?.id, 'UCdua');

  const { rows } = await pg.query<{ id: string; token: string }>('SELECT id, token FROM youtube_account ORDER BY id');
  assert.deepEqual(rows.map((r) => r.id), ['usr_a', 'usr_b']);
  assert.ok(rows.every((r) => !r.token.includes('rahasia')));

  await account.disconnect('usr_a');
  assert.equal(await account.channel('usr_a'), null);
  assert.equal((await account.channel('usr_b'))?.id, 'UCdua');
  await pg.close();
});
