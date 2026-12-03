import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { AudioPlayer } from './AudioPlayer';
import { matrixSizes } from '../types/audio';
import type { MaskingAvailability, MaskingOptions, MatrixSize } from '../types/audio';
import { audioAccept, unsupportedAudioDescription, unsupportedAudioTitle } from '../types/audioUpload';
import { estimatePreparedSamples, minimumMatrixSize, observeAudioDuration, readPreparedPcmSamples } from '../types/matrixCapacity';

interface Props {
  source: File | null;
  sourceVersion: number;
  sourceUrl?: string;
  busy: boolean;
  cancelling: boolean;
  error: string;
  hasResult: boolean;
  processingBlocked?: boolean;
  previewBlocked?: boolean;
  availability: MaskingAvailability;
  options: MaskingOptions;
  onOptionsChange: (options: MaskingOptions) => void;
  onCancel: () => void;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onSelect: (files: FileList | readonly File[]) => void;
  onClear: () => void;
  onRun: () => void;
  onShowResult: () => void;
}
function pauseOnDetach(audio: HTMLAudioElement | null) {
  if (audio) return () => { if (!audio.paused) audio.pause(); };
}

function sizeLabel(bytes: number) {
  return bytes < 1024 * 1024
    ? `${(bytes / 1024).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} КБ`
    : `${(bytes / (1024 * 1024)).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} МБ`;
}
function durationLabel(duration: number | null) {
  if (duration === null) return 'Длительность недоступна';
  const minutes = Math.floor(duration / 60);
  return `${minutes}:${Math.floor(duration % 60).toString().padStart(2, '0')}`;
}

export function UploadForm(props: Props) {
  const { source, sourceVersion, sourceUrl, busy, error, onSelect } = props;
  const available = props.availability !== 'unavailable';
  const test = props.availability === 'test';
  const input = useRef<HTMLInputElement>(null);
  const matrixFeedbackId = useId();
  const [parametersOpen, setParametersOpen] = useState(Boolean(source));
  useEffect(() => setParametersOpen(Boolean(source)), [source, sourceVersion]);
  const [dragging, setDragging] = useState(false);
  const currentVersion = useRef<number | null>(null);
  useLayoutEffect(() => {
    currentVersion.current = sourceVersion;
    return () => { currentVersion.current = null; };
  }, [sourceVersion]);

  const [metadata, setMetadata] = useState<{ version: number; duration: number }>();
  const duration = metadata?.version === sourceVersion ? metadata.duration : null;
  const onDuration = useCallback((value: number | null) => {
    if (value !== null && currentVersion.current === sourceVersion) {
      setMetadata({ version: sourceVersion, duration: value });
    }
  }, [sourceVersion]);

  const [pcm, setPcm] = useState<{ version: number; samples: number | null }>();
  useEffect(() => {
    if (!source) return;
    const controller = new AbortController();
    function finish(samples: number | null) {
      if (!controller.signal.aborted && currentVersion.current === sourceVersion) {
        setPcm({ version: sourceVersion, samples });
      }
    }
    void readPreparedPcmSamples(source, controller.signal).then(finish, () => finish(null));
    return () => controller.abort();
  }, [source, sourceVersion]);

  const analysis = pcm?.version === sourceVersion ? pcm : undefined;
  const exactSamples = analysis?.samples ?? null;
  useEffect(() => {
    if (!source || !props.previewBlocked || analysis?.samples !== null || duration !== null) return;
    return observeAudioDuration(source, onDuration);
  }, [analysis, duration, onDuration, props.previewBlocked, source]);
  const estimatedSamples = analysis?.samples === null && duration !== null ? estimatePreparedSamples(duration) : null;
  const samples = exactSamples ?? estimatedSamples;
  const minimum = samples === null ? undefined : minimumMatrixSize(samples);
  const matrixNotice = minimum !== undefined && props.options.matrix > minimum
    ? `${exactSamples === null ? 'По приблизительной оценке браузера для этой записи' : 'Для данной аудиозаписи'} достаточно матрицы ${minimum} × ${minimum}. Использование большей матрицы может увеличить время обработки.`
    : '';
  const matrixEstimateNote = source && exactSamples === null
    ? estimatedSamples === null
      ? 'Пока не удалось определить число отсчётов при 16 кГц и оценить избыточность матрицы.'
      : 'Оценка основана на длительности записи. Точное число подготовленных отсчётов может отличаться.'
    : '';
  const select = (files: FileList | readonly File[]) => { if (!busy) onSelect(files); };
  return <form className="upload-form" aria-label="Форма маскирования" onSubmit={(event) => { event.preventDefault(); if (!busy && !props.processingBlocked) props.onRun(); }}>
    <div className="section-heading">
      <div><span className="section-index" aria-hidden="true">01</span><h2 ref={props.headingRef} tabIndex={-1}>Исходная запись</h2></div>
      <span className="status-chip">{busy ? test ? 'Тестовый запрос' : 'Обработка' : source ? 'Файл выбран' : 'Ожидает файл'}</span>
    </div>
    <div
      className={`dropzone${dragging && !busy ? ' is-dragging' : ''}${busy ? ' is-locked' : ''}`}
      data-testid="dropzone"
      aria-disabled={busy}
      onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = busy ? 'none' : 'copy'; if (!busy) setDragging(true); }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => { event.preventDefault(); setDragging(false); if (!busy) select(event.dataTransfer.files); }}
    >
      <svg className="upload-symbol" viewBox="0 0 48 48" fill="none" aria-hidden="true"><path d="M24 31V8m0 0-8 8m8-8 8 8M10 29v10h28V29" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
      <p className="drop-title">{busy ? 'Файл защищён от изменений' : 'Перетащите аудиозапись сюда'}</p>
      <p className="drop-caption">{busy ? 'Выбор, удаление и замена доступны после завершения.' : 'или выберите файл на устройстве'}</p>
      <input ref={input} id="audio-file" aria-label="Аудиофайл" className="visually-hidden" tabIndex={-1} type="file" accept={audioAccept} disabled={busy}
        onChange={(event) => { if (event.currentTarget.files) select(event.currentTarget.files); event.currentTarget.value = ''; }} />
      <button className="button secondary" type="button" disabled={busy} onClick={() => { if (!busy) input.current?.click(); }}>{source ? 'Заменить файл' : 'Выбрать файл'}</button>
    </div>
    <p className="small-note">Поддерживаемые форматы включают WAV, MP3, M4A, FLAC, OGG и AAC.</p>
    {source ? <div className="file-summary" key={sourceVersion}>
      <div className="file-line"><div className="file-info"><strong>{source.name}</strong><span>{sizeLabel(source.size)} <span aria-hidden="true">·</span> {durationLabel(duration)}</span></div>
        <button type="button" className="text-button danger" disabled={busy} onClick={() => { if (!busy) props.onClear(); }}>Удалить файл</button>
      </div>
      {!props.previewBlocked ? <AudioPlayer label="Предпрослушивание исходной записи" url={sourceUrl}
        onDuration={onDuration} mediaRef={pauseOnDetach} /> : null}
    </div> : null}
    <details className="parameters" open={parametersOpen}>
      <summary aria-expanded={parametersOpen} onClick={(event) => {
        event.preventDefault();
        setParametersOpen((open) => !open);
      }} onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        if (!event.repeat) setParametersOpen((open) => !open);
      }}>Параметры маскирования <span className="parameters-indicator" aria-hidden="true" /></summary>
      <fieldset className="masking-fields" disabled={busy} aria-label="Параметры маскирования">
        <div className="masking-field-list">
          <label>Тип маскирования
            <select value={props.options.mode} onChange={(event) => props.onOptionsChange({ ...props.options, mode: event.currentTarget.value as MaskingOptions['mode'] })}>
              <option value="one-sided">Одностороннее</option>
              <option value="two-sided">Двустороннее</option>
            </select>
          </label>
          <div className="matrix-field">
            <label>Размер матрицы маскирования <select value={props.options.matrix}
              aria-describedby={matrixNotice || matrixEstimateNote ? matrixFeedbackId : undefined}
              onChange={(event) => props.onOptionsChange({ ...props.options, matrix: Number(event.currentTarget.value) as MatrixSize })}>
              {matrixSizes.map((size) => <option key={size} value={size}>{size}</option>)}
            </select></label>
            <div className="matrix-feedback" id={matrixFeedbackId} aria-live="polite" aria-atomic="true">
              {matrixNotice ? <p className="message matrix-notice">{matrixNotice}{matrixEstimateNote ? ` ${matrixEstimateNote}` : null}</p>
                : matrixEstimateNote ? <p className="small-note">{matrixEstimateNote}</p> : null}
            </div>
          </div>
        </div>
      </fieldset>
      {!available ? <p>Параметры доступны для выбора. Запуск маскирования станет доступен после подключения сервиса.</p> : null}
    </details>
    {error ? <p className="message error" role="alert">{error === unsupportedAudioTitle
      ? <><strong>{error}</strong><br />{unsupportedAudioDescription}</> : error}</p> : null}
    <div className="form-actions">
      <button className="button primary" type="submit" disabled={!source || busy || props.processingBlocked}>{busy ? test ? 'Тестовая обработка…' : 'Маскирование…' : test ? 'Запустить тестовую обработку' : 'Начать маскирование'}<span aria-hidden="true">↗</span></button>
      {busy ? <button className="button secondary" type="button" disabled={props.cancelling} onClick={props.onCancel}>
        {props.cancelling ? 'Отмена…' : 'Отменить обработку'}
      </button> : null}
      {props.hasResult ? <button className="button secondary" type="button" disabled={busy} onClick={props.onShowResult}>Открыть текущий результат</button> : null}
    </div>
    <p className="operation-status" role="status">{props.cancelling ? 'Ожидаем подтверждения отмены…' : busy ? 'Идёт обработка аудио…' : test ? 'Параметры применяются только в тестовом сценарии.' : !available ? 'Маскирование недоступно: сервис не подключён.' : ''}</p>
  </form>;
}
