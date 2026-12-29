import path from 'node:path';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { ServerStore } from './store.js';

async function main() {
  const config = loadConfig();
  const store = new ServerStore(config.dataFilePath, config.demoLicenseKeys);
  await store.init();

  let queueActive = false;
  let mediaName = '';
  let mountQueue: ((app: ReturnType<typeof createApp>) => void) | undefined;
  let youtube: Parameters<typeof createApp>[2];
  if (config.scheduleQueue && !config.databaseUrl) {
    console.warn('[droply-server] antrean jadwal tidak aktif: isi DATABASE_URL (PostgreSQL atau Neon) di apps/droply-server/.env');
  } else if (config.scheduleQueue) {
    try {
      const { ScheduleQueue, createQueueRoutes, openDatabase } = await import('./queue.js');
      const { createMediaStore } = await import('./media.js');
      const media = createMediaStore(path.dirname(config.dataFilePath), config.cloudinaryUrl);
      await media.check().catch((err: Error) => {
        console.warn(`[droply-server] Cloudinary belum bisa dipakai, penjadwalan video akan gagal: ${err.message}`);
      });
      const db = openDatabase(config.databaseUrl);
      if (config.youtubePilot) {
        const { YouTubeAccount } = await import('./youtubeAccount.js');
        youtube = await YouTubeAccount.open(db, config);
      }
      const account = youtube;
      const queue = await ScheduleQueue.open(db, media, account && ((input) => account.upload(input)));
      mediaName = `, media=${media.name}`;
      mountQueue = (app) => app.route('/queue', createQueueRoutes(queue, config.corsOrigins));
      setInterval(() => {
        queue.tick().catch((err: Error) => console.error('[droply-server] queue error:', err.message));
      }, 1000);
      queueActive = true;
    } catch (err) {
      console.warn(`[droply-server] antrean jadwal tidak aktif, gagal dibuka: ${(err as Error).message}`);
    }
  }

  const app = createApp(config, store, youtube);
  mountQueue?.(app);

  const hostname = config.youtubePilot || queueActive ? '127.0.0.1' : undefined;
  serve({ fetch: app.fetch, port: config.port, hostname }, (info) => {
    console.log(`[droply-server] listening on http://localhost:${info.port}`);
    console.log(`[droply-server] mode=${config.nodeEnv}, demoKeys=${config.demoLicenseKeys.length}, queue=${queueActive}${mediaName}`);
  });
}

main().catch((err) => {
  console.error('[droply-server] failed to start:', err);
  process.exit(1);
});
