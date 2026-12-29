import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createMediaStore, type MediaStore } from './media.js';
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

test('video yang gagal dihapus dicoba lagi saat server dibuka', async () => {
  const stored = new Set<string>();
  let offline = true;
  const media: MediaStore = {
    name: 'cloudinary',
    maxVideoBytes: 3,
    save: async () => { stored.add('v1'); return 'v1'; },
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
