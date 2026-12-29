/**
 * Pustaka dan riwayat milik tiap pengguna: satu baris per item.
 * Server hanya menyimpan; penggabungan dilakukan di aplikasi.
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { Database } from "./queue.js";

const KIND = z.enum(["contact", "pool", "copy", "template", "post", "target"]);
const ID = z.string().min(1).max(120);
const CHANGES = z.object({
  upsert: z.array(z.object({ kind: KIND, id: ID, data: z.record(z.unknown()) })).max(200).default([]),
  remove: z.array(z.object({ kind: KIND, id: ID })).max(1000).default([]),
});

export async function createUserDataRoutes(
  db: Database,
  authenticate: (authorization: string | undefined) => Promise<string | null>,
) {
  await db.query(
    "CREATE TABLE IF NOT EXISTS user_items (owner TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, data JSONB NOT NULL, PRIMARY KEY (owner, kind, id))",
  );
  const routes = new Hono<{ Variables: { owner: string } }>();
  routes.use("*", bodyLimit({ maxSize: 8 * 1024 * 1024 }));
  routes.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const owner = await authenticate(c.req.header("Authorization"));
    if (!owner) return c.json({ code: "AUTH_REQUIRED", message: "Masuk dulu.", retryable: false }, 401);
    c.set("owner", owner);
    await next();
  });
  routes.onError((err, c) => {
    console.error("[droply-server] data:", err.message);
    return c.json({ code: "INTERNAL_ERROR", message: "Gagal menyimpan data.", retryable: true }, 500);
  });

  routes.get("/", async (c) => {
    const { rows } = await db.query("SELECT kind, id, data FROM user_items WHERE owner = $1", [c.get("owner")]);
    return c.json({ items: rows });
  });

  routes.post("/", async (c) => {
    const parsed = CHANGES.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ code: "BAD_REQUEST", message: "Data tidak valid.", retryable: false }, 400);
    const owner = c.get("owner");
    const { upsert, remove } = parsed.data;
    if (upsert.length)
      await db.query(
        `INSERT INTO user_items (owner, kind, id, data)
         SELECT $1, x.kind, x.id, x.data FROM jsonb_to_recordset($2::jsonb) AS x(kind text, id text, data jsonb)
         ON CONFLICT (owner, kind, id) DO UPDATE SET data = EXCLUDED.data`,
        [owner, JSON.stringify(upsert)],
      );
    if (remove.length)
      await db.query(
        `DELETE FROM user_items u USING jsonb_to_recordset($2::jsonb) AS x(kind text, id text)
         WHERE u.owner = $1 AND u.kind = x.kind AND u.id = x.id`,
        [owner, JSON.stringify(remove)],
      );
    return c.json({ ok: true });
  });
  return routes;
}
