import { useEffect, useRef, useState } from 'react';
import { createServerClient } from '../lib/serverClient';
import { getSession } from '../lib/session';
import { disconnectSavedChannel, finishPilotLogin, getSavedChannel, startPilotLogin, type YouTubeChannel } from '../lib/youtubePilot';

interface Props {
  serverUrl: string;
  /** Dipanggil setelah channel dihubungkan atau diputus. */
  onChanged: () => void;
}

export function YouTubePilotPanel({ serverUrl, onChanged }: Props) {
  const [ready, setReady] = useState<boolean | null>(null);
  const [channel, setChannel] = useState<YouTubeChannel | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState('');
  const [version, setVersion] = useState(0);
  const didReadCallback = useRef(false);

  useEffect(() => {
    let current = true;
    createServerClient(serverUrl).health()
      .then((health) => { if (current) setReady(health.youtubePilot === true); })
      .catch(() => { if (current) setReady(false); });
    getSavedChannel(serverUrl)
      .then((saved) => { if (current) setChannel(saved); })
      .catch(() => { if (current) setChannel(null); });
    return () => { current = false; };
  }, [serverUrl, version]);

  // Menyelesaikan login setelah kembali dari Google.
  useEffect(() => {
    if (didReadCallback.current) return;
    didReadCallback.current = true;
    void finishPilotLogin(serverUrl)
      .then(async (session) => {
        if (!session) return;
        if (!(await getSavedChannel(serverUrl))) setMessage('Channel belum tersimpan. Pastikan antrean server aktif (DATABASE_URL), lalu hubungkan lagi.');
        setVersion((v) => v + 1);
        onChanged();
      })
      .catch((err: unknown) => setMessage(err instanceof Error ? err.message : 'Koneksi YouTube tidak berhasil.'));
  }, [serverUrl, onChanged]);

  async function handleConnect() {
    setBusy(true);
    setMessage('');
    try { await startPilotLogin(serverUrl); }
    catch (err) {
      setMessage(err instanceof Error ? err.message : 'Login Google tidak bisa dimulai.');
      setBusy(false);
    }
  }

  async function handleDisconnect() {
    setBusy(true);
    setMessage('');
    try {
      await disconnectSavedChannel(serverUrl);
      setChannel(null);
      onChanged();
    } catch {
      setMessage('Gagal memutuskan channel. Pastikan droply-server aktif.');
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  }

  const outline = 'rounded-lg border border-tint/15 px-3 py-1.5 text-xs font-semibold text-body hover:bg-tint/[0.08] cursor-pointer disabled:opacity-50';
  return (
    <section className="droply-card p-5 space-y-3" aria-labelledby="youtube-connection-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id="youtube-connection-title" className="text-base font-semibold text-strong">YouTube</h2>
          <p className="mt-1 text-sm text-muted">
            {channel
              ? <>Terhubung ke <strong className="text-strong">{channel.name}</strong> {channel.handle}. Pilih akun ini di Buat postingan untuk upload asli.</>
              : ready === false
                ? 'Jalankan droply-server dengan uji YouTube aktif dan kredensial Google.'
                : !getSession(serverUrl) ? 'Masuk ke akun Droply dulu untuk menghubungkan channel.' : 'Hubungkan channel untuk upload asli. Privasinya dipilih saat membuat postingan.'}
          </p>
        </div>
        {channel ? (
          confirming ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
              Jadwal asli yang belum jalan akan gagal.
              <button type="button" disabled={busy} onClick={() => void handleDisconnect()} className="rounded-lg bg-rose-600 hover:bg-rose-500 px-3 py-1.5 font-semibold text-white cursor-pointer disabled:opacity-50">Ya, putuskan</button>
              <button type="button" onClick={() => setConfirming(false)} className={outline}>Batal</button>
            </div>
          ) : <button type="button" onClick={() => setConfirming(true)} className={outline}>Putuskan</button>
        ) : (
          ready && getSession(serverUrl) && <button type="button" disabled={busy} className="droply-glow-btn rounded-lg px-4 py-2 text-sm font-semibold text-white cursor-pointer" onClick={() => void handleConnect()}>Hubungkan YouTube</button>
        )}
      </div>
      {message && <p role="alert" className="text-sm text-amber-800 dark:text-amber-200">{message}</p>}
    </section>
  );
}
