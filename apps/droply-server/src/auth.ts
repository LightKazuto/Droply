/**
 * Login pengguna: kata sandi di-hash scrypt, token sesi disimpan sebagai hash.
 * Akun pertama boleh dibuat siapa pun yang bisa membuka server; setelah itu pendaftaran tertutup
 * kecuali DROPLY_ALLOW_REGISTRATION=true.
 */
import crypto from "node:crypto";
import { promisify } from "node:util";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { randomToken, sha256Base64Url } from "./crypto.js";
import type { Database } from "./queue.js";

const scrypt = promisify(crypto.scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;
const SESSION_MS = 30 * 86_400_000;
const MAX_FAILURES = 8;
const LOCK_MS = 5 * 60_000;

const CREDENTIALS = z.object({
  username: z.string().trim().toLowerCase().regex(/^[a-z0-9._@-]{3,60}$/),
  password: z.string().min(8).max(200),
});

export interface User {
  id: string;
  username: string;
}

export class AuthError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 409 | 429, message: string) {
    super(message);
  }
}

async function hashPassword(password: string, salt = crypto.randomBytes(16)): Promise<string> {
  return `${salt.toString("base64url")}.${(await scrypt(password, salt, 32)).toString("base64url")}`;
}

async function matches(password: string, stored: string): Promise<boolean> {
  const salt = Buffer.from(stored.split(".")[0]!, "base64url");
  const actual = Buffer.from(await hashPassword(password, salt));
  const expected = Buffer.from(stored);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

export class Auth {
  private readonly failures = new Map<string, { count: number; until: number }>();

  private constructor(
    private readonly db: Database,
    readonly allowRegistration: boolean,
    /** Dipanggil sekali untuk akun pertama, agar data lama menjadi miliknya. */
    private readonly onFirstUser: (userId: string) => Promise<void>,
  ) {}

  static async open(db: Database, allowRegistration: boolean, onFirstUser: (userId: string) => Promise<void> = async () => {}) {
    await db.query(
      "CREATE TABLE IF NOT EXISTS app_users (id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password TEXT NOT NULL)",
    );
    await db.query(
      "CREATE TABLE IF NOT EXISTS app_sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at BIGINT NOT NULL)",
    );
    return new Auth(db, allowRegistration, onFirstUser);
  }

  async hasUsers(): Promise<boolean> {
    return (await this.db.query("SELECT 1 FROM app_users LIMIT 1")).rows.length > 0;
  }

  async register(input: unknown) {
    const parsed = CREDENTIALS.safeParse(input);
    if (!parsed.success)
      throw new AuthError(400, "Nama pengguna 3-60 karakter (huruf, angka, . _ @ -) dan kata sandi minimal 8 karakter.");
    const first = !(await this.hasUsers());
    if (!first && !this.allowRegistration) throw new AuthError(403, "Pendaftaran ditutup. Minta akun ke pemilik server.");
    const id = `usr_${randomToken(12)}`;
    const { rows } = await this.db.query(
      "INSERT INTO app_users (id, username, password) VALUES ($1, $2, $3) ON CONFLICT (username) DO NOTHING RETURNING id",
      [id, parsed.data.username, await hashPassword(parsed.data.password)],
    );
    if (!rows.length) throw new AuthError(409, "Nama pengguna sudah dipakai.");
    if (first) await this.onFirstUser(id);
    return this.createSession({ id, username: parsed.data.username });
  }

  async login(input: unknown, now = Date.now()) {
    const parsed = CREDENTIALS.safeParse(input);
    const wrong = new AuthError(401, "Nama pengguna atau kata sandi salah.");
    if (!parsed.success) throw wrong;
    const { username, password } = parsed.data;
    // Dibatasi per nama pengguna, jadi tidak bisa diakali dengan memalsukan alamat IP.
    const failed = this.failures.get(username);
    if (failed && failed.count >= MAX_FAILURES && failed.until > now)
      throw new AuthError(429, "Terlalu banyak percobaan. Coba lagi 5 menit lagi.");
    const { rows } = await this.db.query<{ id: string; password: string }>(
      "SELECT id, password FROM app_users WHERE username = $1",
      [username],
    );
    if (!rows[0] || !(await matches(password, rows[0].password))) {
      if (this.failures.size > 1000) this.failures.clear();
      this.failures.set(username, { count: (failed && failed.until > now ? failed.count : 0) + 1, until: now + LOCK_MS });
      throw wrong;
    }
    this.failures.delete(username);
    return this.createSession({ id: rows[0].id, username });
  }

  private async createSession(user: User) {
    const token = randomToken(32);
    await this.db.query("DELETE FROM app_sessions WHERE expires_at < $1", [Date.now()]);
    await this.db.query("INSERT INTO app_sessions (token, user_id, expires_at) VALUES ($1, $2, $3)", [
      sha256Base64Url(token),
      user.id,
      Date.now() + SESSION_MS,
    ]);
    return { token, user };
  }

  /** `header` = nilai header Authorization. */
  async user(header: string | undefined): Promise<User | null> {
    const token = header?.startsWith("Bearer ") ? header.slice(7) : "";
    if (!token) return null;
    const { rows } = await this.db.query<User>(
      `SELECT u.id, u.username FROM app_sessions s JOIN app_users u ON u.id = s.user_id
       WHERE s.token = $1 AND s.expires_at > $2`,
      [sha256Base64Url(token), Date.now()],
    );
    return rows[0] ?? null;
  }

  async logout(header: string | undefined): Promise<void> {
    if (header?.startsWith("Bearer "))
      await this.db.query("DELETE FROM app_sessions WHERE token = $1", [sha256Base64Url(header.slice(7))]);
  }
}

export function createSessionRoutes(auth: Auth) {
  const routes = new Hono();
  routes.use("*", bodyLimit({ maxSize: 4 * 1024 }));
  routes.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  routes.onError((err, c) => {
    if (err instanceof AuthError) return c.json({ code: "AUTH", message: err.message, retryable: false }, err.status);
    console.error("[droply-server] login:", err.message);
    return c.json({ code: "INTERNAL_ERROR", message: "Server gagal memproses login.", retryable: true }, 500);
  });
  routes.get("/status", async (c) => {
    const hasUsers = await auth.hasUsers();
    return c.json({
      hasUsers,
      registrationOpen: !hasUsers || auth.allowRegistration,
      user: await auth.user(c.req.header("Authorization")),
    });
  });
  routes.post("/register", async (c) => c.json(await auth.register(await c.req.json().catch(() => null)), 201));
  routes.post("/login", async (c) => c.json(await auth.login(await c.req.json().catch(() => null))));
  routes.post("/logout", async (c) => {
    await auth.logout(c.req.header("Authorization"));
    return c.json({ ok: true });
  });
  return routes;
}
