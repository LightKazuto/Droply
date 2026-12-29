import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { Auth, createSessionRoutes } from './auth.js';
import { createMediaStore, type MediaStore } from './media.js';
import { YouTubeAccount } from './youtubeAccount.js';
import { PilotError } from './youtubePilot.js';
import { createQueueRoutes, isNeonUrl, LATE_LIMIT_MS, ScheduleQueue, type Database, type QueueJob } from './queue.js';

const ORIGIN = 'http://localhost:5173';

function job(scheduledAt: number): QueueJob {
  const base = { postId: 'post_1', accountHandle: '@a', scheduledAt, totalBytes: 4, title: '', caption: 'halo', firstComment: '' };
  return {
    posts: [{ id: 'post_1', videoFileName: 'a.mp4' }],
    targets: [{ ...base, id: 'tgt_1', platform: 'youtube' }, { ...base, id: 'tgt_2', platform: 'tiktok' }]
  };
}

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'droply-queue-'));
const mediaCount = (dir: string) => fs.readdirSync(path.join(dir, 'queue-media')).length;
const statuses = async (queue: ScheduleQueue) => (await queue.list()).map((t) => t.status);

/** PostgreSQL asli di dalam proses. close() diabaikan agar data bertahan saat "restart". */
function memoryDb(): Database {
  const pg = new PGlite();
  return {
    query: <T>(text: string, params?: unknown[]) => pg.query<T>(text, params),
    transaction: <T>(work: Parameters<Database['transaction']>[0]) => pg.transaction((tx) => work(tx as never)) as Promise<T>,
    close: async () => {}
  };
}

test('jadwal berjalan pada waktunya, bertahan setelah restart, lalu video dihapus', async () => {
  const dir = tempDir();
  const db = memoryDb();
  let queue = await ScheduleQueue.open(db, createMediaStore(dir));
  await queue.add(job(10_000), new Map([['post_1', new Blob(['demo'])]]));
  await queue.tick(9_000);
  assert.deepEqual(await statuses(queue), ['scheduled', 'scheduled']);
  await queue.close();

  queue = await ScheduleQueue.open(db, createMediaStore(dir));
  for (let i = 0; i < 4; i++) await queue.tick(10_000);
  assert.deepEqual(await statuses(queue), ['succeeded', 'succeeded']);
  assert.equal(mediaCount(dir), 0);
  await queue.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('jadwal yang terlewat atau terpotong menunggu konfirmasi', async () => {
  const dir = tempDir();
  const db = memoryDb();
  let queue = await ScheduleQueue.open(db, createMediaStore(dir));
  await queue.add(job(10_000), new Map());
  await queue.tick(10_000 + LATE_LIMIT_MS + 1);
  assert.deepEqual(await statuses(queue), ['needs_confirmation', 'needs_confirmation']);

  assert.equal(await queue.runNow('tgt_1', 500_000), 'ok');
  await queue.tick(500_000);
  await queue.close();
  queue = await ScheduleQueue.open(db, createMediaStore(dir));
  assert.deepEqual(await statuses(queue), ['needs_confirmation', 'needs_confirmation']);
  await queue.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('API menolak origin asing, menyimpan video, dan membersihkan saat dibatalkan', async () => {
  const dir = tempDir();
  const queue = await ScheduleQueue.open(memoryDb(), createMediaStore(dir));
  const routes = createQueueRoutes(queue, [ORIGIN]);
  const form = () => {
    const body = new FormData();
    body.set('job', JSON.stringify(job(Date.now() + 60_000)));
    body.set('video:post_1', new Blob(['demo']), '../../evil.mp4');
    return body;
  };

  assert.equal((await routes.request('/targets')).status, 403);
  assert.equal((await routes.request('/jobs', { method: 'POST', headers: { Origin: 'https://evil.example' }, body: form() })).status, 403);
  const headers = { Origin: ORIGIN };
  assert.equal((await routes.request('/jobs', { method: 'POST', headers, body: form() })).status, 201);
  assert.equal(mediaCount(dir), 1);
  assert.equal((await routes.request('/jobs', { method: 'POST', headers, body: form() })).status, 409);
  assert.equal((await routes.request('/targets/tgt_1/delete', { method: 'POST', headers })).status, 200);
  assert.equal(mediaCount(dir), 1);
  assert.equal((await routes.request('/targets/tgt_2/delete', { method: 'POST', headers })).status, 200);
  assert.equal(mediaCount(dir), 0);
  assert.equal((await routes.request('/targets/tgt_2/run', { method: 'POST', headers })).status, 404);
  await queue.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('draf menyimpan video, bisa dijadwalkan, dan batal jadwal tidak menghapusnya', async () => {
  const dir = tempDir();
  const queue = await ScheduleQueue.open(memoryDb(), createMediaStore(dir));
  const routes = createQueueRoutes(queue, [ORIGIN]);
  const headers = { Origin: ORIGIN };
  const post = (url: string, body?: unknown) => routes.request(url, { method: 'POST', headers, body: body ? JSON.stringify(body) : undefined });

  await queue.add({ ...job(1_000), draft: true }, new Map([['post_1', new Blob(['demo'])]]));
  await queue.tick(Date.now());
  assert.deepEqual(await statuses(queue), ['draft', 'draft']);

  assert.equal((await post('/targets/tgt_1/schedule', { scheduledAt: 1_000 })).status, 400);
  assert.equal((await post('/targets/tgt_1/schedule', { scheduledAt: Date.now() + 60_000 })).status, 200);
  assert.equal((await post('/targets/tgt_1/cancel')).status, 200);
  assert.deepEqual(await statuses(queue), ['draft', 'draft']);
  assert.equal(mediaCount(dir), 1);

  await queue.schedule('tgt_1', 5_000);
  await queue.schedule('tgt_2', 5_000);
  for (let i = 0; i < 4; i++) await queue.tick(5_000);
  assert.deepEqual(await statuses(queue), ['succeeded', 'succeeded']);
  assert.equal(mediaCount(dir), 0);
  await queue.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('target live diupload sekali; hasil tidak pasti menunggu konfirmasi', async () => {
  const dir = tempDir();
  const live = { channelId: 'UC1', madeForKids: false, privacy: 'unlisted' as const, mimeType: 'video/mp4' as const };
  const base = job(1_000);
  const liveJob: QueueJob = { ...base, targets: [{ ...base.targets[0]!, title: 'Judul', live }] };
  const calls: string[] = [];
  let outcome: Error | null = new PilotError('LIVE_STATUS_UNKNOWN', 'x');
  const queue = await ScheduleQueue.open(memoryDb(), createMediaStore(dir), async (input) => {
    calls.push(`${input.title}:${input.file.type}:${input.file.size}:${input.privacy}`);
    if (outcome) throw outcome;
    return { videoId: 'abcdefghijk', privacy: 'unlisted' };
  });
  const run = async () => { await queue.tick(1_000); await queue.idle(); };

  await queue.add(liveJob, new Map([['post_1', new Blob(['demo'])]]));
  await run();
  await run();
  assert.deepEqual(await statuses(queue), ['needs_confirmation']);
  assert.equal(calls.length, 1);
  assert.equal(mediaCount(dir), 1);

  outcome = new PilotError('PILOT_SESSION_EXPIRED', 'Hubungkan ulang.');
  await queue.runNow('tgt_1', 1_000);
  await run();
  assert.equal((await queue.list())[0]!.error, 'Hubungkan ulang.');
  assert.deepEqual(await statuses(queue), ['failed']);

  outcome = null;
  await queue.runNow('tgt_1', 1_000);
  await run();
  const [done] = await queue.list();
  assert.deepEqual([done!.status, done!.videoId, done!.privacy, done!.error], ['succeeded', 'abcdefghijk', 'unlisted', null]);
  assert.equal(calls[2], 'Judul:video/mp4:4:unlisted');
  assert.equal(mediaCount(dir), 0);
  await queue.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('refresh token YouTube disimpan terenkripsi', async () => {
  const db = memoryDb();
  const account = await YouTubeAccount.open(db, {} as never, Buffer.alloc(32, 7));
  await account.save({ platform: 'youtube', providerUserId: 'UC1', displayName: 'Ch', handle: '@ch', accessToken: 'a', refreshToken: 'rahasia-refresh', expiresInSec: 3600, scopes: [] });
  const raw = (await db.query<{ token: string }>('SELECT token FROM youtube_account')).rows[0]!.token;
  assert.equal(raw.includes('rahasia'), false);
  assert.deepEqual(await account.channel(), { id: 'UC1', name: 'Ch', handle: '@ch' });
  await assert.rejects(account.upload({ file: new Blob(), title: 't', description: '', madeForKids: false, channelId: 'UC-lain' }), /tidak terhubung/);
  await account.disconnect();
  assert.equal(await account.channel(), null);
});

test('login: data lama diklaim akun pertama, pengguna lain tidak bisa melihat atau mengubah', async () => {
  const dir = tempDir();
  const db = memoryDb();
  const queue = await ScheduleQueue.open(db, createMediaStore(dir));
  await queue.add({ ...job(Date.now() + 60_000), draft: true }, new Map());
  const auth = await Auth.open(db, true, (owner) => queue.claim(owner));
  const routes = createQueueRoutes(queue, [ORIGIN], async (header) => (await auth.user(header))?.id ?? null);
  const session = createSessionRoutes(auth);
  const send = (url: string, body: unknown) => session.request(url, { method: 'POST', body: JSON.stringify(body) });

  assert.equal((await send('/register', { username: 'a', password: 'pendek' })).status, 400);
  const first = await (await send('/register', { username: 'Ilham', password: 'sandi-rahasia' })).json() as { token: string };
  const second = await (await send('/register', { username: 'budi', password: 'sandi-rahasia' })).json() as { token: string };
  assert.equal((await send('/register', { username: 'budi', password: 'sandi-rahasia' })).status, 409);
  assert.equal((await send('/login', { username: 'ilham', password: 'salah-sandi' })).status, 401);
  assert.equal((await send('/login', { username: 'ilham', password: 'sandi-rahasia' })).status, 200);

  const as = (token?: string) => ({ Origin: ORIGIN, ...(token && { Authorization: `Bearer ${token}` }) });
  const targets = async (token: string) => ((await (await routes.request('/targets', { headers: as(token) })).json()) as { targets: unknown[] }).targets.length;
  assert.equal((await routes.request('/targets', { headers: as() })).status, 401);
  assert.equal((await routes.request('/targets', { headers: as('token-palsu') })).status, 401);
  assert.equal(await targets(first.token), 2);
  assert.equal(await targets(second.token), 0);
  for (const action of ['run', 'cancel', 'delete'])
    assert.equal((await routes.request(`/targets/tgt_1/${action}`, { method: 'POST', headers: as(second.token) })).status, 404);

  await auth.logout(`Bearer ${first.token}`);
  assert.equal((await routes.request('/targets', { headers: as(first.token) })).status, 401);

  const closed = await Auth.open(db, false);
  await assert.rejects(closed.register({ username: 'cici', password: 'sandi-rahasia' }), /ditutup/);
  for (let i = 0; i < 8; i++) await assert.rejects(closed.login({ username: 'budi', password: 'salah-sandi' }), /salah/);
  await assert.rejects(closed.login({ username: 'budi', password: 'sandi-rahasia' }), /Terlalu banyak/);
  await queue.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('video yang gagal dihapus dicoba lagi saat server dibuka', async () => {
  const stored = new Set<string>();
  let offline = true;
  const media: MediaStore = {
    name: 'cloudinary',
    maxVideoBytes: 3,
    save: async () => { stored.add('v1'); return 'v1'; },
    read: async () => new Blob(),
    remove: async (ref) => {
      if (offline) throw new Error('offline');
      stored.delete(ref);
    },
    check: async () => {}
  };
  const db = memoryDb();
  let queue = await ScheduleQueue.open(db, media);

  const body = new FormData();
  body.set('job', JSON.stringify(job(Date.now() + 60_000)));
  body.set('video:post_1', new Blob(['demo']), 'a.mp4');
  const res = await createQueueRoutes(queue, [ORIGIN]).request('/jobs', { method: 'POST', headers: { Origin: ORIGIN }, body });
  assert.equal(res.status, 413);
  assert.equal(stored.size, 0);

  await queue.add(job(10_000), new Map([['post_1', new Blob(['demo'])]]));
  assert.equal(await queue.remove('tgt_1'), 'ok');
  assert.equal(await queue.remove('tgt_2'), 'ok');
  assert.equal(stored.size, 1);

  offline = false;
  queue = await ScheduleQueue.open(db, media);
  assert.equal(stored.size, 0);
});

test('CLOUDINARY_URL salah ditolak tanpa membocorkan isinya', () => {
  assert.equal(createMediaStore('x').name, 'disk');
  assert.equal(createMediaStore('x', 'cloudinary://key:secret@cloud').name, 'cloudinary');
  assert.throws(() => createMediaStore('x', 'key:rahasia'), (err: Error) => !err.message.includes('rahasia'));
});

test('driver dipilih dari alamat database', () => {
  assert.equal(isNeonUrl('postgresql://u:p@ep-x.ap-southeast-1.aws.neon.tech/db?sslmode=require'), true);
  assert.equal(isNeonUrl('postgresql://u:p@192.168.1.10:5432/droply'), false);
  assert.equal(isNeonUrl('postgresql://u:p@neon.tech.internal/droply'), false);
  assert.equal(isNeonUrl('bukan-url'), false);
});
