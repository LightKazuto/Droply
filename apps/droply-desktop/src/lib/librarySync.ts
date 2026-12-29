/**
 * Sinkron pustaka dan riwayat ke database per pengguna.
 * `synced` mencatat isi terakhir yang sama dengan server, sehingga bisa dibedakan:
 * item baru, item yang diubah di sini, dan item yang dihapus (di sini atau di tempat lain).
 */
import { recoverInterruptedTargets, type DesktopPostTargetRecord, type LocalDatabaseSnapshot } from './db';
import { authHeaders } from './session';

const COLLECTIONS = {
  contact: 'mentionContacts', pool: 'hashtagPools', copy: 'copyTemplates',
  template: 'templates', post: 'posts', target: 'postTargets'
} as const;
type Kind = keyof typeof COLLECTIONS;
type Item = { id: string; createdAt?: number };
export type ServerItem = { kind: Kind; id: string; data: Item };

/** Urutan kunci diabaikan, karena database tidak mempertahankannya. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

export function fingerprint(value: unknown): string {
  const text = canonical(value);
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 33) ^ text.charCodeAt(i)) >>> 0;
  return `${text.length}.${hash.toString(36)}`;
}

const itemsOf = (db: LocalDatabaseSnapshot, kind: Kind) => db[COLLECTIONS[kind]] as unknown as Item[];

export function mergeFromServer(local: LocalDatabaseSnapshot, remote: ServerItem[]): LocalDatabaseSnapshot {
  const base = local.synced ?? {};
  const synced: Record<string, string> = {};
  const next: LocalDatabaseSnapshot = { ...local, synced };
  for (const kind of Object.keys(COLLECTIONS) as Kind[]) {
    const onServer = new Map(remote.filter((r) => r.kind === kind).map((r) => [r.id, r.data]));
    for (const [id, data] of onServer) synced[`${kind}:${id}`] = fingerprint(data);
    const merged: Item[] = [];
    for (const item of itemsOf(local, kind)) {
      const key = `${kind}:${item.id}`;
      const other = onServer.get(item.id);
      onServer.delete(item.id);
      if (other) merged.push(base[key] !== undefined && fingerprint(item) !== base[key] ? item : other);
      else if (base[key] === undefined) merged.push(item); // baru di sini
    }
    // Yang hanya ada di server: tambahkan, kecuali memang sudah dihapus di sini.
    let added: Item[] = [...onServer.values()].filter((item) => base[`${kind}:${item.id}`] === undefined);
    if (kind === 'target') added = recoverInterruptedTargets(added as unknown as DesktopPostTargetRecord[]);
    const all = [...merged, ...added];
    if (added.length && (kind === 'post' || kind === 'target')) all.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    (next as unknown as Record<string, Item[]>)[COLLECTIONS[kind]] = all;
  }
  return next;
}

export function pendingChanges(db: LocalDatabaseSnapshot) {
  const base = db.synced ?? {};
  const upsert: ServerItem[] = [];
  const present = new Set<string>();
  for (const kind of Object.keys(COLLECTIONS) as Kind[]) {
    for (const item of itemsOf(db, kind)) {
      const key = `${kind}:${item.id}`;
      present.add(key);
      if (base[key] !== fingerprint(item)) upsert.push({ kind, id: item.id, data: item });
    }
  }
  const remove = Object.keys(base).filter((key) => !present.has(key)).map((key) => {
    const at = key.indexOf(':');
    return { kind: key.slice(0, at) as Kind, id: key.slice(at + 1) };
  });
  return { upsert, remove };
}

async function call(serverUrl: string, init?: RequestInit) {
  const res = await fetch(`${serverUrl.replace(/\/$/, '')}/data`, {
    ...init, cache: 'no-store', headers: { 'Content-Type': 'application/json', ...authHeaders(serverUrl) }
  });
  if (!res.ok) throw new Error('Sinkron data gagal.');
  return res.json();
}

export async function fetchItems(serverUrl: string): Promise<ServerItem[]> {
  return (await call(serverUrl)).items;
}

/** Kirim bertahap; `onSynced` dipanggil untuk tiap bagian yang sudah diterima server. */
export async function pushChanges(
  serverUrl: string,
  changes: ReturnType<typeof pendingChanges>,
  onSynced: (saved: Record<string, string>, removed: string[]) => void
): Promise<void> {
  const { upsert, remove } = changes;
  for (let i = 0; i < upsert.length || i < remove.length; i += 50) {
    const part = { upsert: upsert.slice(i, i + 50), remove: remove.slice(i, i + 50) };
    await call(serverUrl, { method: 'POST', body: JSON.stringify(part) });
    onSynced(
      Object.fromEntries(part.upsert.map((u) => [`${u.kind}:${u.id}`, fingerprint(u.data)])),
      part.remove.map((r) => `${r.kind}:${r.id}`)
    );
  }
}
