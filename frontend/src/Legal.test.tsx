import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  window.history.replaceState(null, '', '/process');
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (url === base + 'documents') return Response.json(legalCatalog);
    if (url === base + 'account') return Response.json({ missing: [] });
    if (url === base + 'audio') return Response.json({ token: 'guest-approval' });
    if (url === base + 'audio/status') return Response.json({ active: true });
    if (url === base + 'audio/consent') return Response.json({ status: 'missing', at: null });
    if (url === '/api/account/register') return Response.json(account, { status: 201 });
    if (url === '/api/account/privacy') return Response.json({
      missing: [], save_transcripts: false, account_consent: { status: 'active', at: null },
      audio_consent: { status: 'missing', at: null },
    });
    if (url === '/api/account/dashboard?summary=true') return Response.json({ experiments: [], notes: [] });
    return Response.json(null);
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  render(<App />);
  fireEvent.change(screen.getByLabelText('Аудиофайл'), { target: { files: [syntheticWav()] } });
  await confirmAudio(user);
  await user.click(screen.getByRole('link', { name: 'Личный кабинет' }));
  await user.click(await screen.findByRole('button', { name: 'Зарегистрироваться' }));
  const consent = await screen.findByRole('checkbox', { name: /Даю согласие на обработку данных аккаунта/ });
  const terms = screen.getByRole('checkbox', { name: /Принимаю пользовательское соглашение/ });
  await waitFor(() => expect(consent).toBeEnabled());
  expect(consent).not.toBeChecked();
  expect(terms).not.toBeChecked();
  const registrationLinks = within(screen.getByRole('group', { name: 'Подтверждение документов' })).getAllByRole('link');
  expect(registrationLinks.map((link) => link.getAttribute('href'))).toEqual(['/privacy', '/consent', '/terms']);
  for (const link of registrationLinks) expect(link).toHaveAttribute('target', '_blank');
  await user.type(screen.getByLabelText('Имя пользователя'), account.name);
  await user.type(screen.getByLabelText('Электронная почта'), account.email);
  await user.type(screen.getByLabelText('Пароль'), 'synthetic-password');
  const repeatPassword = screen.getByLabelText('Повторите пароль');
  await user.type(repeatPassword, 'different-password');
  const submit = screen.getByRole('button', { name: 'Создать аккаунт' });
  await user.click(consent);
  await user.click(submit);
  expect(fetcher.mock.calls.some(([url]) => url === '/api/account/register')).toBe(false);
  await user.click(terms);
  await user.click(submit);
  expect(screen.getByRole('alert')).toHaveTextContent('Пароли не совпадают.');
  expect(fetcher.mock.calls.some(([url]) => url === '/api/account/register')).toBe(false);
  await user.clear(repeatPassword);
  await user.type(repeatPassword, 'synthetic-password');
  await user.click(submit);
  expect(await screen.findByRole('button', { name: 'Выйти' })).toBeVisible();
  const registration = fetcher.mock.calls.find(([url]) => url === '/api/account/register');
  expect(JSON.parse(String(registration?.[1]?.body))).toEqual({
    name: account.name, email: account.email, password: 'synthetic-password',
    consent: { confirmed: true, version: 1, sha256: legalCatalog[1].sha256 },
    terms: { confirmed: true, version: 1, sha256: legalCatalog[3].sha256 },
  });
  await user.click(screen.getByRole('button', { name: 'Конфиденциальность' }));
  const section = async (name: string) => within((await screen.findByRole('heading', { name })).closest('section')!);
  expect((await section('Согласие на обработку данных аккаунта')).getByText('Действует')).toBeVisible();
  expect((await section('Пользовательское соглашение')).getByText('Принято')).toBeVisible();
  expect((await section('Согласие на обработку аудиозаписей')).getByText('Не предоставлено')).toBeVisible();
  await user.click(screen.getByRole('link', { name: 'Обработка' }));
  expect(await screen.findByText('Для обработки требуется отдельное аудиосогласие.')).toBeVisible();
  fireEvent.change(screen.getByLabelText('Аудиофайл'), { target: { files: [syntheticWav()] } });
  expect(screen.queryByText('Согласие подтверждено')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Запустить транскрибацию' })).toBeDisabled();
  expect(fetcher.mock.calls.some(([url]) => url === base + 'audio/token')).toBe(false);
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
  const accountLinks = within(screen.getByRole('main')).getByRole('navigation', { name: 'Документы AudioMask' });
  expect(within(accountLinks).getByRole('link', { name: /Пользовательское соглашение/ })).toHaveAttribute('href', '/terms');
  expect(within(accountLinks).getByRole('link', { name: /Согласие на обработку данных аккаунта/ })).toHaveAttribute('href', '/consent');
  expect(screen.getByRole('button', { name: 'Выйти' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Настройки профиля' })).toBeEnabled();
  await user.click(screen.getByRole('checkbox', { name: /Даю согласие на обработку данных аккаунта/ }));
  await user.click(screen.getByRole('checkbox', { name: /Принимаю пользовательское соглашение/ }));
  await user.click(save);
  expect(await screen.findByText(/Экспериментов пока нет/)).toBeVisible();
  await waitFor(() => expect(save).not.toBeInTheDocument());
});

it('uses explicit account consent once, automatically obtains tokens, and refreshes on focus', async () => {
  window.history.replaceState(null, '', '/process');
  let status = 'missing';
  let grantId = 'original-grant';
  let issued = 0;
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (url === '/api/account/session') return Response.json(account);
    if (url === base + 'documents') return Response.json(legalCatalog);
    if (url === base + 'audio/consent') {
      if (init?.method === 'POST') {
        expect(JSON.parse(String(init.body))).toEqual({
          consent: { confirmed: true, version: 1, sha256: legalCatalog[2].sha256 },
          materials: { confirmed: true, version: 1, sha256: legalCatalog[4].sha256 },
        });
        status = 'active';
      }
      return Response.json({ status, at: null, grant_id: status === 'active' ? grantId : undefined });
    }
    if (url === base + 'audio/token') {
      expect(JSON.parse(String(init?.body))).toEqual({ operation: 'asr' });
      return status === 'active' ? Response.json({ token: `token-${++issued}` })
        : Response.json({ detail: 'Предоставьте действующее согласие.' }, { status: 409 });
    }
    if (url === '/api/asr/transcribe') {
      expect(new Headers(init?.headers).get('X-AudioMask-Audio-Confirmation')).toBe(`token-${issued}`);
      return Response.json({ language: 'ru', model: 'gigaam-multi', text: `Результат ${issued}` });
    }
    return Response.json(null);
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  render(<App />);
  const grant = await screen.findByRole('button', { name: 'Дать согласие на обработку аудиозаписей' });
  await waitFor(() => expect(grant).toBeEnabled());
  const select = (name: string) => fireEvent.change(screen.getByLabelText('Аудиофайл'), { target: { files: [syntheticWav(name)] } });
  const start = () => user.click(screen.getByRole('button', { name: 'Запустить транскрибацию' }));
  select('first.wav');
  expect(screen.getByRole('button', { name: 'Запустить транскрибацию' })).toBeDisabled();
  await start();
  expect(fetcher.mock.calls.some(([url]) => url === '/api/asr/transcribe')).toBe(false);
  await user.click(grant);
  expect(await screen.findByText(/Согласие на обработку аудиозаписей действует/)).toBeVisible();
  for (const [index, name] of ['first.wav', 'second.wav'].entries()) {
    select(name);
    expect(screen.queryByRole('checkbox', { name: /Даю согласие на обработку собственных данных/ })).not.toBeInTheDocument();
    await start();
    expect(await screen.findByText(`Результат ${index + 1}`)).toBeVisible();
  }
  expect(fetcher.mock.calls.filter(([url, init]) => url === base + 'audio/consent' && init?.method === 'POST')).toHaveLength(1);
  expect(fetcher.mock.calls.some(([url]) => url === base + 'audio')).toBe(false);
  grantId = 'replacement-grant';
  fireEvent.focus(window);
  await waitFor(() => expect(screen.queryByText('Результат 2')).not.toBeInTheDocument());
  await start();
  expect(await screen.findByText('Результат 3')).toBeVisible();
  status = 'withdrawn';
  fireEvent.focus(window);
  expect(await screen.findByText('Аудиосогласие отозвано.')).toBeVisible();
  expect(screen.queryByText('Результат 3')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Запустить транскрибацию' })).toBeDisabled();
  await start();
  expect(issued).toBe(3);
});

it('sends no audio with absent or partial approval and resets both choices for a new source', async () => {
  window.history.replaceState(null, '', '/process');
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (url === base + 'documents') return Response.json(legalCatalog);
    if (url === base + 'audio') return Response.json({ token: 'single-use' }, { status: 201 });
    if (url === base + 'audio/status') return Response.json({ active: true });
    if (url === '/api/asr/transcribe') return Response.json({ language: 'ru', model: 'gigaam-multi', text: 'Тестовый результат' });
    return Response.json(null);
  });
  vi.stubGlobal('fetch', fetcher);
  const user = userEvent.setup();
  render(<App />);
  const legal = within(screen.getByRole('main')).getByRole('navigation', { name: 'Документы AudioMask' });
  const audioLinks = within(legal).getAllByRole('link');
  expect(audioLinks.map((link) => link.getAttribute('href'))).toEqual(['/audio-consent', '/audio-policy']);
  for (const link of audioLinks) expect(link).toHaveAttribute('target', '_blank');
  const file = screen.getByLabelText('Аудиофайл');
  const select = (name: string) => fireEvent.change(file, { target: { files: [syntheticWav(name)] } });
  const submit = () => user.click(screen.getByRole('button', { name: 'Запустить транскрибацию' }));
  select('first.wav');
  const consent = await screen.findByRole('checkbox', { name: /Даю согласие на обработку собственных данных/ });
  await waitFor(() => expect(consent).toBeEnabled());
  const materials = screen.getByRole('checkbox', { name: /Подтверждаю право на материалы/ });
  const confirm = screen.getByRole('button', { name: 'Подтвердить' });
  expect(consent).not.toBeChecked();
  expect(materials).not.toBeChecked();
  expect(confirm).toBeDisabled();
  await user.click(consent);
  expect(confirm).toBeDisabled();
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
  expect(screen.queryByText('Согласие подтверждено')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Запустить транскрибацию' })).toBeDisabled();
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
    if (url === base + 'audio/status') return Response.json({ active: !revoked || approvals > 1 });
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
  const submit = () => screen.getByRole('button', { name: 'Запустить транскрибацию' });
  await user.click(submit());
  expect(await screen.findByText('Подтвердите обработку аудио и право на материалы заново.')).toBeVisible();
  expect(screen.getByRole('checkbox', { name: /Даю согласие на обработку собственных данных/ })).not.toBeChecked();
  expect(screen.getByRole('checkbox', { name: /Подтверждаю право на материалы/ })).not.toBeChecked();
  expect(submit()).toBeDisabled();
  await user.click(submit());
  expect(approvals).toBe(1);
  expect(fetcher.mock.calls.some(([url]) => url === '/api/asr/transcribe')).toBe(false);
  await confirmAudio(user);
  expect(submit()).toBeEnabled();
  await user.click(submit());
  expect(await screen.findByText('Новый результат')).toBeVisible();
  expect(fetcher.mock.calls.filter(([url]) => url === '/api/asr/transcribe')).toHaveLength(1);
  expect(approvals).toBe(2);
});

it('confirms explicitly, keeps both choices after failure and resets them when approval expires', async () => {
  window.history.replaceState(null, '', '/process');
  let respond!: (result: Response) => void;
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    if (url === base + 'documents') return Response.json(legalCatalog);
    if (url === base + 'audio') return new Promise((resolve) => { respond = resolve; });
    if (url === base + 'audio/status') return Response.json({ active: true });
    return Response.json(null);
  });
  vi.stubGlobal('fetch', fetcher);
  render(<App />);
  fireEvent.change(screen.getByLabelText('Аудиофайл'), { target: { files: [syntheticWav()] } });
  const consent = await screen.findByRole('checkbox', { name: /Даю согласие на обработку собственных данных/ });
  await waitFor(() => expect(consent).toBeEnabled());
  const materials = screen.getByRole('checkbox', { name: /Подтверждаю право на материалы/ });
  fireEvent.click(consent);
  fireEvent.click(materials);
  const confirm = screen.getByRole('button', { name: 'Подтвердить' });
  expect(confirm).toBeEnabled();
  expect(fetcher.mock.calls.some(([url]) => url === base + 'audio')).toBe(false);
  fireEvent.click(confirm);
  expect(screen.getByRole('button', { name: 'Подтверждаем…' })).toBeDisabled();
  expect(screen.queryByText('Согласие подтверждено')).not.toBeInTheDocument();
  await waitFor(() => expect(respond).toBeTypeOf('function'));
  await act(async () => respond(Response.json({ detail: 'Попробуйте ещё раз.' }, { status: 503 })));
  expect(screen.getByRole('alert')).toHaveTextContent('Попробуйте ещё раз.');
  expect(consent).toBeChecked();
  expect(materials).toBeChecked();
  expect(confirm).toBeEnabled();

  vi.useFakeTimers();
  try {
    await act(async () => fireEvent.click(confirm));
    await act(async () => respond(Response.json({
      token: 'confirmed', expires: Math.floor(Date.now() / 1000) + 1800,
    })));
    expect(screen.getByText('Согласие подтверждено')).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(1800 * 1000));
    expect(screen.queryByText('Согласие подтверждено')).not.toBeInTheDocument();
    expect(screen.getByText('Срок подтверждения обработки аудио истёк.')).toBeVisible();
    expect(consent).not.toBeChecked();
    expect(materials).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Запустить транскрибацию' })).toBeDisabled();
    expect(fetcher.mock.calls.filter(([url, init]) => url === base + 'audio' && init?.method === 'POST')).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});

it('ignores a successful approval response for a replaced file', async () => {
  window.history.replaceState(null, '', '/process');
  let respond!: (result: Response) => void;
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (url) => {
    if (url === base + 'documents') return Response.json(legalCatalog);
    if (url === base + 'audio') return new Promise((resolve) => { respond = resolve; });
    return Response.json(null);
  }));
  const user = userEvent.setup();
  render(<App />);
  const file = screen.getByLabelText('Аудиофайл');
  fireEvent.change(file, { target: { files: [syntheticWav('first.wav')] } });
  const consent = await screen.findByRole('checkbox', { name: /Даю согласие на обработку собственных данных/ });
  await waitFor(() => expect(consent).toBeEnabled());
  await user.click(consent);
  await user.click(screen.getByRole('checkbox', { name: /Подтверждаю право на материалы/ }));
  await user.click(screen.getByRole('button', { name: 'Подтвердить' }));
  await waitFor(() => expect(respond).toBeTypeOf('function'));
  fireEvent.change(file, { target: { files: [syntheticWav('second.wav')] } });
  await act(async () => respond(Response.json({ token: 'old-file' })));
  expect(screen.getByText('second.wav')).toBeVisible();
  expect(consent).not.toBeChecked();
  expect(screen.getByRole('button', { name: 'Подтвердить' })).toBeDisabled();
  expect(screen.queryByText('Согласие подтверждено')).not.toBeInTheDocument();
});

