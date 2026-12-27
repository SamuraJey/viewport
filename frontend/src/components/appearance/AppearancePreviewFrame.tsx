import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Skeleton } from '../ui/Skeleton';
import { locale, t } from '../../i18n';

export const DEVICES = {
  Desktop: { width: 1440, height: 900 },
  Tablet: { width: 768, height: 1024 },
  Mobile: { width: 390, height: 844 },
} as const;
export type Device = keyof typeof DEVICES;

interface FrameProps {
  device: Device;
  fit: boolean;
  onDocument: (doc: Document | null) => void;
  onEscape: () => void;
  children: ReactNode;
}

function syncRoot(source: HTMLElement, target: HTMLElement) {
  const sync = () => {
    target.lang = source.lang;
    target.classList.toggle('dark', source.classList.contains('dark'));
    target.classList.toggle('light', source.classList.contains('light'));
    for (const attr of target.getAttributeNames()) {
      if (attr.startsWith('data-readability-') && !source.hasAttribute(attr))
        target.removeAttribute(attr);
    }
    for (const attr of source.getAttributeNames()) {
      if (attr.startsWith('data-readability-'))
        target.setAttribute(attr, source.getAttribute(attr)!);
    }
  };
  sync();
  const observer = new MutationObserver(sync);
  observer.observe(source, { attributes: true });
  return () => observer.disconnect();
}

export function AppearancePreviewFrame({
  device,
  fit,
  onDocument,
  onEscape,
  children,
}: FrameProps) {
  const canvas = useRef<HTMLDivElement>(null);
  const iframe = useRef<HTMLIFrameElement>(null);
  const releaseFrame = useRef<(() => void) | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [doc, setDoc] = useState<Document | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { width, height } = DEVICES[device];
  const scale = fit ? Math.min(1, size.width / width, size.height / height) : 1;
  const title = t('Gallery preview');

  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => setSize(entry.contentRect));
    observer.observe(canvas.current!);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => () => releaseFrame.current?.(), []);

  useLayoutEffect(() => {
    const target = iframe.current?.contentDocument;
    if (target) target.title = title;
  }, [title]);

  function initializeFrame(frame: HTMLIFrameElement) {
    releaseFrame.current?.();
    const target = frame.contentDocument;
    if (!target) {
      setFailed(true);
      return;
    }
    const source = frame.ownerDocument;
    target.documentElement.lang = locale;
    target.title = title;
    const stopSync = syncRoot(source.documentElement, target.documentElement);
    const listeners = new AbortController();
    let pending = 0;
    const ready = () => {
      setDoc(target);
      onDocument(target);
    };
    const styles = Array.from(
      source.head.querySelectorAll('style,link[rel="stylesheet"]'),
      (node) => {
        const copy = target.importNode(node, true);
        if (copy.tagName === 'LINK') {
          pending++;
          const options = { signal: listeners.signal, once: true };
          copy.addEventListener(
            'load',
            () => {
              if (--pending === 0) ready();
            },
            options,
          );
          copy.addEventListener('error', () => setFailed(true), options);
        }
        return copy;
      },
    );
    target.head.append(...styles);
    target.documentElement.style.overscrollBehavior = 'contain';
    if (!pending) ready();
    releaseFrame.current = () => {
      listeners.abort();
      stopSync();
      styles.forEach((style) => style.remove());
      onDocument(null);
      releaseFrame.current = null;
    };
  }

  useLayoutEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) onEscape();
    };
    doc?.addEventListener('keydown', escape);
    return () => doc?.removeEventListener('keydown', escape);
  }, [doc, onEscape]);

  return (
    <div ref={canvas} className="relative min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain">
      <div className="absolute inset-0 flex">
        <div
          className="relative m-auto shrink-0 overflow-hidden bg-surface shadow-md"
          style={{ width: width * scale, height: height * scale }}
        >
          <iframe
            key={attempt}
            ref={iframe}
            srcDoc="<!doctype html><html><head></head><body></body></html>"
            onLoad={(event) => initializeFrame(event.currentTarget)}
            title={title}
            width={width}
            height={height}
            className="absolute left-0 top-0 origin-top-left border-0"
            style={{
              transform: `scale(${scale})`,
              maxWidth: 'none',
              visibility: doc ? 'visible' : 'hidden',
            }}
          />
          {doc && createPortal(children, doc.body)}
          {failed ? (
            <div role="alert" className="grid h-full place-content-center text-center">
              {t('Preview styles could not load.')}
              <button
                type="button"
                className="min-h-11 text-accent"
                onClick={() => {
                  setFailed(false);
                  releaseFrame.current?.();
                  setAttempt((n) => n + 1);
                }}
              >
                {t('Retry')}
              </button>
            </div>
          ) : (
            !doc && (
              <div role="status" aria-label={t('Loading preview')} className="h-full">
                <Skeleton className="h-full" />
              </div>
            )
          )}
        </div>
      </div>
    </div>
  );
}
