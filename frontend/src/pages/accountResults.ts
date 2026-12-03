import { qualityComparisons, qualityMetrics } from '../adapters/httpQuality';
import type { QualityComparison } from '../adapters/httpQuality';
import type { AccountNote, Experiment } from '../adapters/httpAccount';
import type { MetricName } from '../types/audio';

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
export const metricLabels = { PESQ: 'PESQ', ViSQOL: 'ViSQOL', ViSQOL_LATTICE: 'ViSQOL с решётками' };
export const languageLabels = { ru: 'Русский', en: 'Английский' };

export function qualityValue(experiment: Experiment, pair: QualityComparison, metric: MetricName, absent = missing) {
  const score = experiment.quality[pair]?.[metric];
  return score?.status === 'success' ? score.value : score?.status === 'error' ? 'Ошибка расчёта'
    : score?.status === 'unavailable' ? 'Недоступно' : absent;
}

export function transcriptLabel(item: Experiment['transcripts'][number]) {
  return `${recordingLabels[item.recording]} · ${modelLabels[item.model] ?? item.model} · ${languageLabels[item.language]}`;
}
export const dateLabel = (value: string) => new Date(value).toLocaleString('ru-RU');

export const resultColumns = [
  'Запись', 'Дата эксперимента', 'Статус', 'Режим', 'Выбранная матрица', 'Применённая матрица',
  'Пара сравнения', ...qualityMetrics.map((metric) => metricLabels[metric]), 'GigaAM', 'Whisper', 'Заметки',
  'Другие модели распознавания', 'Формат', 'Длительность (с)', 'ID эксперимента',
];

export function resultRows(experiments: Experiment[], notes: AccountNote[], pairs = qualityComparisons as readonly QualityComparison[]) {
  const notesByExperiment = new Map<string, string[]>();
  for (const note of notes) {
    if (!note.experiment_id) continue;
    const texts = notesByExperiment.get(note.experiment_id) ?? [];
    texts.push(note.text);
    notesByExperiment.set(note.experiment_id, texts);
  }
  const modelText = (transcripts: Experiment['transcripts']) => transcripts.map((item) =>
    `${transcriptLabel(item)}: ${item.text.trim() ? item.text : 'Речь не распознана.'}`).join('\n') || missing;
  return experiments.flatMap((experiment) => pairs.map((pair) => ({
    id: experiment.id,
    pair,
    cells: [
      experiment.filename, dateLabel(experiment.created_at), statusLabels[experiment.status],
      experiment.mode ? modeLabels[experiment.mode] : missing,
      experiment.selected_matrix ?? missing, experiment.applied_matrix ?? missing, pairLabels[pair],
      ...qualityMetrics.map((metric) => qualityValue(experiment, pair, metric)),
      ...['gigaam-multi', 'whisper'].map((model) => modelText(experiment.transcripts.filter((item) => item.model === model))),
      notesByExperiment.get(experiment.id)?.join('\n') ?? missing,
      modelText(experiment.transcripts.filter(({ model }) => model !== 'gigaam-multi' && model !== 'whisper')),
      experiment.format ?? missing, experiment.duration ?? missing, experiment.id,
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
  const markdown = (value: string | number) => String(value)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/[\\|`*_[\]~]/g, '\\$&')
    .replace(/\r\n|\r|\n/g, '<br>');
  const lines = values.map((row) => '| ' + row.map(markdown).join(' | ') + ' |');
  lines.splice(1, 0, '| ' + resultColumns.map(() => '---').join(' | ') + ' |');
  return lines.join('\n') + '\n';
}

