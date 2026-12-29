import { createServerClient } from './serverClient';
import { authHeaders } from './session';

const pendingKey = 'droply_youtube_oauth_pending';
export const YOUTUBE_CALLBACK = '/oauth/callback';

export interface YouTubeChannel {
  id: string;
  name: string;
  handle: string;
}

export interface YouTubePilotSession {
  sessionId: string;
  expiresAt: number;
  channel: YouTubeChannel;
}

export function getLocalPilotUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname) &&
      url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password) return url.origin;
  } catch { /* Invalid setting. */ }
  return null;
}

export async function startPilotLogin(serverUrl: string) {
  const result = await createServerClient(serverUrl).startOAuth('youtube', 'web_callback');
  const url = new URL(result.authorizationUrl);
  if (url.origin !== 'https://accounts.google.com') throw new Error('Alamat login Google tidak valid.');
  sessionStorage.setItem(pendingKey, JSON.stringify({ state: result.state, verifier: result.codeVerifier, expiresAt: result.expiresAt, serverUrl }));
  window.location.assign(url.href);
}

export async function finishPilotLogin(serverUrl: string): Promise<YouTubePilotSession | null> {
  if (window.location.pathname !== YOUTUBE_CALLBACK) return null;
  const params = new URLSearchParams(window.location.search);
  window.history.replaceState(null, '', '/');
  const pending = JSON.parse(sessionStorage.getItem(pendingKey) ?? 'null') as {
    state: string; verifier: string; expiresAt: number; serverUrl: string;
  } | null;
  sessionStorage.removeItem(pendingKey);
  const handoffCode = params.get('handoff_code');
  if (!pending || pending.serverUrl !== serverUrl || pending.expiresAt <= Date.now() || pending.state !== params.get('state') ||
    params.get('platform') !== 'youtube' || !handoffCode || params.has('error')) {
    throw new Error('Koneksi YouTube dibatalkan atau sesi login sudah habis. Hubungkan kembali akun.');
  }
  return request<YouTubePilotSession>(`${serverUrl}/auth/youtube/exchange`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders(serverUrl) },
    body: JSON.stringify({ handoffCode, state: pending.state, codeVerifier: pending.verifier })
  });
}

async function request<T>(url: string, init: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(30_000) });
  const data = await res.json() as T & { message?: string };
  if (!res.ok) throw new Error(data?.message ?? 'Permintaan tidak dapat diproses.');
  return data;
}

/** Channel yang disimpan server untuk upload dari Buat postingan. */
export async function getSavedChannel(serverUrl: string): Promise<YouTubeChannel | null> {
  return (await request<{ channel: YouTubeChannel | null }>(`${serverUrl}/pilot/youtube/account`, { headers: authHeaders(serverUrl) })).channel;
}

export async function disconnectSavedChannel(serverUrl: string) {
  await request(`${serverUrl}/pilot/youtube/account/disconnect`, { method: 'POST', headers: authHeaders(serverUrl) });
}

