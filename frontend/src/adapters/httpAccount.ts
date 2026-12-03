import type { QualityScores } from './httpQuality';
import type { AudioLanguage, MaskingOptions, TranscriptSource } from '../types/audio';

export interface AccountUser { id: number; name: string; email: string }
export interface AccountNote {
  id: string;
  experiment_id: string | null;
  text: string;
  created_at: string;
  updated_at: string;
}
export interface Experiment {
  id: string;
  filename: string;
  format: string | null;
  duration: number | null;
  created_at: string;
  status: 'completed' | 'test' | 'failed' | 'cancelled' | 'transcription';
  mode: MaskingOptions['mode'] | null;
  selected_matrix: number | null;
  applied_matrix: number | null;
  quality: QualityScores;
  transcripts: { recording: TranscriptSource; model: string; language: AudioLanguage; text: string }[];
}
export interface Dashboard {
  experiments: Experiment[];
  notes: AccountNote[];
  next_offset?: number;
  next_notes_offset?: number;
  linked_notes?: AccountNote[];
  linked_notes_truncated?: boolean;
  summary?: { processed: number; tests: number; assessments: number; transcripts: number };
}

export function readExperimentNotes(id: string, offset: number, signal?: AbortSignal) {
  return accountRequest<{ notes: AccountNote[]; next_offset: number | null }>(
    `experiments/${encodeURIComponent(id)}/notes?offset=${offset}`, 'GET', undefined, signal,
  );
}

export async function readExperimentSelection(ids: string[], signal?: AbortSignal) {
  const requests = [];
  for (let start = 0; start < ids.length; start += 50) {
    const params = new URLSearchParams(ids.slice(start, start + 50).map((id) => ['ids', id]));
    requests.push(accountRequest<Dashboard>(`experiments/selection?${params}`, 'GET', undefined, signal));
  }
  return Promise.all(requests);
}

export function historyHeaders(experiment?: string, recording?: TranscriptSource): Record<string, string> {
  return {
    'X-AudioMask-Request': '1',
    ...(experiment ? { 'X-AudioMask-Experiment': experiment } : {}),
    ...(recording ? { 'X-AudioMask-Recording': recording } : {}),
  };
}

export function reportHistoryFailure(response: Response) {
  if (response.headers?.get('X-AudioMask-History') === 'error') {
    window.dispatchEvent(new Event('audiomask-history-error'));
  }
}

export async function currentAccount(signal: AbortSignal): Promise<AccountUser | null> {
  const user = await accountRequest<AccountUser | null>('session', 'GET', undefined, signal);
  if (user !== null && (typeof user.id !== 'number' || typeof user.name !== 'string' || typeof user.email !== 'string')) {
    throw new Error('Сервер вернул некорректные данные сессии.');
  }
  return user;
}

export class AccountRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function accountRequest<T>(path: string, method = 'GET', data?: object, signal?: AbortSignal, headers?: Record<string, string>): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/account/${path}`, {
      method, signal, cache: 'no-store',
      headers: { ...historyHeaders(), ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: data ? JSON.stringify(data) : undefined,
    });
  } catch {
    throw new Error('Не удалось связаться с сервером личного кабинета.');
  }
  if (response.status === 204) return undefined as T;
  const body = await response.json().catch(() => undefined);
  if (!response.ok || body === undefined) {
    throw new AccountRequestError(body?.error?.message ?? (typeof body?.detail === 'string' ? body.detail
      : 'Личный кабинет временно недоступен.'), response.status);
  }
  return body as T;
}




