import { useLayoutEffect, useRef, useState } from 'react';

type SavePicker = (options: {
  suggestedName: string;
  types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<{ createWritable(): Promise<WritableStreamForFile> }>;

interface WritableStreamForFile {
  write(data: Blob): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

interface Props {
  label: string;
  filename: string;
  extension: '.md' | '.txt' | '.csv';
  showLabel?: boolean;
  disabled?: boolean;
  cancelOnUnmount?: boolean;
  content?: () => string | Promise<string>;
}

export function SaveFileButton({ label, filename, extension, disabled, content, showLabel, cancelOnUnmount }: Props) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const lifecycle = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    if (!cancelOnUnmount) return;
    const controller = new AbortController();
    lifecycle.current = controller;
    return () => { controller.abort(); lifecycle.current = null; };
  }, [cancelOnUnmount]);

  async function save() {
    if (!content) return;
    const signal = lifecycle.current?.signal;
    setSaving(true);
    setError(false);
    const mime = extension === '.md' ? 'text/markdown' : extension === '.csv' ? 'text/csv' : 'text/plain';
    const picker = (window as Window & { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
    try {
      const contentValue = content();
      if (typeof picker === 'function') {
        const [handle, value] = await Promise.all([picker.call(window, { suggestedName: filename,
          types: [{ description: extension === '.md' ? 'Markdown' : extension === '.csv' ? 'CSV' : 'Текстовый файл', accept: { [mime]: [extension] } }],
        }), contentValue]);
        signal?.throwIfAborted();
        const data = new Blob([value], { type: `${mime};charset=utf-8` });
        const file = await handle.createWritable();
        try {
          signal?.throwIfAborted();
          await file.write(data);
          signal?.throwIfAborted();
          await file.close();
        } catch (failure) {
          await file.abort?.().catch(() => {});
          throw failure;
        }
        return;
      }
      const value = typeof contentValue === 'string' ? contentValue : await contentValue;
      signal?.throwIfAborted();
      const data = new Blob([value], { type: `${mime};charset=utf-8` });
      const url = URL.createObjectURL(data);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.append(link);
      try {
        link.click();
      } finally {
        link.remove();
        const timer = window.setTimeout(release, 1000);
        function release() {
          window.clearTimeout(timer);
          URL.revokeObjectURL(url);
          signal?.removeEventListener('abort', release);
        }
        if (signal?.aborted) release();
        else signal?.addEventListener('abort', release, { once: true });
      }
    } catch (failure) {
      if (!signal?.aborted && !(failure instanceof DOMException && failure.name === 'AbortError')) setError(true);
    } finally {
      if (!signal?.aborted) setSaving(false);
    }
  }

  return <div className="save-file-control">
    <button type="button" className={showLabel ? 'button secondary' : 'button secondary save-file-button'} aria-label={label} title={label}
      disabled={disabled || saving || !content} onClick={() => { void save(); }}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <path d="M4 3h13l4 4v14H3V3h1Zm3 0v6h10V3M7 21v-7h10v7" />
      </svg>
      {showLabel ? label : null}
    </button>
    {error ? <span className="visually-hidden" role="alert">Не удалось сохранить файл.</span> : null}
  </div>;
}
