import { useEffect, useState, type Dispatch, type FormEvent, type SetStateAction } from 'react';
import { accountRequest, AccountRequestError, type AccountNote, type AccountUser, type Dashboard, type Experiment } from '../adapters/httpAccount';
import { AccountPrivacy } from './AccountPrivacy';
import { AccountSecurity } from './AccountSecurity';
import { AccountExperiments, ExperimentDetails } from './AccountExperiments';
import { dateLabel } from './accountResults';
import { documentChoice, type DocumentId, type LegalDocument } from '../adapters/httpLegal';
import { AccountChoiceFields, LegalLoadStatus, useLegalDocuments } from '../components/LegalDocuments';

function accountChoices(documents: LegalDocument[], form: FormData) {
  return {
    consent: documentChoice(documents, 'consent', form.has('confirmConsent')),
    terms: documentChoice(documents, 'terms', form.has('confirmTerms')),
  };
}

const sections = ['Обзор', 'История экспериментов', 'Заметки', 'Настройки профиля', 'Конфиденциальность'] as const;
const pageSize = 20;
const message = (error: unknown) => error instanceof Error ? error.message : 'Не удалось выполнить запрос.';

export function AccountPage({ user, sessionError, onUser, retry }: {
  user: AccountUser | null | undefined;
  sessionError: string;
  onUser: Dispatch<SetStateAction<AccountUser | null | undefined>>;
  retry: () => void;
}) {
  return <section className="workspace-section account-page" aria-labelledby="account-heading">
    <div className="workspace-intro"><div><h1 id="account-heading">Личный кабинет</h1>
      <p className="intro-copy">История экспериментов, оценки качества, транскрибации и заметки.</p>
    </div></div>
    {user === undefined ? sessionError ? <div className="account-stack">
      <p role="alert" className="message error">{sessionError}</p>
      <button className="button secondary" onClick={retry}>Повторить</button>
    </div> : <p role="status">Проверяем сессию…</p>
      : user === null ? <AccountAccess onUser={onUser} />
        : <AccountWorkspace key={user.id} user={user} onUser={onUser} />}
  </section>;
}

function AccountAccess({ onUser }: { onUser: (value: AccountUser) => void }) {
  const [register, setRegister] = useState(false);
  const { documents, failed, retry } = useLegalDocuments(register);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loading) return;
    const form = new FormData(event.currentTarget);
    const credentials = { email: form.get('email'), password: form.get('password') };
    if (register && credentials.password !== form.get('repeatPassword')) {
      setError('Пароли не совпадают.');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const data = register ? {
        ...credentials,
        name: form.get('name'),
        ...accountChoices(documents, form),
      } : credentials;
      onUser(await accountRequest<AccountUser>(register ? 'register' : 'login', 'POST', data));
    }
    catch (failure) { setError(message(failure)); }
    finally { setLoading(false); }
  }

  return <div className="studio-frame workspace-content account-access">
    <h2>{register ? 'Регистрация' : 'Вход в аккаунт'}</h2>
    <p className="intro-copy">Войдите, чтобы сохранять результаты экспериментов. <a href="/process">Открыть обработку без входа</a></p>
    <form key={String(register)} className="account-stack" onSubmit={(event) => void submit(event)}>
      {register ? <label>Имя пользователя<input name="name" autoComplete="nickname" maxLength={80} required /></label> : null}
      <label>Электронная почта<input name="email" type="email" autoComplete="email" maxLength={254} required /></label>
      <label>Пароль<input name="password" type="password" autoComplete={register ? 'new-password' : 'current-password'}
        minLength={register ? 12 : 1} maxLength={256} required /></label>
      {register ? <>
        <label>Повторите пароль<input name="repeatPassword" type="password" autoComplete="new-password" minLength={12} maxLength={256} required /></label>
        <p className="small-note">Пароль от 12 символов.</p>
        {!documents.length ? <LegalLoadStatus failed={failed} retry={retry} /> : null}
        <AccountChoiceFields documents={documents} />
      </> : null}
      <div className="account-actions">
        <button className="button primary" disabled={loading || (register && !documents.length)}>{loading ? 'Отправляем…' : register ? 'Создать аккаунт' : 'Войти'}</button>
        <button type="button" className="text-button" disabled={loading} onClick={() => { setRegister(!register); setError(''); }}>
          {register ? 'Уже есть аккаунт' : 'Зарегистрироваться'}
        </button>
      </div>
      {error ? <p role="alert" className="message error">{error}</p> : null}
    </form>
  </div>;
}

function AccountWorkspace({ user, onUser }: { user: AccountUser; onUser: Dispatch<SetStateAction<AccountUser | null | undefined>> }) {
  const [section, setSection] = useState<typeof sections[number]>('Обзор');
  const [data, setData] = useState<Dashboard>();
  const [attempt, setAttempt] = useState(0);
  const [offset, setOffset] = useState(0);
  const [notesOffset, setNotesOffset] = useState(0);
  const [pageLoading, setPageLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  const history = section === 'История экспериментов';
  const overview = section === 'Обзор';
  const params = new URLSearchParams();
  if (offset) params.set('offset', String(offset));
  if (notesOffset) params.set('notes_offset', String(notesOffset));
  if (history) params.set('linked_notes', 'true');
  if (overview) params.set('summary', 'true');
  const path = params.size ? `dashboard?${params}` : 'dashboard';
  const [loadedPath, setLoadedPath] = useState('');
  const loading = pageLoading || (!loadError && path !== loadedPath);

  useEffect(() => {
    const controller = new AbortController();
    setPageLoading(true);
    void accountRequest<Dashboard>(path, 'GET', undefined, controller.signal).then((dashboard) => {
      if (controller.signal.aborted) return;
      if (history && offset > 0 && !dashboard.experiments.length) {
        setOffset(Math.max(0, offset - pageSize));
        return;
      }
      setData(dashboard);
      setLoadedPath(path);
      setLoadError('');
    }).catch((failure) => {
      if (controller.signal.aborted) return;
      if (failure instanceof AccountRequestError && failure.status === 401) onUser(null);
      else setLoadError(message(failure));
    }).finally(() => { if (!controller.signal.aborted) setPageLoading(false); });
    return () => controller.abort();
  }, [attempt, history, offset, onUser, path]);

  async function mutate(path: string, method: string, body?: object) {
    if (busy || ((loading || loadError) && path !== 'profile')) return false;
    setBusy(true);
    setActionError('');
    setNotice('');
    try {
      if (path === 'profile') {
        const updated = await accountRequest<AccountUser>(path, method, body);
        onUser((current) => current === user ? updated : current);
      } else {
        await accountRequest(path, method, body);
        setLoadError('');
        if (method === 'DELETE' && path.startsWith('experiments/') && data?.experiments.length === 1) setOffset(Math.max(0, offset - pageSize));
        if (method === 'DELETE' && path.startsWith('notes/') && data?.notes.length === 1) setNotesOffset(Math.max(0, notesOffset - pageSize));
        setPageLoading(true);
        setAttempt((value) => value + 1);
      }
      setNotice(method === 'DELETE' ? 'Запись удалена.' : 'Изменения сохранены.');
      return true;
    } catch (failure) {
      if (failure instanceof AccountRequestError && failure.status === 401) onUser(null);
      else setActionError(message(failure));
      return false;
    } finally { setBusy(false); }
  }

  const notesPage = section === 'Заметки';
  const page = notesPage ? notesOffset : offset;
  const next = notesPage ? data?.next_notes_offset : data?.next_offset;
  const setPage = notesPage ? setNotesOffset : setOffset;
  const paged = notesPage || history;
  const retryResults = () => { setLoadError(''); setPageLoading(true); setAttempt((value) => value + 1); };

  return <div className="studio-frame">
    <div className="studio-topline"><span>{user.name}</span></div>
    {section !== 'Конфиденциальность' ? <AccountDocumentUpdate /> : null}
    <nav className="account-sections" aria-label="Разделы личного кабинета">
      {sections.map((label) => <button type="button" key={label} className={`button ${section === label ? 'primary' : 'secondary'}`}
        aria-pressed={section === label} onClick={() => { setSection(label); if (label === 'Обзор') setOffset(0); setNotice(''); setActionError(''); }}>{label}</button>)}
    </nav>
    <div className="workspace-content account-stack">
      <h2>{section}</h2>
      {actionError ? <p className="message error" role="alert">{actionError}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      {section === 'Конфиденциальность' ? <AccountPrivacy onDeleted={() => onUser(null)}
        onChanged={() => setAttempt((value) => value + 1)} /> : section === 'Настройки профиля' ? <>
        <form className="account-note account-stack account-access" onSubmit={(event) => {
          event.preventDefault();
          void mutate('profile', 'PATCH', Object.fromEntries(new FormData(event.currentTarget)));
        }}>
          <h3>Основные данные профиля</h3>
          <label>Имя пользователя<input key={user.name} name="name" defaultValue={user.name} maxLength={80} required /></label>
          <label>Электронная почта<input value={user.email} readOnly /></label>
          <button className="button primary" disabled={busy}>Сохранить профиль</button>
        </form>
        <AccountSecurity onSessionEnd={() => onUser((current) => current?.id === user.id ? null : current)} />
      </> : <>
        {loadError ? <>
          <p className="message error" role="alert">{loadError}</p>
          <button className="button secondary" onClick={retryResults}>Повторить</button>
        </> : null}
        {history && data ? <AccountExperiments data={data} updating={busy || loading || Boolean(loadError)}
          onDelete={(id) => mutate(`experiments/${id}`, 'DELETE')} />
          : loadError ? null : !data ? <p role="status">Загружаем результаты…</p>
            : overview ? <Overview experiments={data.experiments} summary={data.summary} />
              : <Notes notes={data.notes} experiments={data.experiments} busy={busy || loading} mutate={mutate}
                previousExperiments={offset > 0 ? () => setOffset(Math.max(0, offset - pageSize)) : undefined}
                nextExperiments={data.next_offset !== undefined ? () => setOffset(data.next_offset ?? offset) : undefined} />}
      </>}
      {paged && data && loading ? <p role="status">Загружаем страницу…</p> : null}
      {paged && !loadError && (page > 0 || next !== undefined) ? <nav className="account-actions" aria-label="Страницы результатов">
        <button className="button secondary" disabled={!page || busy || loading} onClick={() => setPage(Math.max(0, page - pageSize))}>Назад</button>
        <span>Страница {Math.floor(page / pageSize) + 1}</span>
        <button className="button secondary" disabled={next === undefined || busy || loading} onClick={() => setPage(next ?? page)}>Далее</button>
      </nav> : null}
    </div>
  </div>;
}

function AccountDocumentUpdate() {
  const [missing, setMissing] = useState<DocumentId[]>();
  const [statusError, setStatusError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void accountRequest<{ missing: DocumentId[] }>('legal/account', 'GET', undefined, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          if (!Array.isArray(result.missing)) throw new Error('Не удалось проверить редакции документов.');
          setMissing(result.missing);
        }
      }).catch((error) => { if (!controller.signal.aborted) setStatusError(message(error)); });
    return () => controller.abort();
  }, [attempt]);

  if (statusError) return <div className="workspace-content">
    <p role="alert">{statusError}</p>
    <button className="text-button" type="button" onClick={() => { setStatusError(''); setAttempt((value) => value + 1); }}>Проверить документы снова</button>
  </div>;
  return missing?.length ? <AccountDocumentForm onAccepted={() => setMissing([])} /> : null;
}

function AccountDocumentForm({ onAccepted }: { onAccepted: () => void }) {
  const { documents, failed, retry } = useLegalDocuments();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      await accountRequest('legal/account', 'POST', accountChoices(documents, form));
      onAccepted();
    } catch (failure) {
      setError(message(failure));
    } finally {
      setBusy(false);
    }
  }

  return <form className="workspace-content account-stack" onSubmit={(event) => void submit(event)}>
    <p>Для новых аудиоопераций из кабинета подтвердите актуальные документы.</p>
    {!documents.length ? <LegalLoadStatus failed={failed} retry={retry} /> : null}
    <AccountChoiceFields documents={documents} />
    <button className="button primary" disabled={busy || !documents.length}>Сохранить подтверждения</button>
    {error ? <p role="alert">{error}</p> : null}
  </form>;
}

function Overview({ experiments, summary }: { experiments: Experiment[]; summary?: Dashboard['summary'] }) {
  const processed = summary?.processed ?? experiments.filter((item) => item.status === 'completed').length;
  const tests = summary?.tests ?? experiments.filter((item) => item.status === 'test').length;
  const assessments = summary?.assessments ?? experiments.reduce((total, item) => total + Object.values(item.quality).filter((pair) =>
    Object.values(pair).some((score) => score.status === 'success')).length, 0);
  const transcripts = summary?.transcripts ?? experiments.reduce((total, item) => total + item.transcripts.length, 0);
  return <>
    <dl className="account-stats">
      <div><dt>Обработанные записи</dt><dd>{processed}</dd>{tests ? <small>Тестовых обработок: {tests}</small> : null}</div>
      <div><dt>Оценённые пары</dt><dd>{assessments}</dd></div>
      <div><dt>Транскрибации</dt><dd>{transcripts}</dd></div>
    </dl>
    <h3>Последние эксперименты</h3>
    {experiments.length ? experiments.slice(0, 5).map((item) => <ExperimentDetails key={item.id} experiment={item} />)
      : <p>Экспериментов пока нет. <a href="/process">Перейти к обработке</a></p>}
  </>;
}

type Mutate = (path: string, method: string, body?: object) => Promise<boolean>;

function Notes({ notes, experiments, busy, mutate, previousExperiments, nextExperiments }: {
  notes: AccountNote[]; experiments: Experiment[]; busy: boolean; mutate: Mutate;
  previousExperiments?: () => void; nextExperiments?: () => void;
}) {
  const [draft, setDraft] = useState<AccountNote | null>();
  const [deleting, setDeleting] = useState<string>();
  const [linked, setLinked] = useState<{ id: string; label: string }>();
  const names = new Map(experiments.map((item) => [item.id, item.filename]));

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    if (await mutate(draft ? `notes/${draft.id}` : 'notes', draft ? 'PATCH' : 'POST', {
      text: form.get('text'), experiment_id: form.get('experiment') || null,
    })) setDraft(undefined);
  }

  return <>
    {draft === undefined ? <button className="button primary" onClick={() => { setLinked(undefined); setDraft(null); }}>Новая заметка</button>
      : <form className="account-stack account-note" key={draft?.id ?? 'new'} onSubmit={(event) => void save(event)}>
        <label>Эксперимент<select name="experiment" value={linked?.id ?? ''} onChange={(event) => {
          const option = event.currentTarget.selectedOptions[0];
          setLinked(option?.value ? { id: option.value, label: option.label } : undefined);
        }}>
          <option value="">Самостоятельная заметка</option>
          {linked && !names.has(linked.id) ? <option value={linked.id}>{linked.label}</option> : null}
          {experiments.map((item) => <option key={item.id} value={item.id}>{item.filename} · {dateLabel(item.created_at)}</option>)}
        </select></label>
        {previousExperiments || nextExperiments ? <div className="account-actions" aria-label="Страницы выбора эксперимента">
          <button type="button" className="text-button" disabled={busy || !previousExperiments} onClick={previousExperiments}>Предыдущие эксперименты</button>
          <button type="button" className="text-button" disabled={busy || !nextExperiments} onClick={nextExperiments}>Следующие эксперименты</button>
        </div> : null}
        <label>Текст заметки<textarea name="text" rows={5} defaultValue={draft?.text ?? ''} maxLength={10000} required /></label>
        <div className="account-actions">
          <button className="button primary" disabled={busy}>Сохранить заметку</button>
          <button type="button" className="text-button" onClick={() => setDraft(undefined)}>Отмена</button>
        </div>
      </form>}
    {!notes.length ? <p>Заметок пока нет.</p> : notes.map((note) => <article key={note.id} className="account-note account-stack">
      <h3>{(note.experiment_id && names.get(note.experiment_id)) || 'Самостоятельная заметка'}</h3>
      <p className="account-prewrap">{note.text}</p>
      <p className="small-note">Создана {dateLabel(note.created_at)} · Изменена {dateLabel(note.updated_at)}</p>
      <div className="account-actions">
        {deleting === note.id ? <>
          <span>Удалить эту заметку?</span>
          <button className="button secondary account-delete" disabled={busy} onClick={() => void mutate(`notes/${note.id}`, 'DELETE').then((ok) => {
            if (ok) { setDeleting(undefined); if (draft?.id === note.id) setDraft(undefined); }
          })}>Подтвердить удаление</button>
          <button className="text-button" onClick={() => setDeleting(undefined)}>Отмена</button>
        </> : <>
          <button className="text-button" onClick={() => {
            setLinked(note.experiment_id ? { id: note.experiment_id, label: names.get(note.experiment_id) ?? 'Связанный эксперимент' } : undefined);
            setDraft(note);
          }}>Редактировать</button>
          <button className="text-button account-delete" onClick={() => setDeleting(note.id)}>Удалить</button>
        </>}
      </div>
    </article>)}
  </>;
}




