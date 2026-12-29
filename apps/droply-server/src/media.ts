/**
 * Penyimpanan video antrean: Cloudinary jika CLOUDINARY_URL diisi, selain itu disk server.
 * Referensi Cloudinary diawali "cloudinary:", jadi file lama di disk tetap bisa dihapus.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { v2 as cloudinary } from "cloudinary";

/** Batas video di paket gratis Cloudinary. */
export const CLOUDINARY_MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const PREFIX = "cloudinary:";

export interface MediaStore {
  name: "cloudinary" | "disk";
  maxVideoBytes: number;
  /** Menyimpan video dan mengembalikan referensinya. */
  save(video: Blob): Promise<string>;
  read(ref: string): Promise<Blob>;
  remove(ref: string): Promise<void>;
  /** Melempar error jika penyimpanan tidak bisa dipakai. */
  check(): Promise<void>;
}

function parseCloudinaryUrl(value: string) {
  const invalid = () => new Error("CLOUDINARY_URL harus berbentuk cloudinary://API_KEY:API_SECRET@CLOUD_NAME");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    // Pesan bawaan URL ikut memuat nilainya (berisi secret), jadi diganti.
    throw invalid();
  }
  if (url.protocol !== "cloudinary:" || !url.username || !url.password || !url.hostname) throw invalid();
  return {
    cloud_name: url.hostname,
    api_key: decodeURIComponent(url.username),
    api_secret: decodeURIComponent(url.password),
  };
}

// Error dari SDK berupa objek biasa, bukan instance Error.
const toError = (err: unknown): Error =>
  err instanceof Error ? err : new Error((err as { message?: string })?.message ?? "Cloudinary gagal.");

export function createMediaStore(dataDir: string, cloudinaryUrl = ""): MediaStore {
  const dir = path.join(dataDir, "queue-media");
  const account = cloudinaryUrl ? parseCloudinaryUrl(cloudinaryUrl) : null;
  // "authenticated": video tidak bisa dibuka tanpa URL bertanda tangan.
  const asset = { resource_type: "video", type: "authenticated" } as const;

  return {
    name: account ? "cloudinary" : "disk",
    maxVideoBytes: account ? CLOUDINARY_MAX_VIDEO_BYTES : Number.POSITIVE_INFINITY,

    async save(video) {
      const data = Buffer.from(await video.arrayBuffer());
      if (!account) {
        const name = randomUUID();
        fs.mkdirSync(dir, { recursive: true });
        await fs.promises.writeFile(path.join(dir, name), data);
        return name;
      }
      const publicId = `droply/queue/${randomUUID()}`;
      await new Promise<void>((resolve, reject) => {
        cloudinary.uploader
          .upload_stream({ ...account, ...asset, public_id: publicId }, (err) =>
            err ? reject(toError(err)) : resolve(),
          )
          .end(data);
      });
      return PREFIX + publicId;
    },

    async read(ref) {
      if (!ref.startsWith(PREFIX)) return new Blob([await fs.promises.readFile(path.join(dir, ref))]);
      if (!account) throw new Error("Video ada di Cloudinary tetapi CLOUDINARY_URL kosong.");
      const publicId = ref.slice(PREFIX.length);
      const info = await cloudinary.api.resource(publicId, { ...account, ...asset }).catch((err: { error?: unknown }) => {
        throw toError(err?.error ?? err);
      });
      const url = cloudinary.utils.private_download_url(publicId, info.format, { ...account, ...asset });
      const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
      if (!res.ok) throw new Error(`Gagal mengunduh video dari Cloudinary (HTTP ${res.status}).`);
      return res.blob();
    },

    async remove(ref) {
      if (!ref.startsWith(PREFIX)) {
        fs.rmSync(path.join(dir, ref), { force: true });
        return;
      }
      if (!account) throw new Error("Video ada di Cloudinary tetapi CLOUDINARY_URL kosong.");
      const result = await cloudinary.uploader
        .destroy(ref.slice(PREFIX.length), { ...account, ...asset, invalidate: true })
        .catch((err: unknown) => {
          throw toError(err);
        });
      if (result.result !== "ok" && result.result !== "not found")
        throw new Error(`Cloudinary menolak menghapus video: ${result.result}`);
    },

    async check() {
      if (!account) return;
      await cloudinary.api.ping(account).catch((err: { error?: unknown }) => {
        throw toError(err?.error ?? err);
      });
    },
  };
}
