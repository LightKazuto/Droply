import type { PostRecord, TargetStatus } from '@droply/contracts';
import type { DesktopPostTargetRecord } from './db';
import { authHeaders } from './session';

export interface ServerTarget {
  id: string;
  status: TargetStatus;
  scheduledAt: number;
  progress: number;
  error?: string | null;
  videoId?: string | null;
  privacy?: string | null;
}

async function call<T>(serverUrl: string, path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${serverUrl.replace(/\/$/, '')}/queue${path}`, {
      ...init, headers: { ...authHeaders(serverUrl), ...init?.headers as Record<string, string> }
    });
  } catch {
    throw new Error('Server Droply tidak bisa dihubungi. Jalankan droply-server dulu.');
  }
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.message ?? 'Antrean server belum aktif. Restart droply-server versi terbaru.');
  return data as T;
}

export async function submitSchedule(
  serverUrl: string, posts: PostRecord[], targets: DesktopPostTargetRecord[],
  videos: Array<{ postId: string; file: File | undefined }>,
  draft = false
): Promise<void> {
  const form = new FormData();
  const mimeOf = (postId: string) => {
    const file = videos.find((v) => v.postId === postId)?.file;
    return file?.type || (file?.name.toLowerCase().endsWith('.mov') ? 'video/quicktime' : 'video/mp4');
  };
  form.set('job', JSON.stringify({
    draft,
    posts: posts.map((p) => ({ id: p.id, videoFileName: p.videoFileName })),
    targets: targets.map((t) => ({
      id: t.id, postId: t.postId, platform: t.platform, accountHandle: t.accountHandle ?? '',
      scheduledAt: Math.round(t.scheduledAt ?? Date.now()), totalBytes: t.totalBytes ?? 0,
      title: t.resolvedTitle ?? '', caption: t.resolvedCaption ?? '', firstComment: t.firstCommentText ?? '',
      live: t.live ? { ...t.live, mimeType: mimeOf(t.postId) } : undefined
    }))
  }));
  for (const video of videos) if (video.file) form.set(`video:${video.postId}`, video.file);
  await call(serverUrl, '/jobs', { method: 'POST', body: form });
}

export async function listServerTargets(serverUrl: string): Promise<ServerTarget[]> {
  return (await call<{ targets: ServerTarget[] }>(serverUrl, '/targets')).targets;
}

export async function runServerTarget(serverUrl: string, id: string): Promise<void> {
  await call(serverUrl, `/targets/${encodeURIComponent(id)}/run`, { method: 'POST' });
}

export async function scheduleServerTarget(serverUrl: string, id: string, scheduledAt: number): Promise<void> {
  await call(serverUrl, `/targets/${encodeURIComponent(id)}/schedule`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scheduledAt })
  });
}

export async function deleteServerTarget(serverUrl: string, id: string): Promise<void> {
  await call(serverUrl, `/targets/${encodeURIComponent(id)}/delete`, { method: 'POST' });
}

/** Batal jadwal: di server kembali menjadi draf. */
export async function cancelServerTarget(serverUrl: string, id: string): Promise<void> {
  await call(serverUrl, `/targets/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
}
