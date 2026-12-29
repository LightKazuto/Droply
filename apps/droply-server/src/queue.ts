/**
 * Antrean jadwal di server (PostgreSQL biasa atau Neon). Masih SIMULASI: tidak ada API platform yang dipanggil.
 * Hanya untuk SATU instance server per database: hasil query di-cache. Video disimpan lewat MediaStore (lihat media.ts).
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { Pool as NeonPool } from "@neondatabase/serverless";
import pg from "pg";
import { z } from "zod";
import { PLATFORMS, type Platform } from "@droply/contracts";
import type { MediaStore } from "./media.js";

export const MAX_QUEUE_BYTES = 200 * 1024 * 1024;
/** Jadwal yang telat lebih dari ini (mis. server mati) tidak dijalankan otomatis. */
export const LATE_LIMIT_MS = 5 * 60_000;

const ID = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const JOB_SCHEMA = z.object({
  /** true: disimpan sebagai draf (video ikut tersimpan), belum dijadwalkan. */
  draft: z.boolean().optional(),
  posts: z
    .array(z.object({ id: ID, videoFileName: z.string().max(200) }))
    .min(1)
    .max(20),
  targets: z
    .array(
      z.object({
        id: ID,
        postId: ID,
        platform: z.enum(PLATFORMS as [Platform, ...Platform[]]),
        accountHandle: z.string().max(120),
        scheduledAt: z.number().int().positive(),
        totalBytes: z.number().int().nonnegative(),
        title: z.string().max(500),
        caption: z.string().max(10_000),
        firstComment: z.string().max(10_000),
      }),
    )
    .min(1)
    .max(200),
});

const SCHEDULE_SCHEMA = z.object({ scheduledAt: z.number().int().positive() });

export type QueueJob = z.infer<typeof JOB_SCHEMA>;
export type QueueStatus =
  | "draft"
  | "scheduled"
  | "processing"
  | "succeeded"
  | "needs_confirmation";

export interface QueueTarget {
  id: string;
  status: QueueStatus;
  scheduledAt: number;
  progress: number;
}

export interface Sql {
  query<T>(text: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

export interface Database extends Sql {
  transaction<T>(work: (tx: Sql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function isNeonUrl(connectionString: string): boolean {
  try {
    return new URL(connectionString).hostname.endsWith(".neon.tech");
  } catch {
    return false;
  }
}

/**
 * Neon: WebSocket di port 443 (tetap jalan saat 5432 diblokir, butuh Node >= 22).
 * Selain itu: PostgreSQL biasa lewat TCP, port mengikuti URL (default 5432).
 */
export function openDatabase(connectionString: string): Database {
  const Pool = isNeonUrl(connectionString) ? (NeonPool as unknown as typeof pg.Pool) : pg.Pool;
  const pool = new Pool({ connectionString, max: 5, connectionTimeoutMillis: 15_000 });
  // Database bisa memutus koneksi yang menganggur; tanpa handler ini proses server ikut mati.
  pool.on("error", (err: Error) => console.error("[droply-server] koneksi database:", err.message));
  return {
    query: async <T>(text: string, params?: unknown[]) => ({
      rows: (await pool.query(text, params)).rows as T[],
    }),
    async transaction<T>(work: (tx: Sql) => Promise<T>) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await work({
          query: async <R>(text: string, params?: unknown[]) => ({
            rows: (await client.query(text, params)).rows as R[],
          }),
        });
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

export class ScheduleQueue {
  // Cache supaya database (Neon) bisa tidur saat tidak ada pekerjaan.
  private cache: QueueTarget[] | null = null;
  private nextWorkAt = 0;
  private ticking = false;

  private constructor(
    private readonly db: Database,
    private readonly media: MediaStore,
  ) {}

  get maxVideoBytes(): number {
    return this.media.maxVideoBytes;
  }

  static async open(db: Database, media: MediaStore): Promise<ScheduleQueue> {
    await db.query(
      "CREATE TABLE IF NOT EXISTS queue_posts (id TEXT PRIMARY KEY, video_name TEXT NOT NULL, media_file TEXT)",
    );
    await db.query(`CREATE TABLE IF NOT EXISTS queue_targets (
      id TEXT PRIMARY KEY, post_id TEXT NOT NULL, platform TEXT NOT NULL, status TEXT NOT NULL,
      scheduled_at BIGINT NOT NULL, progress INTEGER NOT NULL DEFAULT 0, payload JSONB NOT NULL
    )`);
    // Proses yang terpotong saat server mati hasilnya tidak diketahui, jadi jangan diulang otomatis.
    await db.query(
      "UPDATE queue_targets SET status = 'needs_confirmation', progress = 0 WHERE status = 'processing'",
    );
    const queue = new ScheduleQueue(db, media);
    // Coba lagi penghapusan video yang sebelumnya gagal (mis. internet mati).
    const leftover = await db.query<{ id: string }>("SELECT id FROM queue_posts WHERE media_file IS NOT NULL");
    for (const { id } of leftover.rows) await queue.cleanup(id);
    return queue;
  }

  private changed(): void {
    this.cache = null;
    this.nextWorkAt = 0;
  }

  async has(job: QueueJob): Promise<boolean> {
    const { rows } = await this.db.query(
      "SELECT id FROM queue_posts WHERE id = ANY($1) UNION ALL SELECT id FROM queue_targets WHERE id = ANY($2)",
      [job.posts.map((p) => p.id), job.targets.map((t) => t.id)],
    );
    return rows.length > 0;
  }

  async add(job: QueueJob, videos: Map<string, Blob>): Promise<void> {
    const files = new Map<string, string>();
    try {
      for (const [postId, video] of videos) files.set(postId, await this.media.save(video));
      await this.db.transaction(async (tx) => {
        for (const post of job.posts)
          await tx.query(
            "INSERT INTO queue_posts (id, video_name, media_file) VALUES ($1, $2, $3)",
            [post.id, post.videoFileName, files.get(post.id) ?? null],
          );
        for (const t of job.targets)
          await tx.query(
            "INSERT INTO queue_targets (id, post_id, platform, status, scheduled_at, payload) VALUES ($1, $2, $3, $4, $5, $6)",
            [t.id, t.postId, t.platform, job.draft ? "draft" : "scheduled", t.scheduledAt, JSON.stringify(t)],
          );
      });
      this.changed();
    } catch (err) {
      for (const ref of files.values()) await this.discard(ref);
      throw err;
    }
  }

  async list(): Promise<QueueTarget[]> {
    if (this.cache) return this.cache;
    const { rows } = await this.db.query<QueueTarget>(
      'SELECT id, status, scheduled_at AS "scheduledAt", progress FROM queue_targets ORDER BY scheduled_at',
    );
    // BIGINT dikembalikan sebagai string oleh driver pg.
    this.cache = rows.map((r) => ({ ...r, scheduledAt: Number(r.scheduledAt) }));
    return this.cache;
  }

  async runNow(id: string, now = Date.now()): Promise<"ok" | "missing" | "busy"> {
    const { rows } = await this.db.query(
      "UPDATE queue_targets SET status = 'scheduled', scheduled_at = $1 WHERE id = $2 AND status IN ('scheduled', 'needs_confirmation') RETURNING id",
      [now, id],
    );
    if (!rows.length) return this.refusal(id);
    this.changed();
    return "ok";
  }

  /** Menjadwalkan draf, atau mengganti jam jadwal yang belum jalan. */
  async schedule(id: string, at: number): Promise<"ok" | "missing" | "busy"> {
    const { rows } = await this.db.query(
      "UPDATE queue_targets SET status = 'scheduled', scheduled_at = $1 WHERE id = $2 AND status IN ('draft', 'scheduled', 'needs_confirmation') RETURNING id",
      [at, id],
    );
    if (!rows.length) return this.refusal(id);
    this.changed();
    return "ok";
  }

  /** Batal jadwal: kembali jadi draf, video tetap disimpan. */
  async unschedule(id: string): Promise<"ok" | "missing" | "busy"> {
    const { rows } = await this.db.query(
      "UPDATE queue_targets SET status = 'draft' WHERE id = $1 AND status IN ('draft', 'scheduled', 'needs_confirmation') RETURNING id",
      [id],
    );
    if (!rows.length) return this.refusal(id);
    this.changed();
    return "ok";
  }

  /** Hapus target. Video ikut dihapus setelah tidak ada target yang membutuhkannya. */
  async remove(id: string): Promise<"ok" | "missing" | "busy"> {
    const { rows } = await this.db.query<{ postId: string }>(
      `DELETE FROM queue_targets WHERE id = $1 AND status <> 'processing' RETURNING post_id AS "postId"`,
      [id],
    );
    if (!rows[0]) return this.refusal(id);
    this.changed();
    await this.cleanup(rows[0].postId);
    return "ok";
  }

  private async refusal(id: string): Promise<"missing" | "busy"> {
    const { rows } = await this.db.query("SELECT id FROM queue_targets WHERE id = $1", [id]);
    return rows.length ? "busy" : "missing";
  }

  /** Satu langkah worker. Simulasi selesai dalam beberapa langkah. */
  async tick(now = Date.now()): Promise<void> {
    if (this.ticking || now < this.nextWorkAt) return;
    this.ticking = true;
    // Ditandai dulu: add/runNow yang terjadi di tengah tick akan mengembalikannya ke 0.
    this.nextWorkAt = Number.POSITIVE_INFINITY;
    try {
      const finished = await this.db.query<{ postId: string; status: QueueStatus }>(
        `UPDATE queue_targets SET progress = LEAST(100, progress + 34),
           status = CASE WHEN progress + 34 >= 100 THEN 'succeeded' ELSE 'processing' END
         WHERE status = 'processing' RETURNING post_id AS "postId", status`,
      );
      const late = await this.db.query(
        "UPDATE queue_targets SET status = 'needs_confirmation' WHERE status = 'scheduled' AND scheduled_at < $1 RETURNING id",
        [now - LATE_LIMIT_MS],
      );
      const started = await this.db.query(
        "UPDATE queue_targets SET status = 'processing', progress = 0 WHERE status = 'scheduled' AND scheduled_at <= $1 RETURNING id",
        [now],
      );
      if (finished.rows.length || late.rows.length || started.rows.length) this.cache = null;
      for (const postId of new Set(finished.rows.filter((r) => r.status === "succeeded").map((r) => r.postId)))
        await this.cleanup(postId);
      const next = await this.db.query<{ running: number; due: string | null }>(
        `SELECT COUNT(*) FILTER (WHERE status = 'processing')::int AS running,
           MIN(scheduled_at) FILTER (WHERE status = 'scheduled') AS due FROM queue_targets`,
      );
      const { running, due } = next.rows[0]!;
      const wakeAt = running ? 0 : due === null ? Number.POSITIVE_INFINITY : Number(due);
      this.nextWorkAt = Math.min(this.nextWorkAt, wakeAt);
    } catch (err) {
      this.changed();
      throw err;
    } finally {
      this.ticking = false;
    }
  }

  /** Hapus video jika tidak ada lagi target yang masih membutuhkannya. */
  private async cleanup(postId: string): Promise<void> {
    const counts = await this.db.query<{ total: number; pending: number }>(
      "SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status <> 'succeeded')::int AS pending FROM queue_targets WHERE post_id = $1",
      [postId],
    );
    const { total, pending } = counts.rows[0]!;
    if (pending > 0) return;
    const post = await this.db.query<{ file: string | null }>(
      "SELECT media_file AS file FROM queue_posts WHERE id = $1",
      [postId],
    );
    const file = post.rows[0]?.file;
    // Gagal menghapus: referensinya disimpan agar dicoba lagi saat server dibuka.
    if (file && !(await this.discard(file))) return;
    await this.db.query("UPDATE queue_posts SET media_file = NULL WHERE id = $1", [postId]);
    if (total === 0) await this.db.query("DELETE FROM queue_posts WHERE id = $1", [postId]);
  }

  private async discard(ref: string): Promise<boolean> {
    try {
      await this.media.remove(ref);
      return true;
    } catch (err) {
      console.error("[droply-server] gagal menghapus video:", (err as Error).message);
      return false;
    }
  }

  close(): Promise<void> {
    return this.db.close();
  }
}

/**
 * Belum ada login pengguna, jadi hanya origin aplikasi yang terdaftar yang boleh mengakses.
 * Server juga hanya bind ke 127.0.0.1 selama antrean aktif (lihat index.ts).
 */
export function createQueueRoutes(
  queue: ScheduleQueue,
  allowedOrigins: string[],
) {
  const routes = new Hono();
  const fail = (code: string, message: string) => ({
    code,
    message,
    retryable: false,
  });

  routes.use("*", async (c, next) => {
    const origin = c.req.header("Origin");
    if (!origin || !allowedOrigins.includes(origin))
      return c.json(fail("QUEUE_FORBIDDEN", "Origin tidak diizinkan."), 403);
    c.header("Cache-Control", "no-store");
    await next();
  });

  routes.get("/targets", async (c) => c.json({ targets: await queue.list() }));

  routes.post(
    "/jobs",
    bodyLimit({
      maxSize: MAX_QUEUE_BYTES + 1024 * 1024,
      onError: (c) =>
        c.json(fail("QUEUE_TOO_LARGE", "Total video melebihi 200 MB."), 413),
    }),
    async (c) => {
      const form = await c.req.formData().catch(() => null);
      const raw = form?.get("job");
      let parsed: ReturnType<typeof JOB_SCHEMA.safeParse> | undefined;
      try {
        if (typeof raw === "string")
          parsed = JOB_SCHEMA.safeParse(JSON.parse(raw));
      } catch {
        /* JSON rusak. */
      }
      if (!form || !parsed?.success)
        return c.json(fail("QUEUE_BAD_JOB", "Data jadwal tidak valid."), 400);
      const job = parsed.data;
      const postIds = new Set(job.posts.map((p) => p.id));
      if (
        postIds.size !== job.posts.length ||
        new Set(job.targets.map((t) => t.id)).size !== job.targets.length ||
        job.targets.some((t) => !postIds.has(t.postId))
      ) {
        return c.json(fail("QUEUE_BAD_JOB", "Data jadwal tidak valid."), 400);
      }
      if (await queue.has(job))
        return c.json(
          fail("QUEUE_DUPLICATE", "Jadwal ini sudah ada di server."),
          409,
        );
      const videos = new Map<string, Blob>();
      for (const id of postIds) {
        const video = form.get(`video:${id}`);
        if (video instanceof Blob) videos.set(id, video);
      }
      if ([...videos.values()].some((v) => v.size > queue.maxVideoBytes))
        return c.json(
          fail("QUEUE_VIDEO_TOO_LARGE", `Satu video maksimal ${queue.maxVideoBytes / 1024 / 1024} MB.`),
          413,
        );
      try {
        await queue.add(job, videos);
      } catch (err) {
        console.error("[droply-server] gagal menyimpan jadwal:", (err as Error).message);
        return c.json(fail("QUEUE_SAVE_FAILED", "Server gagal menyimpan video atau jadwal. Cek log droply-server."), 502);
      }
      return c.json({ targets: await queue.list() }, 201);
    },
  );

  routes.post("/targets/:id/:action{run|schedule|cancel|delete}", async (c) => {
    const id = c.req.param("id");
    const action = c.req.param("action");
    let result: "ok" | "missing" | "busy";
    if (action === "schedule") {
      const body = SCHEDULE_SCHEMA.safeParse(await c.req.json().catch(() => null));
      if (!body.success || body.data.scheduledAt < Date.now() - 60_000)
        return c.json(fail("QUEUE_BAD_TIME", "Pilih waktu yang belum lewat."), 400);
      result = await queue.schedule(id, body.data.scheduledAt);
    } else if (action === "run") {
      result = await queue.runNow(id);
    } else if (action === "cancel") {
      result = await queue.unschedule(id);
    } else {
      result = await queue.remove(id);
    }
    if (result === "missing")
      return c.json(
        fail("QUEUE_NOT_FOUND", "Jadwal tidak ditemukan di server."),
        404,
      );
    if (result === "busy")
      return c.json(
        fail("QUEUE_BUSY", "Postingan ini sedang atau sudah diproses."),
        409,
      );
    return c.json({ ok: true });
  });

  return routes;
}
