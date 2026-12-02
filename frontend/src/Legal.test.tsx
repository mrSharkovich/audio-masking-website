import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { App } from './App';
import { syntheticWav } from './test/audio';
import { confirmAudio, legalCatalog } from './test/legal';

const base = '/api/account/legal/';
const account = { id: 1, name: 'Тест', email: 'demo@example.test' };

it.each(legalCatalog)('publishes $document_id without a session', async (document) => {
  window.history.replaceState(null, '', '/' + document.document_id);
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url) =>
    Response.json(url === base + 'documents' ? legalCatalog : null)));
  const user = userEvent.setup();
  render(<App />);
  await user.click(screen.getByRole('button', { name: 'Тёмная тема' }));
  expect(document.title).toBe(screen.getByRole('heading', { level: 1 }).textContent);
  expect(await screen.findByText(document.text)).toBeVisible();
  expect(screen.getByText('Учебный MVP — проект документа')).toBeVisible();
  expect(screen.getByText(/Редакция 1/)).toBeVisible();
  const footer = within(screen.getByRole('contentinfo'));
  for (const item of legalCatalog) {
    expect(footer.getByRole('link', { name: item.title })).toHaveAttribute('href', '/' + item.document_id);
  }
  expect(window.document.documentElement.dataset.theme).toBe('dark');
});

it('requires two unchecked choices before registration and sends versioned proof for both', async () => {
  window.history.replaceState(null, '', '/account');
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (url === base + 'documents') return Response.json(legalCatalog);
    if (url === base + 'account') return Response.json({ missing: [] });
    if (url === '/api/account/register') return Response.json(account, { status: 201 });
    if (url === '/api/account/dashboard?summary=true') return Response.json({ experiments: [], notes: [] });
    return Response.json(null);
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  render(<App />);
  await user.click(await screen.findByRole('button', { name: 'Зарегистрироваться' }));
  const consent = await screen.findByRole('checkbox', { name: /Даю согласие на обработку данных аккаунта/ });
  const terms = screen.getByRole('checkbox', { name: /Принимаю пользовательское соглашение/ });
  await waitFor(() => expect(consent).toBeEnabled());
  expect(consent).not.toBeChecked();
  expect(terms).not.toBeChecked();
  await user.type(screen.getByLabelText('Имя пользователя'), account.name);
  await user.type(screen.getByLabelText('Электронная почта'), account.email);
  await user.type(screen.getByLabelText('Пароль'), 'synthetic-password');
  const submit = screen.getByRole('button', { name: 'Создать аккаунт' });
  await user.click(consent);
  await user.click(submit);
  expect(fetcher.mock.calls.some(([url]) => url === '/api/account/register')).toBe(false);
  await user.click(terms);
  await user.click(submit);
  expect(await screen.findByRole('button', { name: 'Выйти' })).toBeVisible();
  const registration = fetcher.mock.calls.find(([url]) => url === '/api/account/register');
  expect(JSON.parse(String(registration?.[1]?.body))).toMatchObject({
    consent: { confirmed: true, version: 1, sha256: legalCatalog[1].sha256 },
    terms: { confirmed: true, version: 1, sha256: legalCatalog[3].sha256 },
  });
});

it('offers existing users new documents while keeping account actions accessible', async () => {
  window.history.replaceState(null, '', '/account');
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url, init) => {
    if (url === base + 'documents') return Response.json(legalCatalog);
    if (url === base + 'account') return init?.method === 'POST'
      ? new Response(null, { status: 204 }) : Response.json({ missing: ['consent', 'terms'] });
    if (url === '/api/account/dashboard?summary=true') return Response.json({ experiments: [], notes: [] });
    return Response.json(account);
  }));
  const user = userEvent.setup();
  render(<App />);
  const save = await screen.findByRole('button', { name: 'Сохранить подтверждения' });
  await waitFor(() => expect(save).toBeEnabled());
  expect(screen.getByRole('button', { name: 'Выйти' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Настройки профиля' })).toBeEnabled();
  await user.click(screen.getByRole('checkbox', { name: /Даю согласие на обработку данных аккаунта/ }));
  await user.click(screen.getByRole('checkbox', { name: /Принимаю пользовательское соглашение/ }));
  await user.click(save);
  expect(await screen.findByText(/Экспериментов пока нет/)).toBeVisible();
  await waitFor(() => expect(save).not.toBeInTheDocument());
});

it('sends no audio with absent or partial approval and resets both choices for a new source', async () => {
  window.history.replaceState(null, '', '/process');
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (url === base + 'documents') return Response.json(legalCatalog);
    if (url === base + 'audio') return Response.json({ token: 'single-use' }, { status: 201 });
    if (url === '/api/asr/transcribe') return Response.json({ language: 'ru', model: 'gigaam-multi', text: 'Тестовый результат' });
    return Response.json(null);
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  render(<App />);
  const file = screen.getByLabelText('Аудиофайл');
  const select = (name: string) => fireEvent.change(file, { target: { files: [syntheticWav(name)] } });
  const submit = () => user.click(screen.getByRole('button', { name: 'Запустить транскрибацию' }));
  select('first.wav');
  const consent = await screen.findByRole('checkbox', { name: /Даю согласие на обработку собственных данных/ });
  await waitFor(() => expect(consent).toBeEnabled());
  await user.click(consent);
  await submit();
  expect(await screen.findByText(/Подтвердите обработку аудио и право на материалы перед отправкой/)).toBeVisible();
  expect(fetcher.mock.calls.some(([url]) => url === base + 'audio' || url === '/api/asr/transcribe')).toBe(false);
  await user.click(consent);
  await confirmAudio(user);
  await submit();
  expect(await screen.findByText('Тестовый результат')).toBeVisible();
  const calls = fetcher.mock.calls.filter(([url]) => url === base + 'audio' || url === '/api/asr/transcribe');
  expect(calls.map(([url]) => url)).toEqual([base + 'audio', base + 'audio', '/api/asr/transcribe']);
  expect(JSON.parse(String(calls[0][1]?.body))).toMatchObject({ operation: 'approval', consent: { confirmed: true }, materials: { confirmed: true } });
  expect(JSON.parse(String(calls[1][1]?.body))).toMatchObject({ operation: 'asr', approval: 'single-use' });
  expect(new Headers(calls[2][1]?.headers).get('X-AudioMask-Audio-Confirmation')).toBe('single-use');
  select('second.wav');
  expect(consent).not.toBeChecked();
  expect(screen.getByRole('checkbox', { name: /Подтверждаю право на материалы/ })).not.toBeChecked();
  await submit();
  expect(await screen.findByText(/Подтвердите обработку аудио и право на материалы перед отправкой/)).toBeVisible();
  expect(fetcher.mock.calls.filter(([url]) => url === '/api/asr/transcribe')).toHaveLength(1);
});

it('clears revoked audio choices and requires two new checks before uploading', async () => {
  window.history.replaceState(null, '', '/process');
  let approvals = 0;
  let revoked = false;
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (url === base + 'documents') return Response.json(legalCatalog);
    if (url === base + 'audio') {
      const body = JSON.parse(String(init?.body));
      if (body.operation === 'approval') return Response.json({ token: `approval-${++approvals}` });
      if (revoked && body.approval === 'approval-1') {
        return Response.json({ detail: 'Подтвердите обработку аудио и право на материалы заново.' }, { status: 409 });
      }
      return Response.json({ token: 'single-use' });
    }
    if (url === '/api/asr/transcribe') return Response.json({ language: 'ru', model: 'gigaam-multi', text: 'Новый результат' });
    return Response.json(null);
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  render(<App />);
  fireEvent.change(screen.getByLabelText('Аудиофайл'), { target: { files: [syntheticWav()] } });
  await confirmAudio(user);
  await waitFor(() => expect(approvals).toBe(1));
  revoked = true;
  const submit = screen.getByRole('button', { name: 'Запустить транскрибацию' });
  await user.click(submit);
  expect(await screen.findByText('Подтвердите обработку аудио и право на материалы заново.')).toBeVisible();
  expect(screen.getByRole('checkbox', { name: /Даю согласие на обработку собственных данных/ })).not.toBeChecked();
  expect(screen.getByRole('checkbox', { name: /Подтверждаю право на материалы/ })).not.toBeChecked();
  await user.click(submit);
  expect(approvals).toBe(1);
  expect(fetcher.mock.calls.some(([url]) => url === '/api/asr/transcribe')).toBe(false);
  await confirmAudio(user);
  await user.click(submit);
  expect(await screen.findByText('Новый результат')).toBeVisible();
  expect(approvals).toBe(2);
});

