/** Sesi login ke droply-server. Token hanya dikirim ke server tempat ia dibuat. */
const KEY = 'droply_session_v1';

export interface Session {
  server: string;
  token: string;
  userId: string;
  username: string;
}

const origin = (serverUrl: string) => serverUrl.replace(/\/$/, '');

export function getSession(serverUrl: string): Session | null {
  try {
    const session = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Session | null;
    return session?.server === origin(serverUrl) ? session : null;
  } catch {
    return null;
  }
}

export function authHeaders(serverUrl: string): Record<string, string> {
  const session = getSession(serverUrl);
  return session ? { Authorization: `Bearer ${session.token}` } : {};
}

export interface SessionStatus {
  hasUsers: boolean;
  registrationOpen: boolean;
  user: { id: string; username: string } | null;
}

async function call<T>(serverUrl: string, path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${origin(serverUrl)}/session${path}`, { ...init, cache: 'no-store' });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.message ?? 'Server tidak mendukung login.');
  return data as T;
}

/** null jika server tidak terjangkau atau tanpa login. */
export async function getSessionStatus(serverUrl: string): Promise<SessionStatus | null> {
  try {
    const status = await call<SessionStatus>(serverUrl, '/status', { headers: authHeaders(serverUrl) });
    if (!status.user) localStorage.removeItem(KEY);
    return status;
  } catch {
    return null;
  }
}

export async function signIn(serverUrl: string, mode: 'login' | 'register', username: string, password: string) {
  const data = await call<{ token: string; user: { id: string; username: string } }>(serverUrl, `/${mode}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password })
  });
  localStorage.setItem(KEY, JSON.stringify({
    server: origin(serverUrl), token: data.token, userId: data.user.id, username: data.user.username
  } satisfies Session));
}

export async function signOut(serverUrl: string) {
  await call(serverUrl, '/logout', { method: 'POST', headers: authHeaders(serverUrl) }).catch(() => {});
  localStorage.removeItem(KEY);
}
