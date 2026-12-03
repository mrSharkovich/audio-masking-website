import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { accountRequest, AccountRequestError } from '../adapters/httpAccount';
import { approveAudio, AudioConfirmationError, grantAudioConsent, issueAccountAudioConfirmation, issueAudioConfirmation,
  readAudioConsent, readGuestAudioApproval, type AudioAuthorization, type ConsentStatus, type LegalDocument } from '../adapters/httpLegal';
import { AudioConsentGrant, LegalLinks, LegalLoadStatus, useLegalDocuments } from '../components/LegalDocuments';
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
const approvalRequired = 'Подтвердите обработку аудио и право на материалы перед отправкой.';
interface GuestApproval { documents: LegalDocument[]; token: string; deadline: number }
const canUseAccountAudio = (status?: ConsentStatus) => status?.status === 'active' && status.account_documents_current !== false;
const settings: DemoSettings = { enabled: false, masking: 'unavailable', quality: 'unavailable', transcription: 'unavailable' };

export function ProcessPage({ adapters, audioLanguage, onAudioLanguageChange, signedIn = false }: {
  adapters?: AudioAdapters; audioLanguage: AudioLanguage; onAudioLanguageChange: (language: AudioLanguage) => void; signedIn?: boolean;
}) {
  const [accountConsent, setAccountConsent] = useState<ConsentStatus>();
  const accountApproval = useRef<ConsentStatus | undefined>(undefined);
  const [statusError, setStatusError] = useState('');
  const [statusRevision, setStatusRevision] = useState(0);
  const [granting, setGranting] = useState(false);
  const [grantError, setGrantError] = useState('');
  const [choices, setChoices] = useState({ consent: false, materials: false });
  const [revoking, setRevoking] = useState(false);
  const [withdrawal, setWithdrawal] = useState<{ ok: boolean; message: string }>();
  const [approval, setApproval] = useState<GuestApproval | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [approvalError, setApprovalError] = useState('');
  const approved = useRef<GuestApproval | null>(null);
  const attempt = useRef<object | null>(null);
  const pending = useRef<Promise<unknown>>(Promise.resolve());
  const permissionLost = useRef<(message?: string) => void>(() => {});
  const [resultRevision, setResultRevision] = useState(0);
  const [previewBlocked, setPreviewBlocked] = useState(false);

  const [httpAdapters] = useState(() => {
    const authorize: AudioAuthorization = async (operation, signal) => {
      if (signedIn) {
        const current = accountApproval.current;
        if (!current || !canUseAccountAudio(current)) throw new AudioConfirmationError('Предоставьте действующее аудиосогласие.');
        try {
          const headers = await issueAccountAudioConfirmation(operation, signal);
          signal.throwIfAborted();
          if (!canUseAccountAudio(accountApproval.current) || accountApproval.current?.grant_id !== current.grant_id) {
            throw new AudioConfirmationError('Подтвердите действующее аудиосогласие.');
          }
          return headers;
        } catch (failure) {
          if (!signal.aborted && failure instanceof AudioConfirmationError && failure.requiresApproval) {
            permissionLost.current(failure.message);
          }
          throw failure;
        }
      }
      const current = approved.current;
      const request = pending.current.catch(() => undefined).then(async () => {
        signal.throwIfAborted();
        const valid = () => current && approved.current === current && current.deadline > Date.now();
        if (!current || !valid()) throw new AudioConfirmationError(approvalRequired);
        try {
          const headers = await issueAudioConfirmation(current.documents, current.token, operation, signal);
          signal.throwIfAborted();
          if (!valid()) throw new AudioConfirmationError(approvalRequired);
          return headers;
        } catch (failure) {
          if (!signal.aborted && approved.current === current && failure instanceof AudioConfirmationError && failure.requiresApproval) {
            permissionLost.current(failure.message);
          }
          throw failure;
        }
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
  const { resetResults } = workspace;
  const { documents, failed, retry } = useLegalDocuments(signedIn
    ? Boolean(accountConsent && accountConsent.status !== 'active') : Boolean(workspace.source));

  const clearChoices = useCallback(() => {
    approved.current = null;
    attempt.current = null;
    setChoices({ consent: false, materials: false });
    setApproval(null);
    setConfirming(false);
    setApprovalError('');
  }, []);

  const clearResults = useCallback(() => {
    resetResults();
    setResultRevision((value) => value + 1);
    setPreviewBlocked(true);
  }, [resetResults]);

  useLayoutEffect(() => {
    permissionLost.current = (message) => {
      clearResults();
      if (signedIn) {
        accountApproval.current = undefined;
        setAccountConsent(undefined);
        setStatusRevision((value) => value + 1);
      } else {
        clearChoices();
        setApprovalError(message ?? approvalRequired);
      }
    };
  }, [clearChoices, clearResults, signedIn]);

  useEffect(() => {
    if (!signedIn || granting || revoking) return;
    let controller: AbortController | undefined;
    function refresh() {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      void readAudioConsent(request.signal).then((status) => {
        if (request.signal.aborted) return;
        const previous = accountApproval.current;
        if (canUseAccountAudio(previous) && (!canUseAccountAudio(status) || previous?.grant_id !== status.grant_id)) {
          clearResults();
        }
        accountApproval.current = status;
        setAccountConsent(status);
        setStatusError('');
      }).catch((failure: unknown) => {
        if (request.signal.aborted) return;
        if (failure instanceof AccountRequestError && failure.status === 401) {
          if (accountApproval.current?.status === 'active') clearResults();
          accountApproval.current = undefined;
          setAccountConsent(undefined);
        }
        setStatusError(failure instanceof Error ? failure.message : 'Не удалось проверить аудиосогласие.');
      });
    }
    refresh();
    window.addEventListener('focus', refresh);
    const interval = window.setInterval(refresh, 15000);
    return () => {
      controller?.abort();
      window.removeEventListener('focus', refresh);
      window.clearInterval(interval);
    };
  }, [clearResults, granting, revoking, signedIn, statusRevision]);

  useEffect(() => {
    if (!approval) return;
    const currentApproval = approval;
    let controller: AbortController | undefined;
    function refresh() {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      const verify = (active: boolean) => {
        if (!active && !request.signal.aborted && approved.current === approval) {
          permissionLost.current('Подтверждение обработки аудио больше не действует.');
        }
      };
      void readGuestAudioApproval(currentApproval.token, request.signal).then(verify).catch((failure: unknown) => {
        if (failure instanceof AccountRequestError && failure.status === 401) verify(false);
      });
    }
    const timeout = window.setTimeout(() => {
      if (approved.current === approval) permissionLost.current('Срок подтверждения обработки аудио истёк.');
    }, Math.max(0, approval.deadline - Date.now()));
    window.addEventListener('focus', refresh);
    const interval = window.setInterval(refresh, 15000);
    return () => {
      controller?.abort();
      window.clearTimeout(timeout);
      window.clearInterval(interval);
      window.removeEventListener('focus', refresh);
    };
  }, [approval]);

  useEffect(() => {
    if (accountConsent?.status !== 'active' || !accountConsent.expires) return;
    const remaining = accountConsent.expires * 1000 - Date.now();
    // Longer account grants are rechecked by polling.
    if (remaining > 2_147_483_647) return;
    const timeout = window.setTimeout(() => {
      if (accountApproval.current !== accountConsent) return;
      clearResults();
      const expired: ConsentStatus = { ...accountConsent, status: 'expired' };
      accountApproval.current = expired;
      setAccountConsent(expired);
    }, Math.max(0, remaining));
    return () => window.clearTimeout(timeout);
  }, [accountConsent, clearResults]);

  async function grant() {
    if (granting || revoking || !documents.length) return;
    setGranting(true);
    setGrantError('');
    try {
      const status = await grantAudioConsent(documents);
      accountApproval.current = status;
      setAccountConsent(status);
      setPreviewBlocked(false);
    } catch (failure) {
      setGrantError(failure instanceof Error ? failure.message : 'Не удалось предоставить аудиосогласие.');
      retry();
    } finally { setGranting(false); }
  }

  async function revokeAudio() {
    clearChoices();
    clearResults();
    accountApproval.current = undefined;
    setAccountConsent(undefined);
    setRevoking(true);
    setWithdrawal(undefined);
    try {
      await accountRequest('legal/audio', 'DELETE');
      if (signedIn) {
        const status: ConsentStatus = { status: 'withdrawn', at: null };
        accountApproval.current = status;
        setAccountConsent(status);
      }
      setWithdrawal({ ok: true, message: 'Действующие разрешения на обработку аудио отозваны.' });
    } catch (failure) {
      setWithdrawal({ ok: false, message: failure instanceof Error ? failure.message : 'Не удалось отозвать разрешения.' });
    } finally { setRevoking(false); }
  }

  async function confirmAudio() {
    if (attempt.current || revoking || !workspace.source || !choices.consent || !choices.materials || !documents.length) return;
    const current = {};
    attempt.current = current;
    setConfirming(true);
    setApprovalError('');
    setWithdrawal(undefined);
    const deadline = Date.now() + confirmationLifetime;
    const request = pending.current.catch(() => undefined).then(() => {
      if (attempt.current !== current) throw new DOMException('Confirmation cancelled', 'AbortError');
      return approveAudio(documents);
    });
    pending.current = request;
    try {
      const { token, expires } = await request;
      if (attempt.current !== current) return;
      const serverDeadline = expires === undefined ? deadline : Math.min(deadline, expires * 1000);
      if (serverDeadline <= Date.now()) {
        clearChoices();
        setApprovalError('Срок подтверждения обработки аудио истёк.');
        return;
      }
      const status = { documents, token, deadline: serverDeadline };
      approved.current = status;
      setApproval(status);
      setPreviewBlocked(false);
    } catch (failure) {
      if (attempt.current !== current) return;
      setApprovalError(failure instanceof Error ? failure.message : 'Не удалось подтвердить обработку аудио.');
      if (failure instanceof AudioConfirmationError && failure.requiresApproval) retry();
    } finally {
      if (attempt.current === current) {
        attempt.current = null;
        setConfirming(false);
      }
    }
  }

  function resetRecording() {
    clearChoices();
    setWithdrawal(undefined);
    setPreviewBlocked(false);
  }

  const allowed = !revoking && (signedIn ? canUseAccountAudio(accountConsent) : Boolean(approval));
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
  const sourceUrl = useObjectUrl(workspace.view === 'form' && !previewBlocked ? workspace.source : null, workspace.sourceVersion);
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
            <div className="audio-legal">
              <p className="small-note">Учебный MVP. Используйте только тестовые данные и записи без персональных данных.</p>
              <LegalLinks ids={['audio-consent', 'audio-policy']} newTab />
              {signedIn ? <>
                {statusError ? <p role="alert">{statusError} <button type="button" className="text-button" onClick={() => setStatusRevision((value) => value + 1)}>Проверить статус</button></p> : null}
                {accountConsent?.status === 'active' ? <>
                    <p>Согласие на обработку аудиозаписей действует. Для каждой записи соблюдайте правила и убедитесь в наличии прав и законных оснований.</p>
                    {accountConsent.account_documents_current === false ? <p role="status">Для обработки примите актуальные документы в личном кабинете.</p> : null}
                    <button type="button" className="button secondary" disabled={revoking} onClick={() => void revokeAudio()}>Отозвать согласие на обработку аудиозаписей</button>
                  </>
                  : accountConsent ? <>
                    <p>{accountConsent.status === 'withdrawn' ? 'Аудиосогласие отозвано.'
                      : accountConsent.status === 'expired' ? 'Срок аудиосогласия истёк.'
                      : accountConsent.status === 'outdated' ? 'Подтвердите текущую редакцию аудиосогласия.'
                      : 'Для обработки требуется отдельное аудиосогласие.'}</p>
                    {!documents.length ? <LegalLoadStatus failed={failed} retry={retry} /> : null}
                    <AudioConsentGrant disabled={!documents.length || granting || revoking} onGrant={() => void grant()} />
                    {grantError ? <p role="alert">{grantError}</p> : null}
                  </> : !statusError ? <p role="status">{revoking ? 'Отзываем аудиосогласие…' : 'Проверяем аудиосогласие…'}</p> : null}
              </> : workspace.source ? <>
                {!documents.length ? <LegalLoadStatus failed={failed} retry={retry} /> : null}
                <fieldset className="legal-choices" disabled={!documents.length || revoking || confirming || Boolean(approval)}>
                  <legend>Подтверждение для выбранной записи</legend>
                  <label><input type="checkbox" checked={choices.consent} onChange={(event) => setChoices({ ...choices, consent: event.currentTarget.checked })} /> Даю согласие на обработку собственных данных в аудио.</label>
                  <label><input type="checkbox" checked={choices.materials} onChange={(event) => setChoices({ ...choices, materials: event.currentTarget.checked })} /> Подтверждаю право на материалы и соблюдение учебных ограничений.</label>
                  <p className="small-note">Для той же записи подтверждение действует до 30 минут. Для новой записи подтвердите выбор заново.</p>
                  {!approval ? <button type="button" className="button primary"
                    disabled={!choices.consent || !choices.materials} onClick={() => void confirmAudio()}>
                    {confirming ? 'Подтверждаем…' : 'Подтвердить'}
                  </button> : null}
                </fieldset>
                {approval ? <p role="status"><span className="status-chip ready">Согласие подтверждено</span></p> : null}
                {approval || revoking || withdrawal?.ok === false ? <button type="button" className="button secondary"
                  disabled={revoking} onClick={() => void revokeAudio()}>
                  {revoking ? 'Отзываем подтверждение…' : 'Отозвать подтверждение'}
                </button> : null}
                {approvalError ? <p role="alert">{approvalError}</p> : null}
              </> : null}
              {!signedIn && workspace.source && !approval && !confirming && !approvalError && !revoking
                ? <p className="small-note">{approvalRequired}</p> : null}
              {withdrawal ? <p role={withdrawal.ok ? 'status' : 'alert'}>{withdrawal.message}</p> : null}
            </div>
            {workspace.view === 'result' && workspace.result && workspace.source ? <>
              <div className="section-heading"><div><span className="section-index" aria-hidden="true">01</span><h2>Исходная запись</h2></div><span className="status-chip">Файл выбран</span></div>
              <ResultView result={workspace.result} source={workspace.source} qualityAdapter={httpAdapters.quality} qualityProbe={availability === 'unavailable' ? undefined : quality} headingRef={resultHeading} onForm={workspace.showForm} onNew={() => { resetRecording(); workspace.clear(); }} />
            </> : <>
              <UploadForm processingBlocked={!allowed} previewBlocked={previewBlocked} source={workspace.source} sourceVersion={workspace.sourceVersion} sourceUrl={sourceUrl} busy={workspace.busy} cancelling={workspace.cancelling} error={workspace.error} hasResult={Boolean(workspace.result)} availability={availability} options={options} onOptionsChange={setOptions} headingRef={formHeading} onSelect={(files) => { if (workspace.selectFiles(files)) resetRecording(); }} onClear={() => { resetRecording(); workspace.clear(); }} onRun={() => { if (!allowed) return; void workspace.run({ ...settings, enabled: availability !== 'unavailable' }, options); }} onCancel={workspace.cancel} onShowResult={workspace.showResult} />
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
            <TranscriptionPanel key={resultRevision} processingBlocked={!allowed} source={workspace.source} maskedResult={workspace.result} adapter={adapters?.transcription ?? httpAdapters.transcription} audioLanguage={audioLanguage} onAudioLanguageChange={onAudioLanguageChange} />
          </div>
        </div>
      </section>;
}


