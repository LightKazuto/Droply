import { useState, type FormEvent } from "react";
import {
  CalendarClock,
  Eye,
  EyeOff,
  Layers,
  Lock,
  Server,
  User,
  Youtube,
} from "lucide-react";
import { DroplyLogo } from "./PlatformIcon";
import { ThemeToggle } from "./ThemeToggle";
import { signIn, type SessionStatus } from "../lib/session";

const FEATURES = [
  {
    icon: Layers,
    title: "Sekali siapkan, banyak akun",
    text: "Satu video dan caption untuk beberapa tujuan sekaligus.",
  },
  {
    icon: CalendarClock,
    title: "Jadwal jalan di server",
    text: "Tetap terkirim walaupun aplikasinya ditutup.",
  },
  {
    icon: Youtube,
    title: "Upload asli ke YouTube",
    text: "Private, Unlisted, atau Public. Instagram dan TikTok masih simulasi.",
  },
];

interface Props {
  serverUrl: string;
  /** undefined = sedang dicek, null = server tidak terjangkau atau login belum aktif. */
  status: SessionStatus | null | undefined;
  onServerUrl: (url: string) => void;
  /** Cek ulang server, juga dipanggil setelah berhasil masuk. */
  onChanged: () => void;
}

/** Halaman pertama: aplikasi baru terbuka setelah login. Server tetap memeriksa tiap permintaan. */
export function LoginScreen({
  serverUrl,
  status,
  onServerUrl,
  onChanged,
}: Props) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [address, setAddress] = useState(serverUrl);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [registering, setRegistering] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const register = status
    ? !status.hasUsers || (registering && status.registrationOpen)
    : false;

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      await signIn(
        serverUrl,
        register ? "register" : "login",
        username,
        password,
      );
      onChanged();
    } catch (err) {
      setMessage((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const label = "block text-sm font-medium text-soft";
  const box =
    "mt-1.5 flex items-center gap-2.5 rounded-xl bg-field border border-tint/15 px-3.5 focus-within:border-tint/40";
  const input =
    "w-full bg-transparent py-3 text-sm text-body placeholder:text-faint outline-none!";
  const icon = "w-4 h-4 shrink-0 text-faint";
  const button =
    "w-full droply-glow-btn rounded-xl px-4 py-3 text-sm font-semibold cursor-pointer disabled:opacity-50";
  return (
    <main className="min-h-screen grid lg:grid-cols-[1.1fr_1fr] bg-field text-body">
      <aside className="hidden lg:flex flex-col justify-between gap-10 p-12 xl:p-16 bg-gradient-to-br from-[#2a3f9e] via-[#3859d8] to-[#6d4fd0] text-white">
        <div className="flex items-center gap-3">
          <DroplyLogo className="w-11 h-11 rounded-xl ring-1 ring-white/30" />
          <span className="font-display text-2xl font-extrabold tracking-tight">
            Droply
          </span>
        </div>
        <div className="max-w-md space-y-8">
          <h2 className="font-display text-4xl font-extrabold leading-tight tracking-tight">
            Posting video pendek tanpa bolak-balik aplikasi.
          </h2>
          <ul className="space-y-5">
            {FEATURES.map(({ icon: Icon, title, text }) => (
              <li key={title} className="flex gap-4">
                <span className="grid place-items-center w-10 h-10 shrink-0 rounded-xl bg-white/15">
                  <Icon className="w-5 h-5" />
                </span>
                <span>
                  <strong className="block text-sm font-semibold">
                    {title}
                  </strong>
                  <span className="block text-sm text-white/80">{text}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
        <p className="text-xs text-white/70">Droply v2 Pro</p>
      </aside>

      <section className="flex flex-col p-6 sm:p-10">
        <div className="self-end">
          <ThemeToggle compact />
        </div>
        <div className="flex-1 grid place-items-center py-8">
          <div className="w-full max-w-sm space-y-6">
            <header className="space-y-2">
              <DroplyLogo className="w-12 h-12 rounded-2xl lg:hidden" />
              <h1 className="font-display text-3xl font-extrabold tracking-tight text-strong">
                {register ? "Buat akun Droply" : "Masuk ke Droply"}
              </h1>
              <p className="text-sm text-muted">
                {status === null
                  ? "Server belum tersambung."
                  : status && !status.hasUsers
                    ? "Ini akun pertama. Jadwal, draf, dan channel yang sudah ada akan jadi milik akun ini."
                    : register
                      ? "Isi nama pengguna dan kata sandi untuk akun baru."
                      : "Lanjutkan mengatur postingan dan jadwalmu."}
              </p>
            </header>

            {status === undefined && (
              <p className="text-sm text-muted animate-pulse">
                Memeriksa server…
              </p>
            )}
            {status === null && (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  onServerUrl(address.trim());
                  onChanged();
                }}
                className="space-y-4"
              >
                <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-800 dark:text-amber-200">
                  droply-server tidak bisa dihubungi, atau database-nya belum
                  aktif. Jalankan server lalu coba lagi.
                </p>
                <label className={label}>
                  Alamat server
                  <span className={box}>
                    <Server className={icon} />
                    <input
                      required
                      type="url"
                      placeholder="http://localhost:8787"
                      value={address}
                      onChange={(e) => setAddress(e.target.value)}
                      className={input}
                    />
                  </span>
                </label>
                <button type="submit" className={button}>
                  Coba lagi
                </button>
              </form>
            )}
            {status && (
              <form
                onSubmit={(event) => void handleSubmit(event)}
                className="space-y-4"
              >
                <label className={label}>
                  Nama pengguna
                  <span className={box}>
                    <User className={icon} />
                    <input
                      required
                      minLength={3}
                      maxLength={60}
                      autoComplete="username"
                      placeholder="Masukkan nama pengguna"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      className={input}
                    />
                  </span>
                </label>
                <label className={label}>
                  Kata sandi
                  <span className={box}>
                    <Lock className={icon} />
                    <input
                      required
                      type={showPassword ? "text" : "password"}
                      minLength={8}
                      autoComplete={
                        register ? "new-password" : "current-password"
                      }
                      placeholder={
                        register ? "Buat kata sandi" : "Masukkan kata sandi"
                      }
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className={input}
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      aria-label={
                        showPassword
                          ? "Sembunyikan kata sandi"
                          : "Tampilkan kata sandi"
                      }
                      className="shrink-0 rounded p-1 text-faint hover:text-body cursor-pointer"
                    >
                      {showPassword ? (
                        <EyeOff className="w-4 h-4" />
                      ) : (
                        <Eye className="w-4 h-4" />
                      )}
                    </button>
                  </span>
                  {register && (
                    <span className="mt-1.5 block text-xs font-normal text-faint">
                      Minimal 8 karakter. Catat baik-baik, belum ada fitur lupa
                      kata sandi.
                    </span>
                  )}
                </label>
                {message && (
                  <p
                    role="alert"
                    className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-800 dark:text-amber-200"
                  >
                    {message}
                  </p>
                )}
                <button type="submit" disabled={busy} className={button}>
                  {busy ? "Memproses…" : register ? "Buat akun" : "Masuk"}
                </button>
                {status.hasUsers && status.registrationOpen && (
                  <button
                    type="button"
                    onClick={() => setRegistering((v) => !v)}
                    className="w-full text-sm text-soft hover:text-strong underline cursor-pointer"
                  >
                    {registering
                      ? "Sudah punya akun? Masuk"
                      : "Daftar akun baru"}
                  </button>
                )}
              </form>
            )}
          </div>
        </div>
      </section>
    </main>
  );
}
