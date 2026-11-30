import { useEffect, useState, type FormEvent } from 'react';
import { accountRequest, AccountRequestError, type AccountNote, type AccountUser, type Dashboard, type Experiment } from '../adapters/httpAccount';
import { AccountExperiments, ExperimentDetails } from './AccountExperiments';
import { dateLabel } from './accountResults';

const sections = ['Обзор', 'История обработок', 'Таблица результатов', 'Заметки', 'Настройки профиля'] as const;
const message = (error: unknown) => error instanceof Error ? error.message : 'Не удалось выполнить запрос.';

export function AccountPage({ user, sessionError, onUser, retry }: {
  user: AccountUser | null | undefined;
  sessionError: string;
  onUser: (user: AccountUser | null) => void;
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
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (loading) return;
    const data = Object.fromEntries(new FormData(event.currentTarget));
    setLoading(true);
    setError('');
    try { onUser(await accountRequest<AccountUser>(register ? 'register' : 'login', 'POST', data)); }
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
      {register ? <p className="small-note">Пароль от 12 символов.</p> : null}
      <div className="account-actions">
        <button className="button primary" disabled={loading}>{loading ? 'Отправляем…' : register ? 'Создать аккаунт' : 'Войти'}</button>
        <button type="button" className="text-button" disabled={loading} onClick={() => { setRegister(!register); setError(''); }}>
          {register ? 'Уже есть аккаунт' : 'Зарегистрироваться'}
        </button>
      </div>
      {error ? <p role="alert" className="message error">{error}</p> : null}
    </form>
  </div>;
}

function AccountWorkspace({ user, onUser }: { user: AccountUser; onUser: (value: AccountUser | null) => void }) {
  const [section, setSection] = useState<typeof sections[number]>('Обзор');
  const [data, setData] = useState<Dashboard>();
  const [attempt, setAttempt] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void accountRequest<Dashboard>('dashboard', 'GET', undefined, controller.signal).then((dashboard) => {
      if (!controller.signal.aborted) { setData(dashboard); setLoadError(''); }
    }).catch((failure) => {
      if (controller.signal.aborted) return;
      if (failure instanceof AccountRequestError && failure.status === 401) onUser(null);
      else setLoadError(message(failure));
    });
    return () => controller.abort();
  }, [attempt, onUser]);

  async function mutate(path: string, method: string, body?: object) {
    if (busy) return false;
    setBusy(true);
    setActionError('');
    setNotice('');
    try {
      if (path === 'profile') {
        onUser(await accountRequest<AccountUser>(path, method, body));
      } else {
        await accountRequest(path, method, body);
        if (path === 'logout') onUser(null);
        else {
          setLoadError('');
          setAttempt((value) => value + 1);
        }
      }
      setNotice(method === 'DELETE' ? 'Запись удалена.' : 'Изменения сохранены.');
      return true;
    } catch (failure) {
      if (failure instanceof AccountRequestError && failure.status === 401) onUser(null);
      else setActionError(message(failure));
      return false;
    } finally { setBusy(false); }
  }

  return <div className="studio-frame">
    <div className="studio-topline"><span>{user.name}</span>
      <button className="text-button" disabled={busy} onClick={() => void mutate('logout', 'POST')}>Выйти</button>
    </div>
    <nav className="account-sections" aria-label="Разделы личного кабинета">
      {sections.map((label) => <button type="button" key={label} className={`button ${section === label ? 'primary' : 'secondary'}`}
        aria-pressed={section === label} onClick={() => { setSection(label); setNotice(''); setActionError(''); }}>{label}</button>)}
    </nav>
    <div className="workspace-content account-stack">
      <h2>{section}</h2>
      {actionError ? <p className="message error" role="alert">{actionError}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      {section === 'Настройки профиля' ? <form className="account-stack account-access" onSubmit={(event) => {
        event.preventDefault();
        void mutate('profile', 'PATCH', Object.fromEntries(new FormData(event.currentTarget)));
      }}>
        <label>Имя пользователя<input key={user.name} name="name" defaultValue={user.name} maxLength={80} required /></label>
        <label>Электронная почта<input value={user.email} readOnly /></label>
        <button className="button primary" disabled={busy}>Сохранить профиль</button>
      </form> : loadError ? <>
        <p className="message error" role="alert">{loadError}</p>
        <button className="button secondary" onClick={() => { setLoadError(''); setAttempt((value) => value + 1); }}>Повторить</button>
      </> : !data ? <p role="status">Загружаем результаты…</p> : section === 'Обзор' ? <Overview experiments={data.experiments} />
        : section === 'Заметки' ? <Notes notes={data.notes} experiments={data.experiments} busy={busy} mutate={mutate} />
          : <AccountExperiments key={section} data={data} table={section === 'Таблица результатов'}
            onDelete={(id) => void mutate(`experiments/${id}`, 'DELETE')} />}
    </div>
  </div>;
}

function Overview({ experiments }: { experiments: Experiment[] }) {
  const processed = experiments.filter((item) => item.status === 'completed').length;
  const tests = experiments.filter((item) => item.status === 'test').length;
  const assessments = experiments.reduce((total, item) => total + Object.values(item.quality).filter((pair) =>
    Object.values(pair).some((score) => score.status === 'success')).length, 0);
  const transcripts = experiments.reduce((total, item) => total + item.transcripts.length, 0);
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

function Notes({ notes, experiments, busy, mutate }: {
  notes: AccountNote[]; experiments: Experiment[]; busy: boolean; mutate: Mutate;
}) {
  const [draft, setDraft] = useState<AccountNote | null>();
  const [deleting, setDeleting] = useState<string>();
  const names = new Map(experiments.map((item) => [item.id, item.filename]));

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    if (await mutate(draft ? `notes/${draft.id}` : 'notes', draft ? 'PATCH' : 'POST', {
      text: form.get('text'), experiment_id: form.get('experiment') || null,
    })) setDraft(undefined);
  }

  return <>
    {draft === undefined ? <button className="button primary" onClick={() => setDraft(null)}>Новая заметка</button>
      : <form className="account-stack account-note" key={draft?.id ?? 'new'} onSubmit={(event) => void save(event)}>
        <label>Эксперимент<select name="experiment" defaultValue={draft?.experiment_id ?? ''}>
          <option value="">Самостоятельная заметка</option>
          {experiments.map((item) => <option key={item.id} value={item.id}>{item.filename} · {dateLabel(item.created_at)}</option>)}
        </select></label>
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
          <button className="text-button" onClick={() => setDraft(note)}>Редактировать</button>
          <button className="text-button account-delete" onClick={() => setDeleting(note.id)}>Удалить</button>
        </>}
      </div>
    </article>)}
  </>;
}

