import { createDemoTone } from '../adapters/demoAudio';

// Independent synthetic PCM WAV; no recordings, transcripts, or dataset assets.
export const syntheticWav = (name = 'fixture.wav') => new File([createDemoTone()], name, { type: 'audio/wav' });
export async function syntheticPcmWav(frames: number, name = 'pcm.wav', rate = 8000, channels = 1) {
  const header = await readBytes(createDemoTone().slice(0, 44));
  const view = new DataView(header);
  const frameBytes = channels * 2;
  const dataBytes = frames * frameBytes;
  view.setUint32(4, 36 + dataBytes, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * frameBytes, true);
  view.setUint16(32, frameBytes, true);
  view.setUint32(40, dataBytes, true);
  return new File([header, new Uint8Array(dataBytes)], name, { type: 'audio/wav' });
}

export const readBytes = (blob: Blob) => new Promise<ArrayBuffer>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result as ArrayBuffer);
  reader.onerror = reject;
  reader.readAsArrayBuffer(blob);
});
