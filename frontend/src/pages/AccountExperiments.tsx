import { useEffect, useState } from 'react';
import { accountRequest } from '../adapters/httpAccount';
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

export function AccountExperiments({ data, table, updating = false, onDelete }: {
  data: Dashboard; table: boolean; updating?: boolean; onDelete: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState('');
  const [status, setStatus] = useState('');
  const [matrix, setMatrix] = useState('');
  const [sort, setSort] = useState<'new' | 'old' | 'name' | 'matrix' | typeof qualityMetrics[number]>('new');
  const [pair, setPair] = useState<QualityComparison | ''>('');
  const [selection, setSelection] = useState<string[]>([]);
  const [verified, setVerified] = useState<{ page: Dashboard; key: string; results?: Dashboard[] }>();
  const [compare, setCompare] = useState(false);
  const [deleting, setDeleting] = useState<string>();
  const matrices = [...new Set(data.experiments.flatMap((item) =>
    [item.selected_matrix, item.applied_matrix].filter((size) => size !== null)))].sort((a, b) => a - b);
  const pageExperiments = new Map(data.experiments.map((experiment) => [experiment.id, experiment]));
  const offPageKey = selection.filter((id) => !pageExperiments.has(id)).join(',');
  useEffect(() => {
    if (!offPageKey || updating) return;
    const controller = new AbortController();
    const ids = offPageKey.split(',');
    const requests = [];
    for (let start = 0; start < ids.length; start += 50) {
      const params = new URLSearchParams(ids.slice(start, start + 50).map((id) => ['ids', id]));
      requests.push(accountRequest<Dashboard>(`experiments/selection?${params}`, 'GET', undefined, controller.signal));
    }
    void Promise.all(requests).then((results) => {
      if (!controller.signal.aborted) setVerified({ page: data, key: offPageKey, results });
    }).catch(() => {
      if (!controller.signal.aborted) setVerified({ page: data, key: offPageKey });
    });
    return () => controller.abort();
  }, [data, offPageKey, updating]);
  const verification = verified?.page === data && verified.key === offPageKey ? verified : undefined;
  const selectionReady = !updating && (!offPageKey || Boolean(verification?.results));
  const otherPages = verification?.results ?? [];
  const selectedById = new Map(otherPages.flatMap((page) => page.experiments).map((experiment) => [experiment.id, experiment]));
  const selected = selection.flatMap((id) => {
    const experiment = pageExperiments.get(id) ?? selectedById.get(id);
    return experiment ? [experiment] : [];
  });
  const selectedIds = new Set(selected.map((experiment) => experiment.id));
  const pageNotes = data.linked_notes ?? data.notes;
  const comparing = compare && selectionReady && selected.length >= 2;
  const candidates = compare ? comparing ? selected : [] : data.experiments;
  const visible = candidates.filter((item) => item.filename.toLocaleLowerCase('ru-RU').includes(query.trim().toLocaleLowerCase('ru-RU'))
    && (!mode || mode === item.mode) && (!status || status === item.status)
    && (!matrix || [item.selected_matrix, item.applied_matrix].some((size) => size === Number(matrix))));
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
  const selectedCount = visible.filter((item) => selectedIds.has(item.id)).length;
  const rows = table ? resultRows(visible, comparing ? [...pageNotes, ...otherPages.flatMap((page) => page.linked_notes ?? page.notes)] : pageNotes,
    pair ? [pair] : qualityComparisons) : [];
  const selectionMissing = selectionReady && selected.length < selection.length;
  const exportRows = selectedCount ? rows.filter((row) => selectedIds.has(row.id)) : selectionMissing ? [] : rows;

  if (!data.experiments.length && !compare) return <p>История пока пуста. <a href="/process">Перейти к обработке</a></p>;
  return <div className="account-stack">
    <p className="small-note">Фильтры применяются к текущей странице или выбранным экспериментам в режиме сравнения.</p>
    {table && (data.linked_notes_truncated || (comparing && otherPages.some((page) => page.linked_notes_truncated))) ? <p className="small-note">В таблице показаны последние заметки к экспериментам страницы. Все заметки доступны в разделе «Заметки» и в JSON-выгрузке.</p> : null}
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
      <button className="button secondary" disabled={!compare && (!selectionReady || selected.length < 2)} onClick={() => setCompare(!compare)}>
        {compare ? 'Показать все эксперименты' : 'Сравнить выбранные'}
      </button>
      {selection.length ? <button className="text-button" onClick={() => { setSelection([]); setCompare(false); }}>Сбросить выбор</button> : null}
      <SaveFileButton label="Экспорт CSV" filename="audiomask-experiments.csv" extension=".csv" showLabel
        content={selectionReady && exportRows.length ? () => exportResults(exportRows, 'csv') : undefined} />
      <SaveFileButton label="Экспорт Markdown" filename="audiomask-experiments.md" extension=".md" showLabel
        content={selectionReady && exportRows.length ? () => exportResults(exportRows, 'md') : undefined} />
      <span role="status">{`Выбрано в таблице: ${selected.length}`}</span>
      {offPageKey && !selectionReady ? <p role="status">{verification && !verification.results
        ? 'Не удалось обновить выбранные эксперименты. Сбросьте выбор или обновите историю.'
        : 'Обновляем выбранные эксперименты…'}</p> : null}
      {selectionMissing ? <p role="status">Некоторые выбранные эксперименты удалены или недоступны.</p> : null}
    </div> : null}
    {!visible.length ? <p role="status">По заданным параметрам ничего не найдено.</p> : table
      ? <div className="account-table-wrap" role="region" aria-label="Таблица результатов экспериментов" tabIndex={0}>
        <table className="account-table">
          <thead><tr><th scope="col">Выбор</th>{resultColumns.map((column) => <th key={column} scope="col">{column}</th>)}</tr></thead>
          <tbody>{rows.map(({ id, pair: rowPair, cells }, index) =>
            <tr key={id + rowPair}>
              <td>{!index || rows[index - 1].id !== id ? <input type="checkbox"
                aria-label={`Выбрать эксперимент ${cells[0]} от ${cells[1]}`} checked={selectedIds.has(id)}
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



