import { matrixSizes } from './audio';

const preparedRate = 16000;

export function minimumMatrixSize(samples: number) {
  if (!Number.isFinite(samples) || samples <= 0) return undefined;
  return matrixSizes.find((size) => size * size >= samples) ?? matrixSizes[matrixSizes.length - 1];
}

export function estimatePreparedSamples(duration: number) {
  const samples = Math.ceil(duration * preparedRate);
  return Number.isFinite(samples) && samples > 0 ? samples : null;
}

export function observeAudioDuration(file: File, onDuration: (duration: number) => void) {
  const audio = new Audio();
  const url = URL.createObjectURL(file);
  let active = true;
  function cleanup() {
    if (!active) return;
    active = false;
    audio.removeEventListener('loadedmetadata', readDuration);
    audio.removeEventListener('durationchange', readDuration);
    audio.removeEventListener('error', cleanup);
    audio.removeAttribute('src');
    URL.revokeObjectURL(url);
    audio.load();
  }
  function readDuration() {
    const { duration } = audio;
    if (!active || estimatePreparedSamples(duration) === null) return;
    cleanup();
    onDuration(duration);
  }
  audio.preload = 'metadata';
  audio.addEventListener('loadedmetadata', readDuration);
  audio.addEventListener('durationchange', readDuration);
  audio.addEventListener('error', cleanup);
  audio.src = url;
  return cleanup;
}

function readHeader(file: File, offset: number, length: number, signal: AbortSignal): Promise<DataView | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => reader.abort();
    reader.onload = () => resolve(new DataView(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.onabort = () => resolve(null);
    reader.onloadend = () => signal.removeEventListener('abort', abort);
    reader.readAsArrayBuffer(file.slice(offset, offset + length));
    signal.addEventListener('abort', abort, { once: true });
  });
}

export async function readPreparedPcmSamples(file: File, signal: AbortSignal): Promise<number | null> {
  const header = await readHeader(file, 0, 12, signal);
  if (!header || header.byteLength !== 12 || header.getUint32(0) !== 0x52494646 // RIFF
      || header.getUint32(8) !== 0x57415645 // WAVE
      || header.getUint32(4, true) + 8 !== file.size) return null;

  let format: { rate: number; frameBytes: number } | undefined;
  let dataBytes: number | undefined;
  let offset = 12;
  // Bound local header reads. Unusual layouts can still use media metadata.
  for (let chunks = 0; chunks < 128 && offset < file.size && !signal.aborted; chunks++) {
    const chunk = await readHeader(file, offset, 8, signal);
    if (!chunk || chunk.byteLength !== 8) return null;
    const kind = chunk.getUint32(0);
    const length = chunk.getUint32(4, true);
    const next = offset + 8 + length + length % 2;
    if (next > file.size) return null;
    if (kind === 0x666d7420) { // fmt
      if (format || length < 16) return null;
      const pcm = await readHeader(file, offset + 8, 16, signal);
      if (!pcm || pcm.byteLength !== 16) return null;
      const channels = pcm.getUint16(2, true);
      const rate = pcm.getUint32(4, true);
      const bits = pcm.getUint16(14, true);
      const frameBytes = channels * bits / 8;
      if (pcm.getUint16(0, true) !== 1 || (channels !== 1 && channels !== 2)
          || rate < 8000 || rate > 192000 || ![8, 16, 24, 32].includes(bits)
          || pcm.getUint16(12, true) !== frameBytes) return null;
      format = { rate, frameBytes };
    } else if (kind === 0x64617461) { // data
      if (!format || dataBytes !== undefined) return null;
      dataBytes = length;
    }
    offset = next;
  }
  if (signal.aborted || offset !== file.size || !format || !dataBytes || dataBytes % format.frameBytes) return null;
  // Downmix removes channels, not frames. SciPy resample_poly rounds output length up.
  const frames = dataBytes / format.frameBytes;
  return Math.floor((frames * preparedRate + format.rate - 1) / format.rate);
}
