import { useEffect, useRef, useState } from 'react';
import { accountRequest } from '../adapters/httpAccount';
import { approveAudio, AudioConfirmationError, issueAudioConfirmation, type AudioAuthorization, type LegalDocument } from '../adapters/httpLegal';
import { LegalLinks, LegalLoadStatus, useLegalDocuments } from '../components/LegalDocuments';
import { createHttpMaskingAdapter } from '../adapters/httpMasking';
import { createHttpTranscriptionAdapter } from '../adapters/httpTranscription';
import { createHttpQuality, httpQuality, qualityMetrics } from '../adapters/httpQuality';
import type { QualityProbe } from '../adapters/httpQuality';
import { TranscriptionPanel } from '../components/TranscriptionPanel';
import { ResultView } from '../components/ResultView';
import { UploadForm } from '../components/UploadForm';
import { SaveFileButton } from '../components/SaveFileButton';
import { useObjectUrl } from '../hooks/useObjectUrl';
import { useWorkspace } from '../hooks/useWorkspace';
import type { AudioAdapters, AudioLanguage, DemoSettings, MaskingAvailability, MaskingOptions } from '../types/audio';

const confirmationLifetime = 30 * 60 * 1000;
const settings: DemoSettings = { enabled: false, masking: 'unavailable', quality: 'unavailable', transcription: 'unavailable' };

export function ProcessPage({ adapters, audioLanguage, onAudioLanguageChange }: { adapters?: AudioAdapters; audioLanguage: AudioLanguage; onAudioLanguageChange: (language: AudioLanguage) => void }) {
  const [choices, setChoices] = useState({ consent: false, materials: false });
  const [revoking, setRevoking] = useState(false);
  const [withdrawal, setWithdrawal] = useState<{ ok: boolean; message: string }>();
  const [deadline, setDeadline] = useState(0);
  const [approvalError, setApprovalError] = useState('');
  const approved = useRef<{ documents: LegalDocument[]; deadline: number; token: Promise<string> } | null>(null);
  const pending = useRef<Promise<unknown>>(Promise.resolve());

  const [httpAdapters] = useState(() => {
    const authorize: AudioAuthorization = (operation, signal) => {
      const current = approved.current;
      const request = pending.current.catch(() => undefined).then(async () => {
        signal.throwIfAborted();
        if (!current || approved.current !== current || current.deadline <= Date.now()) {
          throw new AudioConfirmationError('Подтвердите обработку аудио и право на материалы перед отправкой.');
        }
        const token = await current.token;
        signal.throwIfAborted();
        if (approved.current !== current || current.deadline <= Date.now()) {
          throw new AudioConfirmationError('Подтвердите обработку аудио и право на материалы перед отправкой.');
        }
        const headers = await issueAudioConfirmation(current.documents, token, operation, signal).catch((failure: unknown) => {
          if (failure instanceof AudioConfirmationError && failure.requiresApproval && approved.current === current) clearChoices();
          throw failure;
        });
        if (approved.current !== current || current.deadline <= Date.now()) {
          throw new AudioConfirmationError('Подтвердите обработку аудио и право на материалы перед отправкой.');
        }
        return headers;
      });
      pending.current = request;
      return request;
    };
    return {
      masking: createHttpMaskingAdapter({ authorize }),
      transcription: createHttpTranscriptionAdapter({ authorize }),
      quality: createHttpQuality(authorize),
    };
  });
  const masking = adapters?.masking ?? httpAdapters.masking;
  const workspace = useWorkspace(masking);
  const { documents, failed, retry } = useLegalDocuments(Boolean(workspace.source));

  function clearChoices() {
    approved.current = null;
    setChoices({ consent: false, materials: false });
    setDeadline(0);
    setApprovalError('');
  }

  async function revokeAudio() {
    clearChoices();
    setRevoking(true);
    setWithdrawal(undefined);
    const request = pending.current.catch(() => undefined).then(() => {
      workspace.cancel();
      return accountRequest('legal/audio', 'DELETE');
    });
    pending.current = request;
    try {
      await request;
      setWithdrawal({ ok: true, message: 'Действующие разрешения на обработку аудио отозваны.' });
    } catch (failure) {
      setWithdrawal({ ok: false, message: failure instanceof Error ? failure.message : 'Не удалось отозвать разрешения.' });
    } finally { setRevoking(false); }
  }

  function changeChoice(name: keyof typeof choices, checked: boolean) {
    const next = { ...choices, [name]: checked };
    const expires = next.consent && next.materials ? Date.now() + confirmationLifetime : 0;
    setApprovalError('');
    approved.current = null;
    if (expires) {
      const token = pending.current.catch(() => undefined).then(() => approveAudio(documents));
      const approval = { documents, deadline: expires, token };
      approved.current = approval;
      pending.current = token;
      void token.catch((failure: unknown) => {
        if (approved.current !== approval) return;
        clearChoices();
        setApprovalError(failure instanceof Error ? failure.message : 'Не удалось подтвердить обработку аудио.');
      });
    }
    setChoices(next);
    setDeadline(expires);
  }

  useEffect(() => {
    if (!deadline) return;
    const timeout = window.setTimeout(clearChoices, Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timeout);
  }, [deadline]);
  const [availability, setAvailability] = useState<MaskingAvailability>('unavailable');
  const [historyError, setHistoryError] = useState(false);
  useEffect(() => {
    const showError = () => setHistoryError(true);
    window.addEventListener('audiomask-history-error', showError);
    return () => window.removeEventListener('audiomask-history-error', showError);
  }, []);
  const [quality, setQuality] = useState<QualityProbe>('checking');
  const mode = workspace.view === 'result' && workspace.result
    ? workspace.result.testMasking ? 'test' : workspace.result.masking ? 'real' : availability
    : availability;
  const [options, setOptions] = useState<MaskingOptions>({ mode: 'two-sided', matrix: 64 });
  const sourceUrl = useObjectUrl(workspace.view === 'form' ? workspace.source : null);
  const formHeading = useRef<HTMLHeadingElement>(null);
  const resultHeading = useRef<HTMLHeadingElement>(null);
  const previousView = useRef(workspace.view);
  useEffect(() => {
    const controller = new AbortController();
    setAvailability('unavailable');
    setQuality('checking');
    void masking.available?.(controller.signal).then((available) => {
      if (controller.signal.aborted) return;
      setAvailability(available);
      if (available !== 'unavailable') {
        void httpQuality.status(controller.signal).then((metrics) => {
          if (!controller.signal.aborted) setQuality(metrics);
        }).catch(() => {
          if (!controller.signal.aborted) setQuality('error');
        });
      }
    }).catch(() => {});
    return () => controller.abort();
  }, [masking]);
  useEffect(() => {
    if (previousView.current === workspace.view) return;
    (workspace.view === 'result' ? resultHeading : formHeading).current?.focus();
    previousView.current = workspace.view;
  }, [workspace.view]);

  const availableMetrics = typeof quality === 'object'
    ? qualityMetrics.filter((metric) => quality[metric].status === 'available').length : 0;
  const qualityNotice = availableMetrics === qualityMetrics.length ? 'Оценка качества доступна.'
    : availableMetrics > 0 ? 'Доступна часть метрик оценки качества.'
      : typeof quality === 'object' && qualityMetrics.every((metric) => quality[metric].status === 'unavailable')
        ? 'Метрики оценки качества недоступны.' : quality === 'checking' ? 'Проверяем доступность метрик.'
          : 'Не удалось подтвердить доступность метрик.';

  return <section className="workspace-section" id="processing" aria-labelledby="page-title">
        <div className="workspace-intro"><div><p className="studio-label"><span className="studio-dot" aria-hidden="true" />Аудиостудия</p><h1 id="page-title">Маскирование аудиозаписи</h1><p className="intro-copy">Загрузите запись, сравните звучание и исследуйте результат.</p></div></div>
        {mode !== 'real' ? <div className="demo-banner" role="note"><span className="demo-icon" aria-hidden="true">i</span><div>
          <strong>{mode === 'test' ? 'Маскирование работает в тестовом режиме' : 'Маскирование пока недоступно'}</strong>
          {mode === 'test' ? <span>{qualityNotice} Настоящее маскирование пока не выполняется.</span>
            : <span>Локальный backend недоступен или маскирование в нём не подключено.</span>}
        </div></div> : null}
        {historyError ? <p className="message error" role="alert">Не удалось сохранить часть результатов в личном кабинете.</p> : null}
        <div className="studio-frame"><div className="studio-topline"><span><span aria-hidden="true">●</span> AudioMask Studio</span><span>{mode === 'test' ? 'Тестовый режим' : mode === 'real' ? 'Маскирование подключено' : 'Сервис не подключён'}</span></div>
          <div className="workspace-content">
            <p className="small-note">Учебный MVP. Используйте только тестовые данные и записи без персональных данных.</p>
            <LegalLinks ids={['privacy', 'audio-consent', 'audio-policy']} newTab />
            {workspace.source ? <>
              {!documents.length ? <LegalLoadStatus failed={failed} retry={retry} /> : null}
              <fieldset className="legal-choices" disabled={!documents.length || revoking}>
                <legend>Подтверждение для выбранной записи</legend>
                <label><input type="checkbox" checked={choices.consent} onChange={(event) => changeChoice('consent', event.currentTarget.checked)} /> Даю согласие на обработку собственных данных в аудио.</label>
                <label><input type="checkbox" checked={choices.materials} onChange={(event) => changeChoice('materials', event.currentTarget.checked)} /> Подтверждаю право на материалы и соблюдение учебных ограничений.</label>
                <p className="small-note">Для той же записи подтверждение действует до 30 минут. Для новой записи подтвердите выбор заново.</p>
              </fieldset>
              <button type="button" className="button secondary" disabled={revoking} onClick={() => void revokeAudio()}>
                Отозвать разрешения на аудио
              </button>
              {approvalError ? <p role="alert">{approvalError}</p> : null}
              {withdrawal ? <p role={withdrawal.ok ? 'status' : 'alert'}>{withdrawal.message}</p> : null}
            </> : null}
            {workspace.view === 'result' && workspace.result && workspace.source ? <>
              <div className="section-heading"><div><span className="section-index" aria-hidden="true">01</span><h2>Исходная запись</h2></div><span className="status-chip">Файл выбран</span></div>
              <ResultView result={workspace.result} source={workspace.source} qualityAdapter={httpAdapters.quality} qualityProbe={availability === 'unavailable' ? undefined : quality} headingRef={resultHeading} onForm={workspace.showForm} onNew={() => { clearChoices(); workspace.clear(); }} />
            </> : <>
              <UploadForm source={workspace.source} sourceUrl={sourceUrl} busy={workspace.busy} error={workspace.error} hasResult={Boolean(workspace.result)} availability={availability} options={options} onOptionsChange={setOptions} headingRef={formHeading} onSelect={(files) => { if (workspace.selectFiles(files)) clearChoices(); }} onClear={() => { clearChoices(); workspace.clear(); }} onRun={() => { void workspace.run({ ...settings, enabled: availability !== 'unavailable' }, options); }} onCancel={workspace.cancel} onShowResult={workspace.showResult} />
              <section className="auxiliary-panel pending-stage" aria-labelledby="pending-result-heading">
                <div className="panel-title"><span className="section-index" aria-hidden="true">02</span><h2 id="pending-result-heading">Результат обработки</h2></div>
                <p>{workspace.result ? 'Откройте текущий результат.' : 'Результаты появятся после маскирования'}</p>
              </section>
              <section className="auxiliary-panel pending-stage" aria-labelledby="pending-quality-heading">
                <div className="panel-title"><span className="section-index" aria-hidden="true">03</span><h3 id="pending-quality-heading">Оценка качества аудио</h3>
                  <SaveFileButton label="Сохранить оценки качества" filename="audiomask-quality.md" extension=".md" />
                </div>
                <p>{workspace.result ? 'Оценка доступна в текущем результате.' : 'Сначала выполните маскирование'}</p>
              </section>
            </>}
            <TranscriptionPanel source={workspace.source} maskedResult={workspace.result} adapter={adapters?.transcription ?? httpAdapters.transcription} audioLanguage={audioLanguage} onAudioLanguageChange={onAudioLanguageChange} />
          </div>
        </div>
      </section>;
}


