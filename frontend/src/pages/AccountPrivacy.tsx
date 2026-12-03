import { useEffect, useRef, useState } from 'react';
import { accountRequest, AccountRequestError } from '../adapters/httpAccount';
import { documentChoice, grantAudioConsent, type ConsentStatus, type DocumentId } from '../adapters/httpLegal';
import { AudioConsentGrant, LegalLinks, LegalLoadStatus, useLegalDocuments } from '../components/LegalDocuments';
import { dateLabel } from './accountResults';

interface PrivacyStatus {
  save_transcripts: boolean;
  missing: DocumentId[];
  account_consent: ConsentStatus;
  audio_consent: ConsentStatus;
}

type Feedback = { ok: boolean; message: string };

const statuses = {
  active: 'Действует', missing: 'Не предоставлено', withdrawn: 'Отозвано',
  expired: 'Срок истёк', outdated: 'Требуется актуализация',
};

function ConsentDetails({ consent }: { consent: ConsentStatus }) {
  return <>
    <p>Статус: <strong>{statuses[consent.status]}</strong>
      {consent.at ? <> · {consent.status === 'withdrawn' ? 'Отзыв' : 'Предоставление'} {dateLabel(consent.at)}</> : null}
    </p>
    {consent.status === 'active' && consent.expires ? <p>Действует до {dateLabel(new Date(consent.expires * 1000).toISOString())}</p> : null}
    {consent.history?.length ? <details>
      <summary className="account-disclosure">Последние события</summary>
      <ul>{consent.history.slice(0, 3).map((item) => <li key={item.event_id}>
        Редакция {item.version} · {item.action === 'withdrawn' ? 'Отозвано' : 'Дано согласие'} · {dateLabel(item.created_at)}
      </li>)}</ul>
    </details> : null}
  </>;
}

export function AccountPrivacy({ onDeleted, onChanged }: { onDeleted: () => void; onChanged: () => void }) {
  const [data, setData] = useState<PrivacyStatus>();
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<boolean>();
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [saveFeedback, setSaveFeedback] = useState<Feedback>();
  const [deleteFeedback, setDeleteFeedback] = useState<Feedback>();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const needsDocuments = Boolean(data && (data.account_consent.status !== 'active' || data.audio_consent.status !== 'active'));
  const { documents, failed, retry } = useLegalDocuments(needsDocuments);
  const preference = draft ?? data?.save_transcripts ?? false;
  const dirty = data !== undefined && preference !== data.save_transcripts;
  const preferenceBlocked = data !== undefined && !data.save_transcripts && data.missing.length > 0;

  useEffect(() => {
    if (busy) return;
    let controller: AbortController | undefined;
    function refresh() {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      void accountRequest<PrivacyStatus>('privacy', 'GET', undefined, request.signal).then((status) => {
        if (!request.signal.aborted) setData(status);
      }).catch((failure: unknown) => {
        if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : 'Не удалось загрузить настройки.');
      }).finally(() => { if (!request.signal.aborted) setLoading(false); });
    }
    refresh();
    window.addEventListener('focus', refresh);
    const interval = window.setInterval(refresh, 15000);
    return () => {
      controller?.abort();
      window.removeEventListener('focus', refresh);
      window.clearInterval(interval);
    };
  }, [busy, revision]);

  async function run(operation: () => Promise<unknown>, success: string, report?: (feedback?: Feedback) => void) {
    if (busy) return;
    setError('');
    setNotice('');
    report?.();
    setBusy(true);
    try {
      await operation();
      if (report) report({ ok: true, message: success });
      else setNotice(success);
    } catch (failure) {
      if (failure instanceof AccountRequestError && failure.status === 401) onDeleted();
      else {
        const message = failure instanceof Error ? failure.message : 'Не удалось выполнить запрос.';
        if (report) report({ ok: false, message });
        else setError(message);
      }
      if (failure instanceof AccountRequestError && failure.status === 409) retry();
    } finally { setBusy(false); }
  }

  function update(path: string, method: string, success: string, body?: object) {
    return run(async () => {
      await accountRequest(path, method, body);
      onChanged();
      setData(await accountRequest<PrivacyStatus>('privacy'));
    }, success);
  }

  function savePreference() {
    if (loading || !dirty || preferenceBlocked) return;
    void run(async () => {
      await accountRequest('privacy/transcripts', 'PATCH', { enabled: preference });
      setData((current) => current && { ...current, save_transcripts: preference });
      setDraft(undefined);
    }, 'Настройки сохранены', setSaveFeedback);
  }

  function deleteTranscripts() {
    if (!confirmDelete) return;
    void run(async () => {
      await accountRequest('privacy/transcripts', 'DELETE');
      setConfirmDelete(false);
      onChanged();
    }, 'Сохранённые тексты удалены.', setDeleteFeedback);
  }

  return <>
    {error ? <p className="message error" role="alert">{error}</p> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {data ? <>
      {needsDocuments && !documents.length ? <LegalLoadStatus failed={failed} retry={retry} /> : null}
      <section className="account-note account-stack">
        <h3>Согласие на обработку данных аккаунта</h3>
        <ConsentDetails consent={data.account_consent} />
        <LegalLinks ids={['consent']} newTab />
        {data.account_consent.status === 'active' ? <>
          <p>Это согласие относится к данным аккаунта и предоставляется при регистрации. Аудиосогласие оформляется отдельно.</p>
          <p>После отзыва новые аудиооперации и запись в кабинет будут недоступны. Удалить аккаунт можно в настройках профиля.</p>
          <button type="button" className="button secondary" disabled={busy} onClick={() => void update('legal/account', 'DELETE', 'Согласие аккаунта отозвано.')}>Отозвать согласие аккаунта</button>
        </> : <button type="button" className="button primary" disabled={busy || !documents.length}
          onClick={() => void update('legal/account/consent', 'POST', 'Согласие на обработку данных аккаунта предоставлено.',
            documentChoice(documents, 'consent', true))}>Дать согласие на обработку данных аккаунта</button>}
      </section>
      <section className="account-note account-stack">
        <h3>Пользовательское соглашение</h3>
        <p>Статус: <strong>{data.missing.includes('terms') ? 'Требуется принятие актуальной редакции' : 'Принято'}</strong></p>
        <LegalLinks ids={['terms']} newTab />
      </section>
      <section className="account-note account-stack">
        <h3>Согласие на обработку аудиозаписей</h3>
        {data.audio_consent.status === 'missing' ? <p>Предоставляется отдельно. При регистрации аудиосогласие не оформляется.</p> : null}
        <ConsentDetails consent={data.audio_consent} />
        <LegalLinks ids={['audio-consent', 'audio-policy']} newTab />
        {data.audio_consent.status === 'active' ? <>
          <p>После отзыва новые операции будут недоступны. Текущие операции не сохранят результаты. Существующая история останется в кабинете.</p>
          <button type="button" className="button secondary" disabled={busy} onClick={() => void update('legal/audio', 'DELETE', 'Аудиосогласие отозвано.')}>Отозвать согласие на обработку аудиозаписей</button>
        </> : <AudioConsentGrant disabled={busy || !documents.length} onGrant={() => void run(async () => {
          await grantAudioConsent(documents);
          setData(await accountRequest<PrivacyStatus>('privacy'));
        }, 'Согласие на обработку аудиозаписей предоставлено.')} />}
      </section>
    </> : error ? <button className="button secondary" onClick={() => { setError(''); setLoading(true); setRevision((value) => value + 1); }}>Повторить загрузку</button>
      : <p role="status">Загружаем настройки…</p>}
    <section className="account-note account-stack transcript-settings-card" aria-labelledby="transcript-settings-heading">
      <h3 id="transcript-settings-heading">Сохранение транскрипций в истории</h3>
      <p>Настройка действует на новые тексты распознавания. Ранее сохранённые тексты остаются в истории. Распознавание и скачивание результата доступны в обоих режимах.</p>
      {data ? <form className="account-stack legal-choices" onSubmit={(event) => {
        event.preventDefault();
        savePreference();
      }}>
        <label><input type="checkbox" checked={preference} disabled={busy || loading || (preferenceBlocked && !preference)}
          onChange={(event) => {
            const checked = event.currentTarget.checked;
            setDraft(checked === data.save_transcripts ? undefined : checked);
            setSaveFeedback(undefined);
          }} /> Сохранять тексты в истории</label>
        {dirty ? <p className="small-note" role="status">Есть несохранённые изменения</p> : null}
        <button className="button primary" disabled={busy || loading || !dirty || preferenceBlocked}>Сохранить настройки</button>
      </form> : null}
      {saveFeedback ? <p className={saveFeedback.ok ? undefined : 'message error'}
        role={saveFeedback.ok ? 'status' : 'alert'}>{saveFeedback.message}</p> : null}
    </section>
    <section className="account-note account-stack transcript-settings-card" aria-labelledby="transcript-deletion-heading">
      <h3 id="transcript-deletion-heading">Удаление сохранённых транскрипций</h3>
      <p>Удаляются все сохранённые тексты распознавания. Параметры экспериментов, оценки качества и заметки сохраняются.</p>
      <button ref={deleteButton} type="button" className="button secondary account-delete" disabled={busy || !data}
        aria-expanded={confirmDelete} aria-controls={confirmDelete ? 'transcript-deletion-confirmation' : undefined}
        onClick={() => { setDeleteFeedback(undefined); setConfirmDelete(true); }}>Удалить сохранённые тексты</button>
      {confirmDelete ? <div id="transcript-deletion-confirmation" className="account-stack">
        <p>Удалить все сохранённые тексты из истории?</p>
        <div className="account-actions">
          <button type="button" className="button secondary account-delete" disabled={busy} onClick={deleteTranscripts}>Подтвердить удаление текстов</button>
          <button type="button" className="text-button" disabled={busy} onClick={() => {
            setConfirmDelete(false);
            setDeleteFeedback(undefined);
            deleteButton.current?.focus();
          }}>Отмена</button>
        </div>
      </div> : null}
      {deleteFeedback ? <p className={deleteFeedback.ok ? undefined : 'message error'}
        role={deleteFeedback.ok ? 'status' : 'alert'}>{deleteFeedback.message}</p> : null}
    </section>
  </>;
}
