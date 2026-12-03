import { useState, type FormEvent } from 'react';
import { accountRequest, AccountRequestError } from '../adapters/httpAccount';

export function AccountSecurity({ onSessionEnd }: { onSessionEnd: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>, deleting: boolean) {
    event.preventDefault();
    if (busy) return;

    const form = event.currentTarget;
    const fields = new FormData(form);
    const current_password = fields.get('current_password');
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (deleting) {
        await accountRequest('profile', 'DELETE', { current_password, confirmed: fields.has('confirmed') });
        onSessionEnd();
      } else {
        await accountRequest('password', 'POST', { current_password, new_password: fields.get('new_password') });
        form.reset();
        setNotice('Пароль изменён. Остальные сессии завершены.');
      }
    } catch (failure) {
      if (failure instanceof AccountRequestError && failure.status === 401) onSessionEnd();
      else setError(failure instanceof Error ? failure.message : 'Не удалось выполнить запрос.');
    } finally {
      setBusy(false);
    }
  }

  return <>
    {error ? <p className="message error" role="alert">{error}</p> : null}
    {notice ? <p role="status">{notice}</p> : null}
    <form className="account-note account-stack account-access" onSubmit={(event) => void submit(event, false)}>
      <h3>Безопасность аккаунта</h3>
      <label>Текущий пароль<input name="current_password" type="password" autoComplete="current-password" maxLength={256} required /></label>
      <label>Новый пароль<input name="new_password" type="password" autoComplete="new-password" minLength={12} maxLength={256} required /></label>
      <p className="small-note">Новый пароль от 12 символов. После смены остальные сессии завершатся.</p>
      <button className="button primary" disabled={busy}>Сменить пароль</button>
    </form>
    <form className="account-note account-stack account-access account-danger-zone" onSubmit={(event) => void submit(event, true)}>
      <h3>Удаление аккаунта</h3>
      <p>Профиль, история, метрики, транскрипции и заметки будут удалены из приложения. Все сессии завершатся. Сохранятся минимальные записи о согласиях и удалении без связи с профилем.</p>
      <label>Пароль для удаления аккаунта<input name="current_password" type="password" autoComplete="current-password" maxLength={256} required /></label>
      <div className="legal-choices"><label><input name="confirmed" type="checkbox" required /> Подтверждаю удаление аккаунта и его данных</label></div>
      <button className="button secondary account-delete" disabled={busy}>Удалить аккаунт</button>
    </form>
  </>;
}
