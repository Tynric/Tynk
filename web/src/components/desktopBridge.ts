import { useSyncExternalStore } from 'react';

interface DesktopWindow extends Window {
  __TYNK_VERSION__?: string;
  __TYNK_PLATFORM__?: string;
  webkit?: { messageHandlers?: { tynk?: { postMessage(message: object): void } } };
}

export const desktopVersion = (window as DesktopWindow).__TYNK_VERSION__;
export const desktopPlatform = (window as DesktopWindow).__TYNK_PLATFORM__;
export const isMac = desktopPlatform
  ? desktopPlatform === 'darwin'
  : typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
export const desktopPlatformLabel =
  desktopPlatform === 'win32' ? 'Windows' : desktopPlatform === 'linux' ? 'Linux' : 'macOS';
export const modKey = isMac ? '⌘' : 'Ctrl';
export const modCombo = (key: string) => (isMac ? `⌘${key}` : `Ctrl+${key}`);
export const nativeBridge = (window as DesktopWindow).webkit?.messageHandlers?.tynk;
export const usesNativeChime = Boolean(nativeBridge && isMac);
export function sendNative(action: string, data: object = {}) {
  nativeBridge?.postMessage({ action, ...data });
}

const changed = 'tynk-preferences';
function subscribe(listener: () => void) {
  window.addEventListener(changed, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(changed, listener);
    window.removeEventListener('storage', listener);
  };
}

const volatile = new Map<string, string>();
function read(key: string) {
  try {
    return volatile.get(key) ?? localStorage.getItem(key);
  } catch {
    return volatile.get(key);
  }
}
function write(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
    volatile.delete(key);
  } catch {
    volatile.set(key, value);
  }
  window.dispatchEvent(new Event(changed));
}

export function useLayoutMode() {
  const key = 'tynk:layout';
  const mode = useSyncExternalStore(subscribe, () =>
    read(key) === 'knowledge' ? 'knowledge' : 'engineering',
  );
  return [mode, (next: 'knowledge' | 'engineering') => write(key, next)] as const;
}

export type NoticeMode = 'off' | 'attention' | 'all';
const noticeKey = 'tynk:desktop-notices';
function getMode() {
  const value = read(noticeKey);
  return value === 'attention' || value === 'all' ? value : 'off';
}
export function useNotices() {
  return [
    useSyncExternalStore(subscribe, getMode),
    (mode: NoticeMode) => write(noticeKey, mode),
  ] as const;
}

let audio: AudioContext | undefined;
export async function chime(primeOnly = false) {
  try {
    if (!audio || audio.state === 'closed') audio = new AudioContext();
    if (audio.state === 'suspended') {
      if (!navigator.userActivation?.isActive && !primeOnly) return false;
      await audio.resume();
    }
    if (primeOnly) return true;
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    const start = audio.currentTime;
    osc.frequency.value = 740;
    gain.gain.setValueAtTime(0, start);
    gain.gain.linearRampToValueAtTime(0.065, start + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.28);
    osc.connect(gain).connect(audio.destination);
    osc.start(start);
    osc.stop(start + 0.3);
    return true;
  } catch {
    return false;
  }
}
