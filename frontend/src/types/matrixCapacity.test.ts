import { expect, it } from 'vitest';
import { matrixSizes } from './audio';
import { estimatePreparedSamples, minimumMatrixSize, readPreparedPcmSamples } from './matrixCapacity';
import { syntheticPcmWav, syntheticWav } from '../test/audio';

it.each(matrixSizes)('uses %i at its exact capacity and moves to the next size above it', (size) => {
  const capacity = size * size;
  expect(minimumMatrixSize(capacity - 1)).toBe(size);
  expect(minimumMatrixSize(capacity)).toBe(size);
  expect(minimumMatrixSize(capacity + 1)).toBe(matrixSizes[matrixSizes.indexOf(size) + 1] ?? 512);
});

it.each([
  [16, 4], [17, 8], [16384, 128], [16385, 256], [60640, 256],
  [65536, 256], [65537, 512], [262144, 512],
])('recommends the matrix for %i prepared samples', (samples, size) => {
  expect(minimumMatrixSize(samples)).toBe(size);
});

it.each([
  [16000, 1, 16, 16, 4],
  [16000, 2, 17, 17, 8],
  [48000, 2, 49152, 16384, 128],
  [48000, 2, 49153, 16385, 256],
  [44100, 1, 180633, 65536, 256],
  [44100, 1, 180634, 65537, 512],
])('uses %i Hz, %i channels and %i frames to compute prepared PCM samples', async (rate, channels, frames, expected, size) => {
  const file = await syntheticPcmWav(frames, 'fixture.wav', rate, channels);
  const samples = await readPreparedPcmSamples(file, new AbortController().signal);
  expect(samples).toBe(expected);
  expect(minimumMatrixSize(samples!)).toBe(size);
});

it('cancels a header read before using its data', async () => {
  const controller = new AbortController();
  const result = readPreparedPcmSamples(syntheticWav(), controller.signal);
  controller.abort();
  expect(await result).toBeNull();
});

it('uses the smallest matrix for one sample', () => {
  expect(minimumMatrixSize(1)).toBe(4);
});

it('counts frames after normalizing a PCM WAV from 8 to 16 kHz', async () => {
  const { signal } = new AbortController();
  expect(await readPreparedPcmSamples(syntheticWav(), signal)).toBe(16000);
});

it('uses the 16 kHz sample count for the 3.79 second example', async () => {
  const { signal } = new AbortController();
  const samples = await readPreparedPcmSamples(await syntheticPcmWav(30320), signal);
  expect(samples).toBe(60640);
  expect(estimatePreparedSamples(3.79)).toBe(60640);
  expect(minimumMatrixSize(samples!)).toBe(256);
});

it.each([NaN, Infinity, 0, -1])('leaves the estimate unknown for a duration of %s', (duration) => {
  expect(estimatePreparedSamples(duration)).toBeNull();
});

it('caps an overcapacity estimate at the maximum supported matrix', () => {
  expect(minimumMatrixSize(512 ** 2 + 16000)).toBe(512);
});

it('does not infer an exact sample count from the extension alone', async () => {
  const { signal } = new AbortController();
  expect(await readPreparedPcmSamples(new File(['invalid audio'], 'fixture.wav'), signal)).toBeNull();
});
