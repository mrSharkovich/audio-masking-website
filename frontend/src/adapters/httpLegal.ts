import { accountRequest, AccountRequestError } from './httpAccount';

export const legalLinks = [
  { id: 'privacy', label: 'Политика обработки персональных данных' },
  { id: 'consent', label: 'Согласие на обработку данных аккаунта' },
  { id: 'audio-consent', label: 'Согласие на обработку собственных данных в аудио' },
  { id: 'terms', label: 'Пользовательское соглашение' },
  { id: 'audio-policy', label: 'Правила обработки аудиозаписей' },
] as const;

export type DocumentId = typeof legalLinks[number]['id'];
export interface LegalDocument {
  document_id: DocumentId;
  title: string;
  version: number;
  sha256: string;
  published_at: string;
  text: string;
}

export interface ConsentStatus {
  status: 'active' | 'missing' | 'withdrawn' | 'expired' | 'outdated';
  at: string | null;
  expires?: number | null;
  grant_id?: string;
  account_documents_current?: boolean;
  history?: { event_id: string; action: 'withdrawn' | 'consented'; version: number; created_at: string }[];
}

export type AudioOperation = 'masking' | 'quality' | 'asr';
export type AudioAuthorization = (operation: AudioOperation, signal: AbortSignal) => Promise<Record<string, string>>;

export class AudioConfirmationError extends Error {
  constructor(message: string, readonly requiresApproval = false) { super(message); }
}

export function legalDocuments(signal: AbortSignal) {
  return accountRequest<LegalDocument[]>('legal/documents', 'GET', undefined, signal);
}

export function documentChoice(documents: LegalDocument[], id: DocumentId, confirmed: boolean) {
  const document = documents.find((item) => item.document_id === id);
  if (!document) throw new Error('Актуальные документы недоступны. Обновите страницу.');
  return { confirmed, version: document.version, sha256: document.sha256 };
}

async function requestAudioToken(documents: LegalDocument[], operation: AudioOperation | 'approval', approval?: string, signal?: AbortSignal) {
  try {
    const confirmation = await accountRequest<{ token: string; expires?: number }>('legal/audio', 'POST', {
      consent: documentChoice(documents, 'audio-consent', true),
      materials: documentChoice(documents, 'audio-policy', true),
      operation,
      approval,
    }, signal);
    signal?.throwIfAborted();
    if (!confirmation.token) throw new Error('Сервер не выдал подтверждение обработки аудио.');
    return confirmation;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Не удалось подтвердить обработку аудио.';
    throw new AudioConfirmationError(message,
      error instanceof AccountRequestError && (error.status === 409 || error.status === 401));
  }
}

export function readAudioConsent(signal: AbortSignal) {
  return accountRequest<ConsentStatus>('legal/audio/consent', 'GET', undefined, signal);
}

export function grantAudioConsent(documents: LegalDocument[]) {
  return accountRequest<ConsentStatus>('legal/audio/consent', 'POST', {
    consent: documentChoice(documents, 'audio-consent', true),
    materials: documentChoice(documents, 'audio-policy', true),
  });
}

export async function issueAccountAudioConfirmation(operation: AudioOperation, signal: AbortSignal) {
  try {
    const { token } = await accountRequest<{ token: string }>('legal/audio/token', 'POST', { operation }, signal);
    signal.throwIfAborted();
    if (!token) throw new Error('Сервер не выдал разрешение на обработку аудио.');
    return { 'X-AudioMask-Audio-Confirmation': token };
  } catch (failure) {
    throw new AudioConfirmationError(failure instanceof Error ? failure.message : 'Не удалось получить разрешение.',
      failure instanceof AccountRequestError && (failure.status === 401 || failure.status === 409));
  }
}

export function approveAudio(documents: LegalDocument[]) {
  return requestAudioToken(documents, 'approval');
}

export async function readGuestAudioApproval(token: string, signal: AbortSignal) {
  const { active } = await accountRequest<{ active: boolean }>(
    'legal/audio/status', 'GET', undefined, signal, { 'X-AudioMask-Audio-Confirmation': token },
  );
  return active === true;
}

export async function issueAudioConfirmation(documents: LegalDocument[], approval: string, operation: AudioOperation, signal: AbortSignal) {
  const { token } = await requestAudioToken(documents, operation, approval, signal);
  return { 'X-AudioMask-Audio-Confirmation': token };
}
