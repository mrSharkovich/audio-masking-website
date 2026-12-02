import { AudioConfirmationError, type AudioAuthorization } from './httpLegal';
import { historyHeaders, reportHistoryFailure } from './httpAccount';
import { asrConfigurations, emptyTranscriptionTitle } from '../types/audio';
import type { OperationValue, TranscriptionAdapter } from '../types/audio';

const audioMessage = 'Не удалось декодировать аудио. Проверьте формат, целостность записи и настройки FFmpeg.';
const failure = (message: string): OperationValue<string> => ({ status: 'error', message });
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

function httpError(status: number, body: unknown): OperationValue<string> {
  const code = object(body) && object(body.error) ? body.error.code : undefined;
  switch (status) {
    case 400: return failure('Некорректный запрос распознавания. Проверьте файл и язык.');
    case 408: return failure('Истекло время загрузки аудиофайла на сервер. Повторите запрос.');
    case 413: return failure('Аудиофайл превышает допустимый размер загрузки.');
    case 415: return failure(audioMessage);
    case 422: return failure('Не удалось проверить аудиофайл или язык. Выберите непустую аудиозапись и язык ru или en.');
    case 503:
      return { status: 'unavailable', message: code === 'asr_busy' ? 'Локальное распознавание занято. Повторите запрос позже.'
        : code === 'audio_preparation_unavailable' ? 'Преобразование аудио на сервере недоступно.'
          : 'Локальная ASR-модель пока не подключена или недоступна.' };
    case 504: return failure('Превышено время распознавания на сервере. Повторите запрос позже.');
    case 502: return failure('Не удалось получить результат локального распознавания. Проверьте доступность backend.');
    default: return failure('Сервер не смог выполнить распознавание. Повторите запрос позже.');
  }
}

export function createHttpTranscriptionAdapter({ timeoutMs = 180000, fetcher, authorize }: {
  timeoutMs?: number; fetcher?: typeof fetch; authorize?: AudioAuthorization;
} = {}): TranscriptionAdapter {
  return {
    async transcribe(audio, language, signal, history) {
      const controller = new AbortController();
      const abort = () => controller.abort();
      let timedOut = false;
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) controller.abort();
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
      let onAbort = () => {};
      const cancellation = new Promise<never>((_, reject) => {
        onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
        controller.signal.addEventListener('abort', onAbort, { once: true });
        if (controller.signal.aborted) onAbort();
      });
      const send = async (): Promise<OperationValue<string>> => {
        if (!audio.size) return failure('Аудиофайл пуст. Выберите другую запись.');
        controller.signal.throwIfAborted();
        const confirmation = authorize ? await authorize('asr', controller.signal) : {};
        controller.signal.throwIfAborted();
        const form = new FormData();
        form.append('file', audio, audio instanceof File ? audio.name : 'audio');
        form.append('language', language);
        const response = await (fetcher ?? fetch)('/api/asr/transcribe', {
          method: 'POST', body: form, signal: controller.signal,
          headers: { ...historyHeaders(history?.experimentId, history?.recording), ...confirmation },
        });
        reportHistoryFailure(response);
        let body: unknown;
        try { body = await response.json(); }
        catch { if (response.ok) return failure('Сервер вернул некорректный ответ распознавания.'); }
        if (!response.ok) {
          if (object(body) && object(body.error) && body.error.code === 'audio_confirmation_required'
            && typeof body.error.message === 'string') return failure(body.error.message);
          return httpError(response.status, body);
        }
        if (!object(body) || body.language !== language || body.model !== asrConfigurations[language].model || typeof body.text !== 'string') {
          return failure('Сервер вернул некорректный ответ распознавания.');
        }
        return body.text.trim() ? { status: 'success', value: body.text }
          : { status: 'empty', message: emptyTranscriptionTitle };
      };
      try {
        return await Promise.race([send(), cancellation]);
      } catch (error) {
        if (timedOut) return failure('Истекло время ожидания ответа backend. Повторите запрос позже.');
        if (controller.signal.aborted) return failure('Запрос распознавания отменён.');
        if (error instanceof AudioConfirmationError) return failure(error.message);
        return failure('Не удалось связаться с локальным backend. Проверьте, что сервер запущен.');
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        controller.signal.removeEventListener('abort', onAbort);
      }
    },
  };
}
