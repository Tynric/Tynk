import type { MouseEvent } from 'react';

type WindowControlBridge = {
  webkit?: {
    messageHandlers?: {
      windowControl?: {
        postMessage: (msg: { action: 'drag' | 'zoom' }) => void;
      };
    };
  };
};

function isInteractiveTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el?.closest) return false;
  return Boolean(
    el.closest('button, a, input, select, textarea, [role="button"], [contenteditable="true"], [data-no-drag]'),
  );
}

export function handleWindowDragMouseDown(e: MouseEvent) {
  if (e.button !== 0 || isInteractiveTarget(e.target)) return;
  (window as unknown as WindowControlBridge).webkit?.messageHandlers?.windowControl?.postMessage({
    action: 'drag',
  });
}

export function handleWindowDragDoubleClick(e: MouseEvent) {
  if (isInteractiveTarget(e.target)) return;
  (window as unknown as WindowControlBridge).webkit?.messageHandlers?.windowControl?.postMessage({
    action: 'zoom',
  });
}
