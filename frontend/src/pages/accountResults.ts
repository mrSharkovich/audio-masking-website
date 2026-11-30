import { qualityComparisons, qualityMetrics } from '../adapters/httpQuality';
import type { QualityComparison } from '../adapters/httpQuality';
import type { AccountNote, Experiment } from '../adapters/httpAccount';

export const pairLabels: Record<QualityComparison, string> = {
  masked: 'Оригинал — маскированная',
  demasked: 'Оригинал — демаскированная',
  masked_demasked: 'Маскированная — демаскированная',
};

export const statusLabels = {
  completed: 'Завершено', test: 'Тестовая обработка', failed: 'Ошибка', cancelled: 'Отменено',
  transcription: 'Транскрибация без маскирования',
};

export const modeLabels = { 'one-sided': 'Односторонний', 'two-sided': 'Двухсторонний' };
export const modelLabels: Record<string, string> = { 'gigaam-multi': 'GigaAM-Multilingual CTC 220M', whisper: 'Whisper small multilingual' };
export const recordingLabels = { original: 'Оригинал', masked: 'Маскированная', demasked: 'Демаскированная' };
export const missing = 'Нет данных';
export const dateLabel = (value: string) => new Date(value).toLocaleString('ru-RU');

export const resultColumns = [
  'Запись', 'Дата эксперимента', 'Статус', 'Режим', 'Выбранная матрица', 'Применённая матрица',
  'Пара сравнения', 'PESQ', 'ViSQOL', 'ViSQOL с решёткой', 'GigaAM', 'Whisper', 'Заметки',
];

export function resultRows(experiments: Experiment[], notes: AccountNote[], pairs = qualityComparisons as readonly QualityComparison[]) {
  const notesByExperiment = new Map<string, string[]>();
  for (const note of notes) {
    if (!note.experiment_id) continue;
    const texts = notesByExperiment.get(note.experiment_id) ?? [];
    texts.push(note.text);
    notesByExperiment.set(note.experiment_id, texts);
  }
  return experiments.flatMap((experiment) => pairs.map((pair) => ({
    id: experiment.id,
    pair,
    cells: [
      experiment.filename, dateLabel(experiment.created_at), statusLabels[experiment.status],
      experiment.mode ? modeLabels[experiment.mode] : missing,
      experiment.selected_matrix ?? missing, experiment.applied_matrix ?? missing, pairLabels[pair],
      ...qualityMetrics.map((metric) => {
        const score = experiment.quality[pair]?.[metric];
        return score?.status === 'success' ? score.value : score?.status === 'error' ? 'Ошибка расчёта'
          : score?.status === 'unavailable' ? 'Недоступно' : missing;
      }),
      ...['gigaam-multi', 'whisper'].map((model) => {
        const entries = experiment.transcripts.filter((item) => item.model === model);
        return entries.some((item) => item.text.trim()) ? 'Есть текст' : entries.length ? 'Речь не распознана' : missing;
      }),
      notesByExperiment.get(experiment.id)?.join('\n') ?? missing,
    ],
  })));
}

export function exportResults(rows: ReturnType<typeof resultRows>, format: 'csv' | 'md') {
  const values = [resultColumns, ...rows.map(({ cells }) => cells)];
  if (format === 'csv') {
    return '\uFEFF' + values.map((row) => row.map((value) => {
      const escaped = typeof value === 'string' && /^(?:\s*[=+\-@]|[\t\r\n])/.test(value) ? "'" + value : String(value);
      return '"' + escaped.replaceAll('"', '""') + '"';
    }).join(',')).join('\r\n') + '\r\n';
  }
  const markdown = (value: string | number) => String(value).replace(/[\r\n]+/g, ' ')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/[\\|`*_[\]~]/g, '\\$&');
  const lines = values.map((row) => '| ' + row.map(markdown).join(' | ') + ' |');
  lines.splice(1, 0, '| ' + resultColumns.map(() => '---').join(' | ') + ' |');
  return lines.join('\n') + '\n';
}

