import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { it, expect, vi } from 'vitest';
import { App } from '../App';
import { AccountExperiments } from './AccountExperiments';
import type { Dashboard, Experiment } from '../adapters/httpAccount';
import { exportResults, resultRows } from './accountResults';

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
  await user.type(screen.getByLabelText('Электронная почта'), researcher.email);
  await user.type(screen.getByLabelText('Пароль'), 'synthetic-password');
  await user.click(screen.getByRole('button', { name: 'Войти' }));
  expect(await screen.findByText('Экспериментов пока нет.', { exact: false })).toBeVisible();
  expect(screen.getByRole('link', { name: /Личный кабинет.*Исследователь/ })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Выйти' }));
  expect(await screen.findByRole('heading', { name: 'Вход в аккаунт' })).toBeVisible();
});

it('filters pairs, compares selected experiments and shows attached notes', async () => {
  window.history.replaceState({}, '', '/account');
  const data: Dashboard = {
    experiments: [sample, { ...sample, id: 'e2', filename: 'Вторая.wav' }, { ...sample, id: 'e3', filename: 'Третья.wav' }],
    notes: [note],
  };
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url) => Response.json(
    url === '/api/account/session' ? researcher : url === '/api/account/legal/account' ? { missing: [] } : data,
  )));
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'Таблица результатов' }));
  const table = await screen.findByRole('table');
  expect(within(table).getAllByRole('row')).toHaveLength(10);
  await user.selectOptions(screen.getByLabelText('Пара сравнения'), 'masked');
  expect(within(table).getAllByRole('row')).toHaveLength(4);
  await user.click(within(table).getByRole('checkbox', { name: /Запись.wav/ }));
  await user.click(within(table).getByRole('checkbox', { name: /Вторая.wav/ }));
  await user.click(screen.getByRole('button', { name: 'Сравнить выбранные' }));
  expect(within(table).queryByText('Третья.wav')).toBeNull();
  expect(within(table).getByText('Наблюдение')).toBeVisible();
  expect(within(table).getAllByText('Недоступно')).toHaveLength(2);
});

it('exports distinct comparisons and escapes Markdown note cells', () => {
  const rows = resultRows([sample], [{ ...note, text: 'Текст | <имя>' }]);
  expect(rows.map((row) => row.cells[7])).toEqual([4, 'Нет данных', 'Нет данных']);
  expect(exportResults(rows, 'csv')).toContain('Маскированная — демаскированная');
  expect(exportResults(rows, 'md')).toContain('&lt;имя&gt;');
});


it('shows consent evidence, updates transcript preference and requires explicit deletion confirmation', async () => {
  window.history.replaceState({}, '', '/account');
  let enabled = false;
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (url === '/api/account/session') return Response.json(researcher);
    if (url === '/api/account/legal/account') return Response.json({ missing: [] });
    if (url === '/api/account/privacy') return Response.json({
      missing: [], save_transcripts: enabled, consents: [
        { event_id: 'accepted', document_id: 'consent', version: 2, action: 'consented', created_at: sample.created_at },
      ],
    });
    if (url === '/api/account/privacy/transcripts' && init?.method === 'PATCH') {
      enabled = Boolean(JSON.parse(String(init.body)).enabled);
      return new Response(null, { status: 204 });
    }
    if (url === '/api/account/profile' && init?.method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    return Response.json({ experiments: [], notes: [] });
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'Конфиденциальность и безопасность' }));
  expect(await screen.findByText(/редакция 2.*Дано согласие/)).toBeVisible();
  expect(screen.getByRole('link', { name: 'Скачать мои данные' })).toHaveAttribute('href', '/api/account/export');
  const preference = screen.getByRole('checkbox', { name: 'Сохранять тексты в истории' });
  expect(preference).not.toBeChecked();
  await user.click(preference);
  expect(await screen.findByText('Настройка сохранена.')).toBeVisible();
  expect(preference).toBeChecked();
  await user.type(screen.getByLabelText('Пароль для удаления аккаунта'), 'synthetic-password');
  const deleteButton = screen.getByRole('button', { name: 'Удалить аккаунт' });
  await user.click(deleteButton);
  expect(fetcher.mock.calls.some(([path]) => path === '/api/account/profile')).toBe(false);
  await user.click(screen.getByRole('checkbox', { name: /Подтверждаю удаление аккаунта/ }));
  await user.click(deleteButton);
  expect(await screen.findByRole('heading', { name: 'Вход в аккаунт' })).toBeVisible();
  const deletion = fetcher.mock.calls.find(([path]) => path === '/api/account/profile');
  expect(JSON.parse(String(deletion?.[1]?.body))).toEqual({ current_password: 'synthetic-password', confirmed: true });
});


it('requests the next history page and returns to the first without exposing other pages', async () => {
  window.history.replaceState({}, '', '/account');
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (url === '/api/account/session') return Response.json(researcher);
    if (url === '/api/account/legal/account') return Response.json({ missing: [] });
    if (url === '/api/account/experiments/selection?ids=e1') return Response.json({ experiments: [sample], notes: [] });
    if (String(url).startsWith('/api/account/dashboard?offset=20')) {
      return Response.json({ experiments: [{ ...sample, id: 'later', filename: 'Следующая страница.wav' }], notes: [] });
    }
    return Response.json({ experiments: [sample], notes: [], next_offset: 20 });
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'История обработок' }));
  expect(await screen.findByText(sample.filename)).toBeVisible();
  expect(screen.queryByText('Следующая страница.wav')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Далее' }));
  expect(await screen.findByText('Следующая страница.wav')).toBeVisible();
  expect(screen.queryByText(sample.filename)).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Назад' }));
  expect(await screen.findByText(sample.filename)).toBeVisible();
  expect(fetcher.mock.calls.some(([path]) => path === '/api/account/dashboard?offset=20')).toBe(true);
  await user.click(screen.getByRole('button', { name: 'Таблица результатов' }));
  await user.click(await screen.findByRole('checkbox', { name: /Запись.wav/ }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Далее' })).toBeEnabled());
  await user.click(screen.getByRole('button', { name: 'Далее' }));
  await user.click(await screen.findByRole('checkbox', { name: /Следующая страница.wav/ }));
  const compare = screen.getByRole('button', { name: 'Сравнить выбранные' });
  await waitFor(() => expect(compare).toBeEnabled());
  await user.click(compare);
  const table = screen.getByRole('table');
  expect(within(table).getByRole('checkbox', { name: /Запись.wav/ })).toBeChecked();
  expect(within(table).getByRole('checkbox', { name: /Следующая страница.wav/ })).toBeChecked();
});

it('refreshes selected experiments and notes and blocks comparison exports after deletion', async () => {
  const second = { ...sample, id: 'e2', filename: 'Вторая.wav' };
  const page = { experiments: [sample, second], notes: [note] };
  const user = userEvent.setup();
  const onDelete = vi.fn();
  const { rerender } = render(<AccountExperiments data={page} table onDelete={onDelete} />);
  await user.selectOptions(screen.getByLabelText('Пара сравнения'), 'masked');
  await user.click(screen.getByRole('checkbox', { name: /Запись.wav/ }));
  await user.click(screen.getByRole('checkbox', { name: /Вторая.wav/ }));
  await user.click(screen.getByRole('button', { name: 'Сравнить выбранные' }));
  expect(screen.getByText('Наблюдение')).toBeVisible();

  const updated = { ...sample, filename: 'Обновлённая.wav', transcripts: [] };
  rerender(<AccountExperiments data={{ experiments: [updated, second], notes: [] }} table onDelete={onDelete} />);
  expect(screen.getByRole('checkbox', { name: /Обновлённая.wav/ })).toBeChecked();
  expect(screen.queryByText('Наблюдение')).toBeNull();
  expect(screen.getByRole('button', { name: 'Экспорт CSV' })).toBeEnabled();

  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ experiments: [], notes: [] })));
  rerender(<AccountExperiments data={{ experiments: [updated], notes: [] }} table onDelete={onDelete} />);
  expect(screen.getByRole('button', { name: 'Экспорт CSV' })).toBeDisabled();
  expect(await screen.findByText('Некоторые выбранные эксперименты удалены или недоступны.')).toBeVisible();
  expect(screen.queryByText('Вторая.wav')).toBeNull();
  expect(screen.getByRole('button', { name: 'Экспорт CSV' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Экспорт Markdown' })).toBeDisabled();
});


