import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { it, expect, vi } from 'vitest';
import { App } from '../App';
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
    url === '/api/account/session' ? researcher : data,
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

