import { useEffect, useState } from 'react';
import App from './App';
import { LoginScreen } from './components/LoginScreen';
import { loadSettings, saveSettings, setStorageScope } from './lib/db';
import { getSessionStatus, signOut, type SessionStatus } from './lib/session';

/**
 * Menahan aplikasi sampai login. App dipasang ulang untuk tiap pengguna,
 * sehingga data dan isian di memori pengguna sebelumnya ikut terbuang.
 */
export function Root() {
  const [serverUrl, setServerUrl] = useState(() => loadSettings().serverUrl);
  const [session, setSession] = useState<SessionStatus | null | undefined>(undefined);
  const [version, setVersion] = useState(0);
  const recheck = () => setVersion((v) => v + 1);

  useEffect(() => {
    let current = true;
    setSession(undefined);
    void getSessionStatus(serverUrl).then((next) => {
      if (!current) return;
      // Harus sebelum App dipasang, karena App membaca penyimpanan saat pertama dibuat.
      setStorageScope(next?.user?.id ?? '');
      setSession(next);
    });
    return () => { current = false; };
  }, [serverUrl, version]);

  if (!session?.user) {
    return (
      <LoginScreen
        serverUrl={serverUrl}
        status={session}
        onServerUrl={(next) => {
          saveSettings({ ...loadSettings(), serverUrl: next });
          setServerUrl(next);
        }}
        onChanged={recheck}
      />
    );
  }

  return (
    <App
      key={session.user.id}
      username={session.user.username}
      onSignOut={() => void signOut(serverUrl).then(recheck)}
    />
  );
}
