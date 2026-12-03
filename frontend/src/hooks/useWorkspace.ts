import { useCallback, useEffect, useRef, useState } from 'react';
import type { AudioResult, DemoSettings, MaskingAdapter, MaskingCancellation, MaskingOptions } from '../types/audio';
import { isSupportedAudioFile, unsupportedAudioTitle } from '../types/audioUpload';

export function useWorkspace(adapter: MaskingAdapter) {
  const [recording, setRecording] = useState<{ file: File | null; version: number }>({ file: null, version: 0 });
  const { file: source, version: sourceVersion } = recording;
  const [result, setResult] = useState<AudioResult | null>(null);
  const [view, setView] = useState<'form' | 'result'>('form');
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const revision = useRef(0);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => { revision.current++; controller.current?.abort(); }, []);

  const selectFiles = (files: FileList | readonly File[]) => {
    if (lock.current) return;
    if (files.length !== 1) {
      if (files.length > 1) setError('Выберите один аудиофайл за раз.');
      return;
    }
    const file = files[0];
    if (!file.size) { setError('Файл пуст. Выберите другую запись.'); return; }
    if (!isSupportedAudioFile(file)) { setError(unsupportedAudioTitle); return; }
    revision.current++;
    setRecording((current) => ({ file, version: current.version + 1 }));
    setResult(null); setView('form'); setError('');
    return true;
  };
  const clear = () => {
    if (lock.current) return;
    revision.current++;
    setRecording((current) => ({ file: null, version: current.version + 1 }));
    setResult(null); setView('form'); setError('');
  };
  const run = async (settings: DemoSettings, options?: MaskingOptions) => {
    if (lock.current || !source) return;
    if (!settings.enabled) {
      setError('Реальная обработка недоступна: сервис пока не подключён.');
      return;
    }
    lock.current = true; setBusy(true); setError('');
    const abort = new AbortController();
    controller.current = abort;
    const request = ++revision.current;
    const submittedOptions = options && { ...options };
    try {
      const response = await adapter.run(source, settings.masking, submittedOptions, abort.signal);
      if (request !== revision.current) return;
      if (response.status === 'success') { setResult(response.value); setView('result'); }
      else setError(response.message);
    } catch {
      if (request === revision.current) setError('Не удалось получить результат обработки. Повторите попытку.');
    } finally {
      if (request === revision.current) { controller.current = null; lock.current = false; setBusy(false); }
    }
  };
  const cancel = async () => {
    const current = controller.current;
    if (!current || current.signal.aborted) return;
    const request = ++revision.current;
    setCancelling(true);
    let status: MaskingCancellation = 'unknown';
    try {
      const confirmation = adapter.cancel?.(current.signal);
      current.abort();
      status = confirmation ? await confirmation : 'cancelled';
    } catch {
      current.abort();
    }
    if (request !== revision.current) return;
    controller.current = null;
    lock.current = false;
    setCancelling(false);
    setBusy(false);
    setError(status === 'cancelled' ? 'Запрос обработки отменён.'
      : status === 'completed' || status === 'finished' ? 'Сервер уже завершил запрос. Отмена не применена.'
        : 'Не удалось подтвердить отмену. Статус обработки на сервере неизвестен.');
  };
  const resetResults = useCallback(() => {
    revision.current++;
    const current = controller.current;
    if (current && !current.signal.aborted) {
      current.abort();
      void Promise.resolve().then(() => adapter.cancel?.(current.signal)).catch(() => {});
    }
    controller.current = null;
    lock.current = false;
    setBusy(false);
    setResult(null);
    setView('form');
    setError('');
    setCancelling(false);
  }, [adapter]);
  const showForm = () => { if (!lock.current) { setView('form'); setError(''); } };
  const showResult = () => { if (!lock.current && result) { setView('result'); setError(''); } };
  return { source, sourceVersion, result, view, busy, cancelling, error, selectFiles, clear, run, cancel, resetResults, showForm, showResult };
}
