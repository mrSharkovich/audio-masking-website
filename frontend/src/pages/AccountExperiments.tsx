import { useState } from 'react';
import { qualityComparisons, qualityMetrics } from '../adapters/httpQuality';
import type { QualityComparison } from '../adapters/httpQuality';
import type { Dashboard, Experiment } from '../adapters/httpAccount';
import { SaveFileButton } from '../components/SaveFileButton';
import { dateLabel, exportResults, missing, modeLabels, modelLabels, pairLabels, recordingLabels, resultColumns, resultRows, statusLabels } from './accountResults';

export function ExperimentDetails({ experiment, remove }: { experiment: Experiment; remove?: () => void }) {
  return <details className="account-experiment">
    <summary><strong>{experiment.filename}</strong> <span>{dateLabel(experiment.created_at)} · {statusLabels[experiment.status]}</span></summary>
    <div className="account-stack">
      <dl className="account-details">
        <div><dt>Формат</dt><dd>{experiment.format?.toUpperCase() ?? missing}</dd></div>
        <div><dt>Длительность</dt><dd>{experiment.duration === null ? missing : `${experiment.duration.toLocaleString('ru-RU', { maximumFractionDigits: 3 })} с`}</dd></div>
        <div><dt>Режим</dt><dd>{experiment.mode ? modeLabels[experiment.mode] : missing}</dd></div>
        <div><dt>Выбранная матрица</dt><dd>{experiment.selected_matrix ?? missing}</dd></div>
        <div><dt>Применённая матрица</dt><dd>{experiment.applied_matrix ?? missing}</dd></div>
      </dl>
      <h3>Оценки качества</h3>
      {qualityComparisons.map((pair) => <div key={pair}><strong>{pairLabels[pair]}</strong><ul>
        {qualityMetrics.map((metric) => {
          const score = experiment.quality[pair]?.[metric];
          return <li key={metric}>{metric === 'ViSQOL_LATTICE' ? 'ViSQOL с решёткой' : metric} · {score?.status === 'success'
            ? score.value.toLocaleString('ru-RU') : score?.message ?? missing}</li>;
        })}
      </ul></div>)}
      <h3>Транскрибации</h3>
      {experiment.transcripts.length ? experiment.transcripts.map((item) =>
        <div key={item.recording + item.model}>
          <strong>{recordingLabels[item.recording]} · {modelLabels[item.model] ?? item.model}</strong>
          <p className="account-prewrap">{item.text.trim() || 'Речь не распознана.'}</p>
        </div>) : <p>{missing}</p>}
      {remove ? <button className="button secondary account-delete" onClick={remove}>Удалить эксперимент</button> : null}
    </div>
  </details>;
}

export function AccountExperiments({ data, table, onDelete }: {
  data: Dashboard; table: boolean; onDelete: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState('');
  const [status, setStatus] = useState('');
  const [matrix, setMatrix] = useState('');
  const [sort, setSort] = useState<'new' | 'old' | 'name' | 'matrix' | typeof qualityMetrics[number]>('new');
  const [pair, setPair] = useState<QualityComparison | ''>('');
  const [selection, setSelection] = useState<string[]>([]);
  const [compare, setCompare] = useState(false);
  const [deleting, setDeleting] = useState<string>();
  const matrices = [...new Set(data.experiments.flatMap((item) =>
    [item.selected_matrix, item.applied_matrix].filter((size) => size !== null)))].sort((a, b) => a - b);
  const visible = data.experiments.filter((item) => item.filename.toLocaleLowerCase('ru-RU').includes(query.trim().toLocaleLowerCase('ru-RU'))
    && (!mode || mode === item.mode) && (!status || status === item.status)
    && (!matrix || [item.selected_matrix, item.applied_matrix].some((size) => size === Number(matrix)))
    && (!compare || selection.includes(item.id)));
  if (sort === 'old') visible.reverse();
  if (sort === 'name') visible.sort((a, b) => a.filename.localeCompare(b.filename, 'ru'));
  if (sort === 'matrix') visible.sort((a, b) => (b.applied_matrix ?? -1) - (a.applied_matrix ?? -1));
  if (sort === 'PESQ' || sort === 'ViSQOL' || sort === 'ViSQOL_LATTICE') {
    const rating = (item: Experiment) => {
      const score = item.quality[pair || 'masked']?.[sort];
      return score?.status === 'success' ? score.value : -1;
    };
    visible.sort((a, b) => rating(b) - rating(a));
  }
  const selectedCount = visible.filter((item) => selection.includes(item.id)).length;
  const rows = table ? resultRows(visible, data.notes, pair ? [pair] : qualityComparisons) : [];
  const exportRows = selectedCount ? rows.filter((row) => selection.includes(row.id)) : rows;

  if (!data.experiments.length) return <p>История пока пуста. <a href="/process">Перейти к обработке</a></p>;
  return <div className="account-stack">
    <div className="account-filters">
      <label>Название записи<input type="search" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      <label>Режим<select value={mode} onChange={(event) => setMode(event.target.value)}>
        <option value="">Все режимы</option>{Object.entries(modeLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>Статус<select value={status} onChange={(event) => setStatus(event.target.value)}>
        <option value="">Все статусы</option>{Object.entries(statusLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>Размер матрицы<select value={matrix} onChange={(event) => setMatrix(event.target.value)}>
        <option value="">Любой размер</option>{matrices.map((size) => <option key={size}>{size}</option>)}
      </select></label>
      <label>Сортировка<select value={sort} onChange={(event) => setSort(event.target.value as typeof sort)}>
        <option value="new">Сначала новые</option><option value="old">Сначала старые</option>
        <option value="name">По названию</option><option value="matrix">По применённой матрице</option>
        {table ? <>
          <option value="PESQ">По PESQ</option><option value="ViSQOL">По ViSQOL</option>
          <option value="ViSQOL_LATTICE">По ViSQOL с решёткой</option>
        </> : null}
      </select></label>
      {table ? <label>Пара сравнения<select value={pair} onChange={(event) => setPair(event.target.value as typeof pair)}>
        <option value="">Все пары</option>{qualityComparisons.map((key) => <option key={key} value={key}>{pairLabels[key]}</option>)}
      </select></label> : null}
    </div>
    {table && !pair && (sort === 'PESQ' || sort === 'ViSQOL' || sort === 'ViSQOL_LATTICE')
      ? <p className="small-note">Оценки отсортированы по паре «Оригинал — маскированная».</p> : null}
    {table ? <div className="account-actions">
      <button className="button secondary" disabled={!compare && selectedCount < 2} onClick={() => setCompare(!compare)}>
        {compare ? 'Показать все эксперименты' : 'Сравнить выбранные'}
      </button>
      {selection.length ? <button className="text-button" onClick={() => { setSelection([]); setCompare(false); }}>Сбросить выбор</button> : null}
      <SaveFileButton label="Экспорт CSV" filename="audiomask-experiments.csv" extension=".csv" showLabel
        content={exportRows.length ? () => exportResults(exportRows, 'csv') : undefined} />
      <SaveFileButton label="Экспорт Markdown" filename="audiomask-experiments.md" extension=".md" showLabel
        content={exportRows.length ? () => exportResults(exportRows, 'md') : undefined} />
      <span role="status">{`Выбрано в таблице: ${selectedCount}`}</span>
    </div> : null}
    {!visible.length ? <p role="status">По заданным параметрам ничего не найдено.</p> : table
      ? <div className="account-table-wrap" role="region" aria-label="Таблица результатов экспериментов" tabIndex={0}>
        <table className="account-table">
          <thead><tr><th scope="col">Выбор</th>{resultColumns.map((column) => <th key={column} scope="col">{column}</th>)}</tr></thead>
          <tbody>{rows.map(({ id, pair: rowPair, cells }, index) =>
            <tr key={id + rowPair}>
              <td>{!index || rows[index - 1].id !== id ? <input type="checkbox"
                aria-label={`Выбрать эксперимент ${cells[0]} от ${cells[1]}`} checked={selection.includes(id)}
                onChange={(event) => {
                  const checked = event.target.checked;
                  setSelection((items) => checked ? [...items, id] : items.filter((item) => item !== id));
                }} /> : null}</td>
              {cells.map((cell, column) => column === 0 ? <th key={column} scope="row">{cell}</th> : <td key={column}>{cell}</td>)}
            </tr>)}</tbody>
        </table>
      </div> : visible.map((experiment) => <div key={experiment.id}>
        <ExperimentDetails experiment={experiment} remove={() => setDeleting(experiment.id)} />
        {deleting === experiment.id ? <div className="account-actions" role="group" aria-label="Подтверждение удаления">
          <span>Удалить эксперимент «{experiment.filename}»? Его заметки останутся самостоятельными.</span>
          <button className="button secondary account-delete" onClick={() => { onDelete(experiment.id); setDeleting(undefined); }}>Подтвердить удаление</button>
          <button className="text-button" onClick={() => setDeleting(undefined)}>Отмена</button>
        </div> : null}
      </div>)}
  </div>;
}

