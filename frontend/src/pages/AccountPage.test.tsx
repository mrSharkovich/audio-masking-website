import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { it, expect, vi } from 'vitest';
import { App } from '../App';
import { AccountExperiments } from './AccountExperiments';
import { AccountPrivacy } from './AccountPrivacy';
import type { Dashboard, Experiment } from '../adapters/httpAccount';
import { exportResults, resultRows } from './accountResults';

function readExport(index = 0) {
  const blob = vi.mocked(URL.createObjectURL).mock.calls[index]?.[0];
  if (!(blob instanceof Blob)) throw new Error('Экспорт не создал Blob');
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsText(blob);
  });
}

const researcher = { id: 1, name: 'Исследователь', email: 'account@example.test' };
const sample: Experiment = {
  id: 'e1', filename: 'Запись.wav', format: 'wav', duration: 5, created_at: '2026-01-03T00:00:00+00:00',
  status: 'test', mode: 'one-sided', selected_matrix: 64, applied_matrix: 16,
  quality: { masked: { PESQ: { status: 'success', value: 4 }, ViSQOL: { status: 'unavailable', message: 'Недоступно' },
    ViSQOL_LATTICE: { status: 'error', message: 'Ошибка' } } },
  transcripts: [{ recording: 'original', model: 'gigaam-multi', language: 'ru', text: 'Тест' }],
};
const note = {
  id: 'n1', experiment_id: sample.id, text: 'Наблюдение', created_at: sample.created_at, updated_at: sample.created_at,
};

it('protects account sections and updates navigation on login and logout', async () => {
  window.history.replaceState({}, '', '/account');
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (url === '/api/account/session') return Response.json(null);
    if (url === '/api/account/login') return Response.json(researcher);
    if (url === '/api/account/legal/account') return Response.json({ missing: [] });
    if (url === '/api/account/logout') return new Response(null, { status: 204 });
    return Response.json({ experiments: [], notes: [] });
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('heading', { name: 'Вход в аккаунт' });
  expect(fetcher.mock.calls.map(([path]) => path)).toEqual(['/api/account/session']);
  expect(screen.queryByRole('button', { name: 'Выйти' })).not.toBeInTheDocument();
  await user.type(screen.getByLabelText('Электронная почта'), researcher.email);
  await user.type(screen.getByLabelText('Пароль'), 'synthetic-password');
  await user.click(screen.getByRole('button', { name: 'Войти' }));
  expect(await screen.findByText('Экспериментов пока нет.', { exact: false })).toBeVisible();
  expect(screen.getByRole('link', { name: /Личный кабинет.*Исследователь/ })).toBeVisible();
  const header = within(screen.getByRole('banner'));
  const main = within(screen.getByRole('main'));
  const navigation = within(header.getByRole('navigation', { name: 'Основная навигация' }));
  const logout = header.getByRole('button', { name: 'Выйти' });
  expect(logout).toBeVisible();
  expect(main.queryByRole('button', { name: 'Выйти' })).not.toBeInTheDocument();

  for (const page of ['Главная', 'Как это работает', 'О проекте']) {
    await user.click(navigation.getByRole('link', { name: page }));
    expect(header.getByRole('button', { name: 'Выйти' })).toBe(logout);
  }
  await user.click(within(screen.getByRole('contentinfo')).getByRole('link', { name: 'Пользовательское соглашение' }));
  expect(header.getByRole('button', { name: 'Выйти' })).toBe(logout);
  await user.click(navigation.getByRole('link', { name: 'Обработка' }));
  expect(header.getByRole('button', { name: 'Выйти' })).toBe(logout);
  await user.click(logout);
  await waitFor(() => expect(logout).not.toBeInTheDocument());
  const requests = fetcher.mock.calls.filter(([url]) => url === '/api/account/logout');
  expect(requests).toHaveLength(1);
  expect(requests[0][1]?.method).toBe('POST');
  expect(window.location.pathname).toBe('/process');
  expect(screen.getByLabelText('Аудиофайл')).toBeInTheDocument();
  await user.click(navigation.getByRole('link', { name: /^Личный кабинет$/ }));
  expect(await screen.findByRole('heading', { name: 'Вход в аккаунт' })).toBeVisible();
});

it('keeps the session visible after a logout error and clears it when the session has expired', async () => {
  window.history.replaceState({}, '', '/');
  const logoutResponses = [
    Response.json({ detail: 'Не удалось завершить сессию.' }, { status: 503 }),
    Response.json({ detail: 'Сессия истекла.' }, { status: 401 }),
  ];
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url) =>
    url === '/api/account/logout' ? logoutResponses.shift()! : Response.json(researcher),
  ));
  const user = userEvent.setup();
  render(<App />);
  const logout = await screen.findByRole('button', { name: 'Выйти' });
  await user.click(logout);
  expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось завершить сессию.');
  expect(logout).toBeEnabled();

  await user.click(logout);
  await waitFor(() => expect(logout).not.toBeInTheDocument());
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('groups three pairs in one row, discloses results independently of selection and compares like metrics', async () => {
  window.history.replaceState({}, '', '/account');
  const complete: Experiment = { ...sample, quality: { ...sample.quality,
    demasked: {
      PESQ: { status: 'success', value: 3.2 },
      ViSQOL: { status: 'unavailable', message: 'Недоступно' },
      ViSQOL_LATTICE: { status: 'empty', message: 'Расчёт не выполнялся' },
    },
    masked_demasked: { ...sample.quality.masked!, ViSQOL: { status: 'success', value: 4.5 } },
  } };
  const second = { ...sample, id: 'e2', filename: 'Вторая.wav' };
  const data: Dashboard = {
    experiments: [complete, second, { ...sample, id: 'e3', filename: 'Третья.wav', quality: {}, transcripts: [] }],
    notes: [note, { ...note, id: 'standalone', experiment_id: null, text: 'Самостоятельный текст' }],
  };
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url) => Response.json(
    url === '/api/account/session' ? researcher : url === '/api/account/legal/account' ? { missing: [] }
      : String(url).includes('/experiments/selection?') ? { experiments: [complete, second], notes: [note] } : data,
  )));
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'История экспериментов' }));
  expect(screen.queryByRole('button', { name: 'История обработок' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Таблица результатов' })).not.toBeInTheDocument();
  const table = await screen.findByRole('table', { name: 'История экспериментов' });
  expect(within(table).getAllByRole('row')).toHaveLength(4);
  expect(within(table).getByText('Оценено пар: 3', { exact: false })).toBeVisible();
  expect(screen.queryByRole('table', { name: /Оценки качества/ })).not.toBeInTheDocument();
  const checkbox = within(table).getByRole('checkbox', { name: /Запись.wav/ });
  await user.click(checkbox);
  expect(screen.queryByRole('table', { name: /Оценки качества/ })).not.toBeInTheDocument();
  const disclosure = within(table).getByRole('button', { name: /Раскрыть эксперимент Запись.wav/ });
  expect(disclosure).toHaveAttribute('aria-expanded', 'false');
  expect(disclosure).toHaveClass('account-disclosure');
  expect(disclosure).toBeEmptyDOMElement();
  await user.tab();
  expect(disclosure).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(disclosure).toHaveAttribute('aria-expanded', 'true');
  expect(disclosure).toHaveFocus();
  const nested = screen.getByRole('table', { name: 'Оценки качества: Запись.wav' });
  expect(within(nested).getAllByRole('row')).toHaveLength(4);
  const metricCells = (pair: string) => within(within(nested).getByRole('row', { name: new RegExp(pair) }))
    .getAllByRole('cell').map((cell) => cell.textContent);
  expect(metricCells('Оригинал — маскированная')).toEqual(['4', 'Недоступно', 'Ошибка расчёта']);
  expect(metricCells('Оригинал — демаскированная')).toEqual(['3,2', 'Недоступно', '—']);
  expect(metricCells('Маскированная — демаскированная')).toEqual(['4', '4,5', 'Ошибка расчёта']);
  expect(screen.getByText('Наблюдение')).toBeVisible();
  expect(screen.queryByText('Самостоятельный текст')).not.toBeInTheDocument();
  expect(screen.getByText(/GigaAM-Multilingual CTC 220M · Русский/)).toBeVisible();
  expect(screen.getByRole('button', { name: /Сохранить транскрипцию TXT/ })).toBeEnabled();
  expect(within(table).getByRole('button', { name: /Свернуть эксперимент Запись.wav/ })).toBe(disclosure);
  await user.keyboard(' ');
  expect(disclosure).toHaveAttribute('aria-expanded', 'false');
  expect(nested).not.toBeInTheDocument();
  expect(checkbox).toBeChecked();
  await user.selectOptions(screen.getByLabelText('Пара сравнения'), 'masked');
  expect(within(table).getAllByRole('row')).toHaveLength(3);
  await user.selectOptions(screen.getByLabelText('Рассчитанная метрика'), 'ViSQOL');
  expect(screen.queryByRole('checkbox', { name: /Запись.wav/ })).not.toBeInTheDocument();
  expect(screen.getByText('По заданным параметрам ничего не найдено.')).toBeVisible();
  await user.selectOptions(screen.getByLabelText('Пара сравнения'), '');
  expect(within(screen.getByRole('table', { name: 'История экспериментов' })).getAllByRole('row')).toHaveLength(2);
  await user.selectOptions(screen.getByLabelText('Рассчитанная метрика'), '');
  await user.selectOptions(screen.getByLabelText('Пара сравнения'), 'masked');
  await user.click(within(screen.getByRole('table', { name: 'История экспериментов' })).getByRole('checkbox', { name: /Вторая.wav/ }));
  await user.click(screen.getByRole('button', { name: 'Сравнить выбранные' }));
  const comparison = await screen.findByRole('table', { name: 'Сравнение экспериментов' });
  expect(within(comparison).queryByText(/Третья.wav/)).not.toBeInTheDocument();
  const pesq = within(comparison).getByText('PESQ').closest('tr')!;
  expect(within(pesq).getAllByText('4')).toHaveLength(2);
  expect(within(comparison).getAllByText('Недоступно')).toHaveLength(2);
});

it('exports distinct comparisons and escapes Markdown note cells', () => {
  const rows = resultRows([sample], [{ ...note, text: 'Текст | <имя>' }]);
  expect(rows.map((row) => row.cells[7])).toEqual([4, 'Нет данных', 'Нет данных']);
  expect(exportResults(rows, 'csv')).toContain('Маскированная — демаскированная');
  expect(exportResults(rows, 'md')).toContain('&lt;имя&gt;');
  expect(exportResults(rows, 'csv')).toContain('GigaAM-Multilingual CTC 220M · Русский: Тест');
  expect(exportResults(rows, 'md')).toContain('GigaAM-Multilingual CTC 220M · Русский: Тест');
});


it('requires explicit preference saving, retries failures and reloads the stored value', async () => {
  window.history.replaceState({}, '', '/account');
  let enabled = false;
  let saveAttempts = 0;
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (url === '/api/account/session') return Response.json(researcher);
    if (url === '/api/account/legal/account') return Response.json({ missing: [] });
    if (url === '/api/account/privacy') return Response.json({
      missing: [], save_transcripts: enabled,
      account_consent: { status: 'active', at: sample.created_at, history: [
        { event_id: 'accepted', version: 2, action: 'consented', created_at: sample.created_at },
      ] },
      audio_consent: { status: 'active', at: sample.created_at },
    });
    if (url === '/api/account/privacy/transcripts' && init?.method === 'PATCH') {
      const payload = JSON.parse(String(init.body));
      expect(payload).toEqual({ enabled: true });
      if (++saveAttempts === 1) return Response.json({ detail: 'Не удалось сохранить настройку.' }, { status: 503 });
      enabled = payload.enabled;
      return new Response(null, { status: 204 });
    }
    return Response.json({ experiments: [], notes: [] });
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  const view = render(<App />);
  const openPrivacy = async () => user.click(await screen.findByRole('button', { name: 'Конфиденциальность' }));
  await openPrivacy();
  await user.click(await screen.findByText('Последние события'));
  expect(await screen.findByText(/редакция 2.*Дано согласие/i)).toBeVisible();
  expect(document.querySelector('a[href="/api/account/export"]')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Сменить пароль' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Удалить аккаунт' })).not.toBeInTheDocument();

  const settings = screen.getByRole('region', { name: 'Сохранение транскрипций в истории' });
  const deletion = screen.getByRole('region', { name: 'Удаление сохранённых транскрипций' });
  const preference = within(settings).getByRole('checkbox', { name: 'Сохранять тексты в истории' });
  const save = within(settings).getByRole('button', { name: 'Сохранить настройки' });
  expect(within(deletion).queryByRole('checkbox')).not.toBeInTheDocument();
  expect(within(deletion).getByRole('button', { name: 'Удалить сохранённые тексты' })).toBeVisible();
  expect(within(settings).queryByRole('button', { name: /Удалить/ })).not.toBeInTheDocument();
  await waitFor(() => expect(preference).toBeEnabled());
  expect(preference).not.toBeChecked();
  expect(save).toBeDisabled();
  await user.click(preference);
  expect(screen.getByText('Есть несохранённые изменения')).toBeVisible();
  expect(saveAttempts).toBe(0);
  expect(screen.queryByText('Настройки сохранены')).not.toBeInTheDocument();
  await user.click(save);
  expect(await screen.findByRole('alert')).toHaveTextContent('Не удалось сохранить настройку.');
  expect(preference).toBeChecked();
  expect(screen.getByText('Есть несохранённые изменения')).toBeVisible();
  expect(screen.queryByText('Настройки сохранены')).not.toBeInTheDocument();
  expect(save).toBeEnabled();
  await user.click(save);
  expect(await screen.findByText('Настройки сохранены')).toBeVisible();
  expect(screen.queryByText('Есть несохранённые изменения')).not.toBeInTheDocument();
  expect(save).toBeDisabled();
  expect(saveAttempts).toBe(2);

  view.unmount();
  render(<App />);
  await openPrivacy();
  expect(await screen.findByRole('checkbox', { name: 'Сохранять тексты в истории' })).toBeChecked();
  expect(screen.getByRole('button', { name: 'Сохранить настройки' })).toBeDisabled();
});

it('keeps saved texts when disabling future saves and confirms, cancels and retries deletion separately', async () => {
  let enabled = true;
  let deleteAttempts = 0;
  let texts = [...sample.transcripts];
  const onChanged = vi.fn();
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (url === '/api/account/privacy') return Response.json({
      missing: [], save_transcripts: enabled, account_consent: { status: 'active', at: null },
      audio_consent: { status: 'active', at: null },
    });
    if (url === '/api/account/privacy/transcripts' && init?.method === 'PATCH') {
      expect(JSON.parse(String(init.body))).toEqual({ enabled: false });
      enabled = false;
      return new Response(null, { status: 204 });
    }
    if (url === '/api/account/privacy/transcripts' && init?.method === 'DELETE') {
      if (++deleteAttempts === 1) return Response.json({ detail: 'Не удалось удалить тексты.' }, { status: 503 });
      texts = [];
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  render(<AccountPrivacy onDeleted={vi.fn()} onChanged={onChanged} />);
  const settings = within(screen.getByRole('region', { name: 'Сохранение транскрипций в истории' }));
  const deletion = within(screen.getByRole('region', { name: 'Удаление сохранённых транскрипций' }));
  const preference = await settings.findByRole('checkbox', { name: 'Сохранять тексты в истории' });
  await user.click(preference);
  expect(enabled).toBe(true);
  await user.click(settings.getByRole('button', { name: 'Сохранить настройки' }));
  expect(await settings.findByText('Настройки сохранены')).toBeVisible();
  expect(enabled).toBe(false);
  expect(texts).toEqual(sample.transcripts);
  expect(fetcher.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);

  const remove = deletion.getByRole('button', { name: 'Удалить сохранённые тексты' });
  const confirm = () => deletion.getByRole('button', { name: 'Подтвердить удаление текстов' });
  expect(remove).toHaveAttribute('aria-expanded', 'false');
  await user.click(remove);
  expect(remove).toHaveAttribute('aria-expanded', 'true');
  expect(confirm()).toBeEnabled();
  expect(deleteAttempts).toBe(0);
  await user.click(deletion.getByRole('button', { name: 'Отмена' }));
  expect(remove).toHaveFocus();
  expect(remove).toHaveAttribute('aria-expanded', 'false');
  expect(deletion.queryByRole('button', { name: 'Подтвердить удаление текстов' })).not.toBeInTheDocument();
  expect(deleteAttempts).toBe(0);
  await user.click(remove);
  await user.click(confirm());
  expect(await deletion.findByRole('alert')).toHaveTextContent('Не удалось удалить тексты.');
  expect(texts).toEqual(sample.transcripts);
  expect(onChanged).not.toHaveBeenCalled();
  expect(confirm()).toBeEnabled();
  await user.click(confirm());
  expect(await deletion.findByText('Сохранённые тексты удалены.')).toBeVisible();
  expect(remove).toHaveAttribute('aria-expanded', 'false');
  expect(onChanged).toHaveBeenCalledOnce();
  expect(texts).toEqual([]);
  expect(deleteAttempts).toBe(2);
  expect(preference).not.toBeChecked();
  expect(settings.getByText('Настройки сохранены')).toBeVisible();
});

it('shows separate consent controls and limits each consent history to three events', async () => {
  window.history.replaceState({}, '', '/account');
  let active = true;
  const history = Array.from({ length: 5 }, (_, index) => ({
    event_id: String(index), version: 3, action: 'consented', created_at: sample.created_at,
  }));
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    if (url === '/api/account/session') return Response.json(researcher);
    if (url === '/api/account/legal/account') return Response.json({ missing: [] });
    if (url === '/api/account/legal/audio' && init?.method === 'DELETE') {
      active = false;
      return new Response(null, { status: 204 });
    }
    if (url === '/api/account/privacy') return Response.json({
      missing: [], save_transcripts: false,
      account_consent: { status: 'active', at: sample.created_at, history },
      audio_consent: { status: active ? 'active' : 'withdrawn', at: sample.created_at, history },
    });
    return Response.json({ experiments: [], notes: [] });
  }));
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'Конфиденциальность' }));
  for (const summary of await screen.findAllByText('Последние события')) {
    expect(summary).toHaveClass('account-disclosure');
    expect(summary.parentElement).not.toHaveAttribute('open');
    await user.click(summary);
    expect(summary.parentElement).toHaveAttribute('open');
    expect(within(summary.parentElement!).getAllByRole('listitem')).toHaveLength(3);
    await user.click(summary);
    expect(summary.parentElement).not.toHaveAttribute('open');
  }
  expect(screen.getByRole('button', { name: 'Отозвать согласие аккаунта' })).toBeVisible();
  expect(screen.getByText(/Существующая история останется/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Отозвать согласие на обработку аудиозаписей' }));
  expect(await screen.findByRole('button', { name: 'Дать согласие на обработку аудиозаписей' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'Отозвать согласие аккаунта' })).toBeVisible();
});

it('changes passwords and requires explicit deletion confirmation in profile settings', async () => {
  window.history.replaceState({}, '', '/account');
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (url === '/api/account/session') return Response.json(researcher);
    if (url === '/api/account/legal/account') return Response.json({ missing: [] });
    if (url === '/api/account/password' || (url === '/api/account/profile' && init?.method === 'DELETE')) {
      return new Response(null, { status: 204 });
    }
    return Response.json({ experiments: [], notes: [] });
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'Настройки профиля' }));
  expect(screen.getByRole('heading', { name: 'Основные данные профиля' })).toBeVisible();
  expect(screen.getByRole('heading', { name: 'Безопасность аккаунта' })).toBeVisible();
  await user.type(screen.getByLabelText('Текущий пароль'), 'synthetic-password');
  await user.type(screen.getByLabelText('Новый пароль'), 'different-password');
  await user.click(screen.getByRole('button', { name: 'Сменить пароль' }));
  expect(await screen.findByText('Пароль изменён. Остальные сессии завершены.')).toBeVisible();
  const passwordChange = fetcher.mock.calls.find(([path]) => path === '/api/account/password');
  expect(passwordChange?.[1]?.method).toBe('POST');
  expect(JSON.parse(String(passwordChange?.[1]?.body))).toEqual({
    current_password: 'synthetic-password', new_password: 'different-password',
  });
  await user.type(screen.getByLabelText('Пароль для удаления аккаунта'), 'different-password');
  const deleteButton = screen.getByRole('button', { name: 'Удалить аккаунт' });
  await user.click(deleteButton);
  expect(fetcher.mock.calls.some(([path]) => path === '/api/account/profile')).toBe(false);
  await user.click(screen.getByRole('checkbox', { name: /Подтверждаю удаление аккаунта/ }));
  await user.click(deleteButton);
  expect(await screen.findByRole('heading', { name: 'Вход в аккаунт' })).toBeVisible();
  const deletion = fetcher.mock.calls.find(([path]) => path === '/api/account/profile');
  expect(deletion?.[1]?.method).toBe('DELETE');
  expect(JSON.parse(String(deletion?.[1]?.body))).toEqual({ current_password: 'different-password', confirmed: true });
});


it('requests the next history page and returns to the first without exposing other pages', async () => {
  window.history.replaceState({}, '', '/account');
  const unselected = { ...sample, id: 'excluded', filename: 'Не выбрана.wav' };
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (url === '/api/account/session') return Response.json(researcher);
    if (url === '/api/account/legal/account') return Response.json({ missing: [] });
    const later = { ...sample, id: 'later', filename: 'Следующая страница.wav' };
    if (url === '/api/account/experiments/selection?ids=e1') return Response.json({ experiments: [sample], notes: [] });
    if (url === '/api/account/experiments/selection?ids=e1&ids=later') return Response.json({ experiments: [sample, later], notes: [] });
    if (String(url).startsWith('/api/account/dashboard?offset=20')) {
      return Response.json({ experiments: [later, unselected], notes: [] });
    }
    return Response.json({ experiments: [sample], notes: [], next_offset: 20 });
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  vi.stubGlobal('showSaveFilePicker', undefined);
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'История экспериментов' }));
  expect(await screen.findByText(sample.filename)).toBeVisible();
  expect(screen.queryByText('Следующая страница.wav')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Далее' }));
  expect(await screen.findByText('Следующая страница.wav')).toBeVisible();
  expect(screen.queryByText(sample.filename)).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Назад' }));
  expect(await screen.findByText(sample.filename)).toBeVisible();
  expect(fetcher.mock.calls.some(([path]) => path === '/api/account/dashboard?offset=20&linked_notes=true')).toBe(true);
  await user.click(await screen.findByRole('checkbox', { name: /Запись.wav/ }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Далее' })).toBeEnabled());
  await user.click(screen.getByRole('button', { name: 'Далее' }));
  await user.click(await screen.findByRole('checkbox', { name: /Следующая страница.wav/ }));
  const compare = screen.getByRole('button', { name: 'Сравнить выбранные' });
  await waitFor(() => expect(compare).toBeEnabled());
  expect(screen.getByText('Выбрано экспериментов: 2')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Экспорт Markdown' }));
  await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledOnce());
  const md = await readExport();
  expect(md).toContain(sample.filename);
  expect(md).toContain('Следующая страница.wav');
  expect(md).not.toContain(unselected.filename);
  expect(fetcher.mock.calls.filter(([url]) => url === '/api/account/experiments/selection?ids=e1&ids=later')).toHaveLength(1);
  await user.click(compare);
  const table = await screen.findByRole('table', { name: 'История экспериментов' });
  expect(within(table).getByRole('checkbox', { name: /Запись.wav/ })).toBeChecked();
  expect(within(table).getByRole('checkbox', { name: /Следующая страница.wav/ })).toBeChecked();
});

it('confirms deletion of the last experiment on a page and preserves the standalone notes section', async () => {
  window.history.replaceState({}, '', '/account');
  const later = { ...sample, id: 'later', filename: 'Последняя.wav' };
  let deleted = false;
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (url === '/api/account/session') return Response.json(researcher);
    if (url === '/api/account/legal/account') return Response.json({ missing: [] });
    if (url === '/api/account/experiments/later' && init?.method === 'DELETE') {
      deleted = true;
      return new Response(null, { status: 204 });
    }
    if (url === '/api/account/dashboard?offset=20&linked_notes=true') {
      return Response.json({ experiments: [later], notes: [] });
    }
    return Response.json({ experiments: [sample], notes: [{ ...note, experiment_id: null }],
      next_offset: deleted ? undefined : 20 });
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'История экспериментов' }));
  await user.click(screen.getByRole('button', { name: 'Далее' }));
  await user.click(await screen.findByRole('checkbox', { name: /Последняя.wav/ }));
  await user.click(screen.getByRole('button', { name: /Удалить эксперимент Последняя.wav/ }));
  expect(screen.getByRole('button', { name: /Раскрыть эксперимент Последняя.wav/ })).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('table', { name: /Оценки качества/ })).not.toBeInTheDocument();
  expect(deleted).toBe(false);
  await user.click(screen.getByRole('button', { name: 'Подтвердить удаление' }));
  expect(await screen.findByText('Запись удалена.')).toBeVisible();
  expect(await screen.findByText(sample.filename)).toBeVisible();
  expect(screen.queryByText(later.filename)).not.toBeInTheDocument();
  expect(screen.getByText('Выбрано экспериментов: 0')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Экспорт CSV' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Экспорт Markdown' })).toBeDisabled();
  await user.click(screen.getByRole('button', { name: 'Заметки' }));
  expect(await screen.findByRole('heading', { name: 'Самостоятельная заметка' })).toBeVisible();
  expect(screen.getByText(note.text)).toBeVisible();
});

it('exports fresh selected results with all pairs and paginated notes', async () => {
  const snapshot = { ...sample, filename: 'Актуальная.wav', applied_matrix: 128 };
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (url === '/api/account/experiments/selection?ids=e1') {
      return Response.json({ experiments: [snapshot], notes: [], linked_notes_truncated: true });
    }
    if (url === '/api/account/experiments/e1/notes?offset=0') return Response.json({ notes: [note], next_offset: 20 });
    if (url === '/api/account/experiments/e1/notes?offset=20') {
      return Response.json({ notes: [{ ...note, id: 'next', text: 'Следующая заметка' }], next_offset: null });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetcher);
  vi.stubGlobal('showSaveFilePicker', undefined);
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const user = userEvent.setup();
  const unselected = { ...sample, id: 'excluded', filename: 'Без выбора.wav' };
  render(<AccountExperiments data={{ experiments: [sample, unselected], notes: [] }} onDelete={vi.fn()} />);
  const csvButton = screen.getByRole('button', { name: 'Экспорт CSV' });
  const mdButton = screen.getByRole('button', { name: 'Экспорт Markdown' });
  const choice = screen.getByRole('checkbox', { name: /Запись.wav/ });
  expect(csvButton).toBeDisabled();
  expect(mdButton).toBeDisabled();
  await user.click(csvButton);
  await user.click(mdButton);
  expect(fetcher).not.toHaveBeenCalled();
  await user.click(choice);
  expect(screen.getByText('Выбрано экспериментов: 1')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Сравнить выбранные' })).toBeDisabled();
  expect(csvButton).toBeEnabled();
  expect(mdButton).toBeEnabled();
  await user.selectOptions(screen.getByLabelText('Пара сравнения'), 'masked');
  await user.click(csvButton);
  await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledOnce());
  const csv = await readExport();
  expect(csv).not.toContain(unselected.filename);
  expect(csv).toContain('Актуальная.wav');
  expect(csv).not.toContain('Запись.wav');
  expect(csv).toContain('"128"');
  expect(csv).toContain('Маскированная — демаскированная');
  expect(csv).toContain('GigaAM-Multilingual CTC 220M · Русский: Тест');
  expect(csv).toContain(note.text);
  expect(csv).toContain('Следующая заметка');
  await user.click(choice);
  expect(screen.getByText('Выбрано экспериментов: 0')).toBeVisible();
  expect(csvButton).toBeDisabled();
  expect(mdButton).toBeDisabled();
});

it('writes no file when a selected experiment disappears during export', async () => {
  const second = { ...sample, id: 'e2', filename: 'Удалена.wav' };
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ experiments: [sample], notes: [] }));
  vi.stubGlobal('fetch', fetcher);
  vi.stubGlobal('showSaveFilePicker', undefined);
  const user = userEvent.setup();
  render(<AccountExperiments data={{ experiments: [sample, second], notes: [] }} onDelete={vi.fn()} />);
  const chosen = screen.getByRole('checkbox', { name: /Удалена.wav/ });
  await user.click(screen.getByRole('checkbox', { name: /Запись.wav/ }));
  await user.click(chosen);
  const csv = screen.getByRole('button', { name: 'Экспорт CSV' });
  const md = screen.getByRole('button', { name: 'Экспорт Markdown' });
  expect(csv).toBeEnabled();
  await user.click(md);
  expect(await screen.findByText('Экспорт не выполнен. Некоторые эксперименты удалены или недоступны.')).toBeVisible();
  expect(screen.getByText('Некоторые выбранные эксперименты удалены или недоступны.')).toBeVisible();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(csv).toBeDisabled();
  expect(md).toBeDisabled();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/api/account/experiments/selection?ids=e1&ids=e2']);
  await user.click(chosen);
  expect(csv).toBeEnabled();
  expect(md).toBeEnabled();
});

it('refreshes selected experiments and notes and blocks comparison exports after deletion', async () => {
  const second = { ...sample, id: 'e2', filename: 'Вторая.wav' };
  const page = { experiments: [sample, second], notes: [note] };
  const user = userEvent.setup();
  const onDelete = vi.fn().mockResolvedValue(true);
  let snapshot: Dashboard = page;
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json(snapshot)));
  const { rerender } = render(<AccountExperiments data={page} onDelete={onDelete} />);
  await user.selectOptions(screen.getByLabelText('Пара сравнения'), 'masked');
  await user.click(screen.getByRole('checkbox', { name: /Запись.wav/ }));
  await user.click(screen.getByRole('checkbox', { name: /Вторая.wav/ }));
  await user.click(screen.getByRole('button', { name: 'Сравнить выбранные' }));
  await user.click(await screen.findByRole('button', { name: /Раскрыть эксперимент Запись.wav/ }));
  expect(screen.getByText('Наблюдение')).toBeVisible();

  const updated = { ...sample, filename: 'Обновлённая.wav', transcripts: [] };
  snapshot = { experiments: [updated, second], notes: [] };
  rerender(<AccountExperiments data={snapshot} onDelete={onDelete} />);
  expect(await screen.findByRole('checkbox', { name: /Обновлённая.wav/ })).toBeChecked();
  expect(screen.queryByText('Наблюдение')).toBeNull();
  expect(screen.getByRole('button', { name: 'Экспорт CSV' })).toBeEnabled();

  snapshot = { experiments: [updated], notes: [] };
  rerender(<AccountExperiments data={snapshot} onDelete={onDelete} />);
  expect(screen.getByRole('button', { name: 'Экспорт CSV' })).toBeDisabled();
  expect(await screen.findByText('Некоторые выбранные эксперименты удалены или недоступны.')).toBeVisible();
  expect(screen.queryByText('Вторая.wav')).toBeNull();
  expect(screen.getByRole('button', { name: 'Экспорт CSV' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Экспорт Markdown' })).toBeDisabled();
});


