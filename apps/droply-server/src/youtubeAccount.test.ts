import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { loadConfig } from './config.js';
import { createUserDataRoutes } from './userData.js';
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

test('data pustaka tersimpan per pengguna dan tidak terlihat pengguna lain', async () => {
  const pg = new PGlite();
  const db = { query: (sql: string, params?: unknown[]) => pg.query(sql, params as never[]), end: () => pg.close() };
  const routes = await createUserDataRoutes(db as never, async (header) => header ?? null);
  const send = (who: string, body: unknown) => routes.request('/', { method: 'POST', headers: { Authorization: who }, body: JSON.stringify(body) });
  const read = async (who: string) => ((await (await routes.request('/', { headers: { Authorization: who } })).json()) as { items: Array<{ data: { n: number } }> }).items;

  assert.equal((await routes.request('/')).status, 401);
  assert.equal((await send('a', { upsert: [{ kind: 'contact', id: '1', data: { n: 1 } }] })).status, 200);
  await send('a', { upsert: [{ kind: 'contact', id: '1', data: { n: 2 } }] });
  assert.deepEqual((await read('a')).map((i) => i.data.n), [2]);
  assert.deepEqual(await read('b'), []);
  await send('b', { remove: [{ kind: 'contact', id: '1' }] });
  assert.equal((await read('a')).length, 1);
  await send('a', { remove: [{ kind: 'contact', id: '1' }] });
  assert.deepEqual(await read('a'), []);
  assert.equal((await send('a', { upsert: [{ kind: 'lain', id: '1', data: {} }] })).status, 400);
  await pg.close();
});
