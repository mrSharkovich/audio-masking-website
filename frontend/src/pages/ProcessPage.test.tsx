import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { ProcessPage } from './ProcessPage';
import { syntheticPcmWav, syntheticWav } from '../test/audio';
import { matrixSizes, type AudioAdapters, type MaskingAvailability } from '../types/audio';
import { confirmAudio, legalCatalog } from '../test/legal';
import * as matrixCapacity from '../types/matrixCapacity';

async function renderStub(availability: MaskingAvailability = 'test', signedIn = false) {
  const run = vi.fn<AudioAdapters['masking']['run']>().mockResolvedValue({ status: 'error', message: 'Ответ заглушки' });
  const adapters: AudioAdapters = {
    masking: { available: async () => availability, run },
    quality: { evaluate: vi.fn() },
    transcription: { transcribe: vi.fn() },
  };
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (url === '/api/account/legal/documents') return Response.json(legalCatalog);
    if (url === '/api/account/legal/audio') return init?.method === 'DELETE'
      ? new Response(null, { status: 204 }) : Response.json({ token: 'fixture-token' });
    if (url === '/api/account/legal/audio/status') return Response.json({ active: true });
    if (url === '/api/account/legal/audio/consent') return Response.json({ status: 'missing', at: null });
    return Response.json({ metrics: {} });
  });
  vi.stubGlobal('fetch', fetcher);
  const view = render(<ProcessPage adapters={adapters} audioLanguage="ru" onAudioLanguageChange={vi.fn()} signedIn={signedIn} />);
  await screen.findByText(availability === 'test' ? 'Маскирование работает в тестовом режиме' : 'Маскирование пока недоступно');
  return { run, fetcher, view, adapters };
}

function choose(file: File) {
  fireEvent.change(screen.getByLabelText('Аудиофайл'), { target: { files: [file] } });
}

it.each(['mp3', 'm4a', 'flac', 'ogg'])('uses an uncertain browser estimate for %s', async (extension) => {
  await renderStub();
  choose(new File(['metadata fixture'], 'fixture.' + extension));
  expect(screen.getByText(/Пока не удалось определить число отсчётов/)).toBeVisible();
  expect(screen.getByRole('button', { name: /Запустить тестовую обработку/ })).toBeDisabled();
  const player = screen.getByLabelText('Предпрослушивание исходной записи');
  Object.defineProperty(player, 'duration', { configurable: true, value: Infinity });
  fireEvent.loadedMetadata(player);
  expect(screen.queryByText(/достаточно матрицы/)).not.toBeInTheDocument();
  Object.defineProperty(player, 'duration', { configurable: true, value: 0.01 });
  fireEvent.durationChange(player);
  const notice = /По приблизительной оценке браузера.*16 × 16/;
  expect(await screen.findByText(notice)).toHaveTextContent('Точное число подготовленных отсчётов может отличаться.');
  await userEvent.setup().selectOptions(screen.getByRole('combobox', { name: 'Размер матрицы маскирования' }), '16');
  expect(screen.queryByText(notice)).not.toBeInTheDocument();
  expect(screen.getByText(/Оценка основана на длительности записи/)).toBeVisible();
});

it.each(['one-sided', 'two-sided'] as const)('submits the unchanged matrix in %s mode', async (mode) => {
  const user = userEvent.setup();
  const { run } = await renderStub();
  const wave = syntheticWav();
  choose(wave);
  const matrix = screen.getByRole('combobox', { name: 'Размер матрицы маскирования' });
  const warning = /Для данной аудиозаписи достаточно матрицы 128 × 128/;
  await user.selectOptions(matrix, '256');
  expect(await screen.findByText(warning)).toHaveTextContent('может увеличить время обработки');
  expect(matrix).toHaveAccessibleDescription(expect.stringMatching(warning));
  await user.selectOptions(matrix, '128');
  expect(screen.queryByText(warning)).not.toBeInTheDocument();
  await user.selectOptions(matrix, '256');
  choose(new File(['unknown duration'], 'replacement.ogg'));
  expect(screen.queryByText(warning)).not.toBeInTheDocument();
  expect(screen.getByText(/Пока не удалось определить число отсчётов/)).toBeVisible();
  expect(matrix).toHaveValue('256');
  choose(wave);
  expect(await screen.findByText(warning)).toBeVisible();
  await user.selectOptions(screen.getByRole('combobox', { name: 'Тип маскирования' }), mode);
  await confirmAudio(user);
  const submit = screen.getByRole('button', { name: /Запустить тестовую обработку/ });
  expect(submit).toBeEnabled();
  await user.click(submit);
  expect(run).toHaveBeenCalledWith(wave, 'unavailable', { mode, matrix: 256 }, expect.any(AbortSignal));
  expect(await screen.findByRole('alert')).toHaveTextContent('Ответ заглушки');
});

it.each([false, true])('shows the local warning while unavailable, signedIn=%s', async (signedIn) => {
  const user = userEvent.setup();
  const { run, fetcher } = await renderStub('unavailable', signedIn);
  if (signedIn) {
    expect(await screen.findByText('Для обработки требуется отдельное аудиосогласие.')).toBeVisible();
    expect(await screen.findByRole('button', { name: 'Дать согласие на обработку аудиозаписей' })).toBeVisible();
  }
  choose(await syntheticPcmWav(30320, '3.79.wav'));
  const matrix = screen.getByRole('combobox', { name: 'Размер матрицы маскирования' });
  expect(within(matrix).getAllByRole('option').map((option) => (option as HTMLOptionElement).value)).toEqual(matrixSizes.map(String));
  expect(screen.getByRole('combobox', { name: 'Тип маскирования' })).toBeEnabled();
  await user.selectOptions(matrix, '512');
  const warning = /Для данной аудиозаписи достаточно матрицы 256 × 256/;
  expect(await screen.findByText(warning)).toBeVisible();
  expect(matrix).toHaveValue('512');
  expect(fetcher.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  if (!signedIn) {
    expect(await screen.findByRole('checkbox', { name: /Даю согласие на обработку собственных данных/ })).not.toBeChecked();
  }

  choose(await syntheticPcmWav(131073, 'over-capacity.wav'));
  expect(screen.queryByText(warning)).not.toBeInTheDocument();
  await waitFor(() => expect(screen.queryByText(/Пока не удалось определить число отсчётов/)).not.toBeInTheDocument());
  expect(screen.queryByText(/достаточно матрицы/)).not.toBeInTheDocument();
  expect(matrix).toHaveValue('512');
  expect(run).not.toHaveBeenCalled();

  choose(syntheticWav());
  expect(await screen.findByText(/достаточно матрицы 128 × 128/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Удалить файл' }));
  expect(screen.queryByText(/достаточно матрицы/)).not.toBeInTheDocument();
  expect(matrix).toHaveValue('512');
});

it('cancels the old analysis, uses the latest matrix and restarts analysis for the same File object', async () => {
  const reads: { file: File; signal: AbortSignal; finish: (samples: number) => void }[] = [];
  vi.spyOn(matrixCapacity, 'readPreparedPcmSamples').mockImplementation((file, signal) =>
    new Promise((finish) => reads.push({ file, signal, finish })));
  await renderStub();
  const first = syntheticWav('same-name.wav');
  const current = syntheticWav('same-name.wav');
  choose(first);
  const oldPlayer = screen.getByLabelText('Предпрослушивание исходной записи');
  const oldUrl = oldPlayer.getAttribute('src');
  Object.defineProperty(oldPlayer, 'duration', { value: 0.001 });
  fireEvent.loadedMetadata(oldPlayer);
  expect(screen.queryByText(/достаточно матрицы/)).not.toBeInTheDocument();

  choose(current);
  expect(reads[0].signal.aborted).toBe(true);
  expect(reads[1].file).toBe(current);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith(oldUrl);
  const matrix = screen.getByRole('combobox', { name: 'Размер матрицы маскирования' });
  await userEvent.setup().selectOptions(matrix, '512');
  expect(screen.queryByText(/достаточно матрицы/)).not.toBeInTheDocument();
  await act(async () => reads[1].finish(65536));
  const warning = /Для данной аудиозаписи достаточно матрицы 256 × 256/;
  expect(screen.getByText(warning).parentElement).toHaveAttribute('aria-live', 'polite');
  expect(screen.getByText(warning).parentElement?.previousElementSibling).toContainElement(matrix);
  await act(async () => reads[0].finish(16));
  fireEvent.loadedMetadata(oldPlayer);
  expect(screen.getByText(warning)).toBeVisible();

  choose(current);
  expect(reads[1].signal.aborted).toBe(true);
  expect(reads[2].file).toBe(current);
  expect(screen.queryByText(warning)).not.toBeInTheDocument();
  expect(matrix).toHaveValue('512');
  await act(async () => reads[2].finish(16384));
  expect(screen.getByText(/достаточно матрицы 128 × 128/)).toBeVisible();
  await userEvent.setup().selectOptions(matrix, '128');
  expect(screen.queryByText(/достаточно матрицы/)).not.toBeInTheDocument();
});

it('retains the browser estimate through adapter changes and guest revocation', async () => {
  const { view, adapters, fetcher } = await renderStub();
  const user = userEvent.setup();
  choose(new File(['fixture'], 'recording.ogg'));
  const player = screen.getByLabelText('Предпрослушивание исходной записи');
  Object.defineProperty(player, 'duration', { value: 0.01 });
  fireEvent.loadedMetadata(player);
  const warning = /По приблизительной оценке браузера.*16 × 16/;
  expect(await screen.findByText(warning)).toBeVisible();
  const unavailable = { ...adapters, masking: { ...adapters.masking, available: async () => 'unavailable' as const } };
  view.rerender(<ProcessPage adapters={unavailable} audioLanguage="ru" onAudioLanguageChange={vi.fn()} />);
  expect(await screen.findByText('Маскирование пока недоступно')).toBeVisible();
  expect(screen.getByText(warning)).toBeVisible();
  await confirmAudio(user);
  await user.click(screen.getByRole('button', { name: 'Отозвать подтверждение' }));
  expect(await screen.findByText('Действующие разрешения на обработку аудио отозваны.')).toBeVisible();
  expect(screen.queryByLabelText('Предпрослушивание исходной записи')).not.toBeInTheDocument();
  expect(screen.getByText(warning)).toBeVisible();
  expect(fetcher.mock.calls.some(([, init]) => init?.body instanceof FormData)).toBe(false);
  expect(screen.queryByText(/Backend подготавливает аудио|FFmpeg/)).not.toBeInTheDocument();
});

it('reads metadata locally if consent is revoked before the player learns the duration', async () => {
  const probe = document.createElement('audio');
  vi.spyOn(probe, 'load').mockImplementation(() => {});
  vi.stubGlobal('Audio', vi.fn(function Audio() { return probe; }));
  await renderStub();
  const user = userEvent.setup();
  choose(new File(['fixture'], 'recording.ogg'));
  await confirmAudio(user);
  await user.click(screen.getByRole('button', { name: 'Отозвать подтверждение' }));
  await waitFor(() => expect(probe).toHaveAttribute('preload', 'metadata'));
  expect(screen.queryByLabelText('Предпрослушивание исходной записи')).not.toBeInTheDocument();
  expect(screen.queryByText(/достаточно матрицы/)).not.toBeInTheDocument();
  const probeUrl = probe.getAttribute('src');
  expect(probeUrl).toMatch(/^blob:/);
  Object.defineProperty(probe, 'duration', { value: 0.01 });
  fireEvent.loadedMetadata(probe);
  expect(screen.getByText(/По приблизительной оценке браузера.*16 × 16/)).toBeVisible();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith(probeUrl);
  expect(probe).not.toHaveAttribute('src');
});
