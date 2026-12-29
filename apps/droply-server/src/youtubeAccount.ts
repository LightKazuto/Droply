/**
 * Satu channel YouTube per pengguna tersimpan di database, supaya server bisa upload saat aplikasi ditutup.
 * Refresh token disimpan terenkripsi.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { OAuthTokenBundle } from "@droply/contracts";
import type { ServerConfig } from "./config.js";
import { decryptJson, encryptJson } from "./crypto.js";
import { refreshProviderToken } from "./providers.js";
import type { Database } from "./queue.js";
import { PilotError, uploadPrivateVideo } from "./youtubePilot.js";

const AAD = "droply:youtube-account";

export interface Channel {
  id: string;
  name: string;
  handle: string;
}

/** Tanpa TOKEN_ENCRYPTION_KEY, dibuat kunci acak di folder data (tidak ikut git), bukan kunci dev bawaan. */
export function tokenKey(config: ServerConfig): Buffer {
  if (process.env.TOKEN_ENCRYPTION_KEY?.trim()) return config.tokenEncryptionKey;
  const file = path.join(path.dirname(config.dataFilePath), "token.key");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
  return Buffer.from(fs.readFileSync(file, "utf8").trim(), "hex");
}

export class YouTubeAccount {
  private constructor(
    private readonly db: Database,
    private readonly config: ServerConfig,
    private readonly key: Buffer,
  ) {}

  static async open(db: Database, config: ServerConfig, key = tokenKey(config)): Promise<YouTubeAccount> {
    await db.query(
      "CREATE TABLE IF NOT EXISTS youtube_account (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, name TEXT NOT NULL, handle TEXT NOT NULL, token TEXT NOT NULL)",
    );
    return new YouTubeAccount(db, config, key);
  }

  /** Channel dari sebelum ada login menjadi milik akun pertama. */
  async claim(owner: string): Promise<void> {
    await this.db.query("UPDATE youtube_account SET id = $1 WHERE id = 'default'", [owner]);
  }

  async save(bundle: OAuthTokenBundle, owner = "default"): Promise<void> {
    if (!bundle.refreshToken)
      throw new PilotError("PILOT_NO_REFRESH", "Google tidak memberi izin jangka panjang. Hubungkan ulang akun.");
    await this.db.query(
      `INSERT INTO youtube_account (id, channel_id, name, handle, token) VALUES ($5, $1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET channel_id = $1, name = $2, handle = $3, token = $4`,
      [bundle.providerUserId, bundle.displayName, bundle.handle, encryptJson(bundle.refreshToken, this.key, AAD), owner],
    );
  }

  async channel(owner = "default"): Promise<Channel | null> {
    const { rows } = await this.db.query<Channel>(
      "SELECT channel_id AS id, name, handle FROM youtube_account WHERE id = $1",
      [owner],
    );
    return rows[0] ?? null;
  }

  async disconnect(owner = "default"): Promise<void> {
    await this.db.query("DELETE FROM youtube_account WHERE id = $1", [owner]);
  }

  /** Upload ke channel tersimpan. Privasi default Private. */
  async upload(input: { file: Blob; title: string; description: string; madeForKids: boolean; channelId: string; privacy?: "private" | "unlisted" | "public"; owner?: string }) {
    const { rows } = await this.db.query<{ token: string; channelId: string }>(
      `SELECT token, channel_id AS "channelId" FROM youtube_account WHERE id = $1`,
      [input.owner || "default"],
    );
    // Jadwal dibuat untuk channel tertentu; jangan diam-diam pindah ke channel lain.
    if (!rows[0] || rows[0].channelId !== input.channelId)
      throw new PilotError("PILOT_SESSION_EXPIRED", "Channel YouTube untuk jadwal ini tidak terhubung. Hubungkan di tab Akun.");
    let accessToken: string;
    try {
      const token = decryptJson<string>(rows[0].token, this.key, AAD);
      accessToken = (await refreshProviderToken("youtube", this.config, token)).accessToken;
    } catch {
      throw new PilotError("PILOT_SESSION_EXPIRED", "Izin YouTube sudah tidak berlaku. Hubungkan ulang di tab Akun.");
    }
    return uploadPrivateVideo({ ...input, accessToken, maxBytes: 100 * 1024 * 1024, signal: AbortSignal.timeout(600_000) });
  }
}
