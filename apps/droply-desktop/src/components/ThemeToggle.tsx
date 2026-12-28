import { useEffect, useState } from 'react';
import { Moon, Sun } from 'lucide-react';

const EVENT = 'droply-theme';
const isDark = () => document.documentElement.classList.contains('dark');

export function ThemeToggle({ compact = false }: { compact?: boolean }) {
  const [dark, setDark] = useState(isDark);

  // Header mobile dan sidebar sama-sama memasang tombol ini, jadi keduanya disinkronkan.
  useEffect(() => {
    const sync = () => setDark(isDark());
    window.addEventListener(EVENT, sync);
    return () => window.removeEventListener(EVENT, sync);
  }, []);

  const toggle = () => {
    const next = !isDark();
    document.documentElement.classList.toggle('dark', next);
    try { localStorage.setItem('droply_theme', next ? 'dark' : 'light'); } catch { /* Tema tetap berlaku sampai halaman ditutup. */ }
    window.dispatchEvent(new Event(EVENT));
  };

  const Icon = dark ? Sun : Moon;
  const label = dark ? 'Mode terang' : 'Mode gelap';

  return (
    <button
      type="button"
      onClick={toggle}
      aria-label={label}
      title={label}
      className={`inline-flex items-center justify-center gap-2 rounded-lg border border-tint/10 bg-tint/[0.04] text-body hover:bg-tint/[0.1] text-xs font-semibold cursor-pointer ${compact ? 'p-2 shrink-0' : 'w-full px-3 py-2'}`}
    >
      <Icon className="w-4 h-4" />
      {!compact && label}
    </button>
  );
}
