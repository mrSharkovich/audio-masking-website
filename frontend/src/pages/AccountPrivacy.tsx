import { useEffect, useState, type FormEvent } from 'react';
import { accountRequest, AccountRequestError } from '../adapters/httpAccount';
import { documentChoice, legalLinks, type DocumentId } from '../adapters/httpLegal';
import { LegalLoadStatus, useLegalDocuments } from '../components/LegalDocuments';
import { dateLabel } from './accountResults';

interface PrivacyStatus {
  save_transcripts: boolean;
  next_offset?: number | null;
  account_consent_granted?: boolean;
  missing: DocumentId[];
  consents: {
    event_id: string;
    document_id: DocumentId;
    version: number;
    action: 'withdrawn' | 'consented' | 'accepted' | 'confirmed';
    created_at: string;
  }[];
}

const actions = { withdrawn: 'Отозвано', consented: 'Дано согласие', accepted: 'Принято', confirmed: 'Подтверждено' };

export function AccountPrivacy({ onDeleted, onChanged }: { onDeleted: () => void; onChanged: () => void }) {
  const [data, setData] = useState<PrivacyStatus>();
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const needsConsent = data?.missing.includes('consent') ?? false;
  const canWithdraw = data?.account_consent_granted ?? data?.consents.some((item) => item.document_id === 'consent' && item.action === 'consented');
  const { documents, failed, retry } = useLegalDocuments(needsConsent);

  useEffect(() => {
    const controller = new AbortController();
    void accountRequest<PrivacyStatus>(offset ? `privacy?offset=${offset}` : 'privacy', 'GET', undefined, controller.signal).then((status) => {
      if (!controller.signal.aborted) setData(status);
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'Не удалось загрузить настройки.');
    });
    return () => controller.abort();
  }, [revision, offset]);

  async function run(operation: () => Promise<unknown>, success: string) {
    if (busy) return;
    setError('');
    setNotice('');
    setBusy(true);
    try {
      await operation();
      setNotice(success);
    } catch (failure) {
      if (failure instanceof AccountRequestError && failure.status === 401) onDeleted();
      else setError(failure instanceof Error ? failure.message : 'Не удалось выполнить запрос.');
    } finally { setBusy(false); }
  }

  function update(path: string, method: string, success: string, body?: object) {
    return run(async () => {
      await accountRequest(path, method, body);
      onChanged();
      setOffset(0);
      setData(await accountRequest<PrivacyStatus>('privacy'));
    }, success);
  }

  function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    void run(async () => {
      await accountRequest('password', 'POST', Object.fromEntries(new FormData(form)));
      form.reset();
    }, 'Пароль изменён. Остальные сессии завершены.');
  }

  return <>
    {error ? <p className="message error" role="alert">{error}</p> : null}
    {notice ? <p role="status">{notice}</p> : null}
    <section className="account-note account-stack">
      <h3>Согласия и подтверждения</h3>
      {data ? <>
        {needsConsent ? <form className="account-stack legal-choices" onSubmit={(event) => {
          event.preventDefault();
          const checked = new FormData(event.currentTarget).has('consent');
          void update('legal/account/consent', 'POST', 'Согласие на обработку данных аккаунта предоставлено.',
            documentChoice(documents, 'consent', checked));
        }}>
          {!documents.length ? <LegalLoadStatus failed={failed} retry={retry} /> : null}
          <label><input name="consent" type="checkbox" required /> <span>Даю <a href="/consent" target="_blank" rel="noreferrer">согласие на обработку данных аккаунта</a>.</span></label>
          <button className="button primary" disabled={busy || !documents.length}>Предоставить согласие</button>
        </form> : null}
        {canWithdraw ? <div className="account-stack">
          <p>После отзыва новые аудиооперации и запись в кабинет будут недоступны. Вы сможете выгрузить данные и удалить аккаунт.</p>
          <button className="button secondary" disabled={busy} onClick={() => void update('legal/account', 'DELETE', 'Согласие аккаунта отозвано.')}>Отозвать согласие аккаунта</button>
        </div> : null}
        <p>Отзыв аудиосогласия прекращает действие всех выданных разрешений аккаунта. Для новой обработки подтвердите согласие на странице аудио.</p>
        <button className="button secondary" disabled={busy} onClick={() => void update('legal/audio', 'DELETE', 'Действующие разрешения на обработку аудио отозваны.')}>Отозвать разрешения на аудио</button>
        {data.consents.length ? <ul>
          {data.consents.map((item) => <li key={item.event_id}>
            {legalLinks.find(({ id }) => id === item.document_id)?.label} · редакция {item.version} · {actions[item.action]} · {dateLabel(item.created_at)}
          </li>)}
        </ul> : <p>Подтверждений пока нет.</p>}
        {offset > 0 || data.next_offset != null ? <nav className="account-actions" aria-label="Страницы согласий">
          <button className="button secondary" disabled={!offset || busy} onClick={() => setOffset(Math.max(0, offset - 50))}>Назад</button>
          <span>Страница {Math.floor(offset / 50) + 1}</span>
          <button className="button secondary" disabled={data.next_offset == null || busy}
            onClick={() => setOffset(data.next_offset ?? offset)}>Далее</button>
        </nav> : null}
      </> : error ? <button className="button secondary" onClick={() => { setError(''); setRevision((value) => value + 1); }}>Повторить загрузку</button>
        : <p role="status">Загружаем настройки…</p>}
    </section>
    <section className="account-note account-stack">
      <h3>Тексты транскрипций</h3>
      <p>Настройка действует на новые сохранения. Распознавание и скачивание результата доступны в обоих режимах. Ранее сохранённые тексты остаются в истории, пока вы их не удалите.</p>
      {data ? <div className="legal-choices">
        <label><input type="checkbox" checked={data.save_transcripts} disabled={busy || (!data.save_transcripts && data.missing.length > 0)}
          onChange={(event) => void update('privacy/transcripts', 'PATCH', 'Настройка сохранена.', { enabled: event.currentTarget.checked })} />
          Сохранять тексты в истории</label>
      </div> : null}
      <form className="account-stack legal-choices" onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        void update('privacy/transcripts', 'DELETE', 'Сохранённые тексты удалены.').then(() => form.reset());
      }}>
        <label><input type="checkbox" required /> Подтверждаю удаление всех сохранённых текстов из истории.</label>
        <button className="button secondary account-delete" disabled={busy}>Удалить сохранённые тексты</button>
      </form>
    </section>
    <section className="account-note account-stack">
      <h3>Выгрузка данных</h3>
      <p>JSON включает профиль, историю экспериментов, метрики, сохранённые транскрипции, заметки и согласия.</p>
      <a className="button secondary" href="/api/account/export" download="audiomask-data.json">Скачать мои данные</a>
    </section>
    <form className="account-note account-stack account-access" onSubmit={changePassword}>
      <h3>Смена пароля</h3>
      <label>Текущий пароль<input name="current_password" type="password" autoComplete="current-password" maxLength={256} required /></label>
      <label>Новый пароль<input name="new_password" type="password" autoComplete="new-password" minLength={12} maxLength={256} required /></label>
      <p className="small-note">Новый пароль от 12 символов. После смены остальные сессии завершатся.</p>
      <button className="button primary" disabled={busy}>Сменить пароль</button>
    </form>
    <form className="account-note account-stack account-access" onSubmit={(event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      void run(async () => {
        await accountRequest('profile', 'DELETE', { current_password: form.get('current_password'), confirmed: form.has('confirmed') });
        onDeleted();
      }, 'Аккаунт удалён.');
    }}>
      <h3>Удаление аккаунта</h3>
      <p>Профиль, история, метрики, транскрипции и заметки будут удалены из приложения. Все сессии завершатся. Сохранятся минимальные записи о согласиях и удалении без связи с профилем. Скачайте данные заранее, если они вам нужны.</p>
      <label>Пароль для удаления аккаунта<input name="current_password" type="password" autoComplete="current-password" maxLength={256} required /></label>
      <div className="legal-choices"><label><input name="confirmed" type="checkbox" required /> Подтверждаю удаление аккаунта и его данных</label></div>
      <button className="button secondary account-delete" disabled={busy}>Удалить аккаунт</button>
    </form>
  </>;
}



