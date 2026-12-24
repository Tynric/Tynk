import { useLayoutEffect, useSyncExternalStore } from 'react';
import { Monitor, Sun, Moon } from 'lucide-react';
import { useI18n } from '../i18n';
import { sendNative } from './desktopBridge';
import './appearance.css';

const key = 'tynk:appearance';
type Theme = 'system' | 'light' | 'dark';
let fallback: Theme | undefined;
function read(): Theme {
  try {
    const value = fallback ?? localStorage.getItem(key);
    if (value === 'light' || value === 'dark') return value;
  } catch {}
  return 'system';
}
function subscribe(fn: () => void) {
  window.addEventListener('storage', fn);
  window.addEventListener(key, fn);
  return () => {
    window.removeEventListener('storage', fn);
    window.removeEventListener(key, fn);
  };
}
export function useAppearance() {
  const choice = useSyncExternalStore(subscribe, read);
  useLayoutEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      const resolved = choice === 'system' ? (media.matches ? 'dark' : 'light') : choice;
      document.documentElement.dataset.theme = resolved;
      const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
      if (meta) meta.content = resolved === 'dark' ? '#0f1115' : '#f4f5f7';
      sendNative('theme', { choice, resolved });
    };
    apply();
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [choice]);
}
export function ThemeSettings() {
  const { tr } = useI18n();
  const choice = useSyncExternalStore(subscribe, read);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 py-3 text-xs">
      <b>{tr('Appearance', '外观')}</b>
      <div className="flex gap-1 rounded-xl bg-neutral-100 p-1">
        {(
          [
            ['system', tr('System', '跟随系统'), Monitor],
            ['light', tr('Light', '浅色'), Sun],
            ['dark', tr('Dark', '深色'), Moon],
          ] as const
        ).map(([value, name, Icon]) => (
          <button
            type="button"
            key={value}
            aria-pressed={choice === value}
            className={
              'flex items-center gap-1 rounded-lg px-2 py-1.5 ' +
              (choice === value ? 'bg-white shadow-sm' : 'text-neutral-500')
            }
            onClick={() => {
              try {
                localStorage.setItem(key, value);
                fallback = undefined;
              } catch {
                fallback = value;
              }
              window.dispatchEvent(new Event(key));
            }}
          >
            <Icon size={14} />
            {name}
          </button>
        ))}
      </div>
    </div>
  );
}
