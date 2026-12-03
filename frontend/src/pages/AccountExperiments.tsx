import { Fragment, useEffect, useState } from 'react';
import { readExperimentNotes, readExperimentSelection, type AccountNote, type Dashboard, type Experiment } from '../adapters/httpAccount';
import { qualityComparisons, qualityMetrics, type QualityComparison } from '../adapters/httpQuality';
import { SaveFileButton } from '../components/SaveFileButton';
import { dateLabel, exportResults, metricLabels, missing, modeLabels, pairLabels, qualityValue, resultRows, statusLabels, transcriptLabel } from './accountResults';

const emptyCell = '—';

function scoreLabel(experiment: Experiment, pair: QualityComparison, metric: typeof qualityMetrics[number]) {
  const value = qualityValue(experiment, pair, metric, emptyCell);
  return typeof value === 'number' ? value.toLocaleString('ru-RU', { maximumFractionDigits: 20 }) : value;
}

function ExperimentResults({ experiment, updating = false }: { experiment: Experiment; updating?: boolean }) {
  async function transcriptText(item: Experiment['transcripts'][number]) {
    const pages = await readExperimentSelection([experiment.id]);
    const current = pages[0]?.experiments.find(({ id }) => id === experiment.id);
    const transcript = current?.transcripts.find(({ recording, model }) => recording === item.recording && model === item.model);
    if (!transcript?.text.trim()) throw new Error('Транскрипция удалена или недоступна.');
    return transcript.text;
  }
  return <>
    <h3>Параметры обработки</h3>
    <dl className="account-details">
      <div><dt>Формат</dt><dd>{experiment.format?.toUpperCase() ?? missing}</dd></div>
      <div><dt>Длительность</dt><dd>{experiment.duration === null ? missing : `${experiment.duration.toLocaleString('ru-RU', { maximumFractionDigits: 3 })} с`}</dd></div>
      <div><dt>Режим</dt><dd>{experiment.mode ? modeLabels[experiment.mode] : missing}</dd></div>
      <div><dt>Выбранная матрица</dt><dd>{experiment.selected_matrix ?? missing}</dd></div>
      <div><dt>Применённая матрица</dt><dd>{experiment.applied_matrix ?? missing}</dd></div>
    </dl>
    <h3>Оценки качества</h3>
    <div className="account-table-wrap" role="region" aria-label="Оценки качества" tabIndex={0}>
      <table className="account-table account-metrics-table" aria-label={`Оценки качества: ${experiment.filename}`}>
        <thead><tr><th scope="col">Пара записей</th>{qualityMetrics.map((metric) => <th key={metric} scope="col">{metricLabels[metric]}</th>)}</tr></thead>
        <tbody>{qualityComparisons.map((pair) => <tr key={pair}>
          <th scope="row">{pairLabels[pair]}</th>
          {qualityMetrics.map((metric) => <td key={metric}>{scoreLabel(experiment, pair, metric)}</td>)}
        </tr>)}</tbody>
      </table>
    </div>
    <h3>Транскрибации</h3>
    {experiment.transcripts.length ? experiment.transcripts.map((item) =>
      <div key={item.recording + item.model}>
        <strong>{transcriptLabel(item)}</strong>
        <p className="account-prewrap">{item.text.trim() ? item.text : 'Речь не распознана.'}</p>
        <SaveFileButton label={`Сохранить транскрипцию TXT: ${transcriptLabel(item)}`}
          filename={`audiomask-${item.recording}.txt`} extension=".txt" disabled={updating}
          content={item.text.trim() ? () => transcriptText(item) : undefined} />
      </div>) : <p>{missing}</p>}
  </>;
}

export function ExperimentDetails({ experiment }: { experiment: Experiment }) {
  return <details className="account-experiment">
    <summary className="account-disclosure"><strong>{experiment.filename}</strong> <span>{dateLabel(experiment.created_at)} · {statusLabels[experiment.status]}</span></summary>
    <div className="account-stack"><ExperimentResults experiment={experiment} /></div>
  </details>;
}

function LinkedNotes({ id, notes, truncated }: { id: string; notes: AccountNote[]; truncated: boolean }) {
  const [page, setPage] = useState<{ notes: AccountNote[]; next_offset: number | null }>();
  const [offset, setOffset] = useState(0);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const visible = page?.notes ?? notes;

  async function load(next: number) {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      setPage(await readExperimentNotes(id, next));
      setOffset(next);
    } catch { setFailed(true); }
    finally { setBusy(false); }
  }

  return <>
    <h3>Связанные заметки</h3>
    {visible.length ? visible.map((note) => <p className="account-prewrap" key={note.id}>{note.text}</p>)
      : <p>{truncated && !page ? 'Часть заметок загружается отдельно.' : 'Связанных заметок нет.'}</p>}
    {truncated && !page ? <button className="text-button" disabled={busy} onClick={() => void load(0)}>Открыть список заметок</button> : null}
    {page && (offset > 0 || page.next_offset !== null) ? <nav className="account-actions" aria-label="Страницы связанных заметок">
      <button className="text-button" disabled={busy || offset === 0} onClick={() => void load(Math.max(0, offset - 20))}>Предыдущие заметки</button>
      <button className="text-button" disabled={busy || page.next_offset === null} onClick={() => void load(page.next_offset ?? offset)}>Следующие заметки</button>
    </nav> : null}
    {failed ? <p role="alert">Не удалось загрузить связанные заметки.</p> : null}
  </>;
}

function Comparison({ experiments, pairs }: { experiments: Experiment[]; pairs: readonly QualityComparison[] }) {
  return <div className="account-table-wrap" role="region" aria-label="Сравнение оценок" tabIndex={0}>
    <table className="account-table account-metrics-table" aria-label="Сравнение экспериментов">
      <thead><tr><th scope="col">Пара записей</th><th scope="col">Метрика</th>
        {experiments.map((experiment) => <th scope="col" key={experiment.id}>{experiment.filename} · {dateLabel(experiment.created_at)}</th>)}
      </tr></thead>
      <tbody>{pairs.flatMap((pair) => qualityMetrics.map((metric) => <tr key={pair + metric}>
        <th scope="row">{pairLabels[pair]}</th><td>{metricLabels[metric]}</td>
        {experiments.map((experiment) => <td key={experiment.id}>{scoreLabel(experiment, pair, metric)}</td>)}
      </tr>))}</tbody>
    </table>
  </div>;
}

function resultSummary(experiment: Experiment) {
  const pairs = qualityComparisons.filter((pair) => qualityMetrics.some((metric) => experiment.quality[pair]?.[metric]?.status === 'success')).length;
  return [pairs ? `Оценено пар: ${pairs}` : '', experiment.transcripts.length ? `Транскрипций: ${experiment.transcripts.length}` : '']
    .filter(Boolean).join(' · ') || missing;
}

async function allNotes(experimentId: string) {
  const notes: AccountNote[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page: Awaited<ReturnType<typeof readExperimentNotes>> = await readExperimentNotes(experimentId, offset);
    notes.push(...page.notes);
    offset = page.next_offset;
  }
  return notes;
}

export function AccountExperiments({ data, updating = false, onDelete }: {
  data: Dashboard; updating?: boolean; onDelete: (id: string) => Promise<boolean>;
}) {
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState('');
  const [status, setStatus] = useState('');
  const [matrix, setMatrix] = useState('');
  const [sort, setSort] = useState<'new' | 'old' | 'name' | 'matrix' | typeof qualityMetrics[number]>('new');
  const [pair, setPair] = useState<QualityComparison | ''>('');
  const [metric, setMetric] = useState<typeof qualityMetrics[number] | ''>('');
  const [selection, setSelection] = useState<string[]>([]);
  const [verified, setVerified] = useState<{ page: Dashboard; key: string; revision: number; results?: Dashboard[] }>();
  const [revision, setRevision] = useState(0);
  const [compare, setCompare] = useState(false);
  const [deleting, setDeleting] = useState<string>();
  const [expanded, setExpanded] = useState<string[]>([]);
  const [exportError, setExportError] = useState('');
  const [unavailableIds, setUnavailableIds] = useState<string[]>([]);

  const matrices = [...new Set(data.experiments.flatMap((item) =>
    [item.selected_matrix, item.applied_matrix].filter((size) => size !== null)))].sort((a, b) => a - b);
  const pageExperiments = new Map(data.experiments.map((experiment) => [experiment.id, experiment]));
  const verificationKey = (compare ? selection : selection.filter((id) => !pageExperiments.has(id))).join(',');
  useEffect(() => {
    if (!verificationKey || updating) return;
    const controller = new AbortController();
    void readExperimentSelection(verificationKey.split(','), controller.signal).then((results) => {
      if (!controller.signal.aborted) setVerified({ page: data, key: verificationKey, revision, results });
    }).catch(() => {
      if (!controller.signal.aborted) setVerified({ page: data, key: verificationKey, revision });
    });
    return () => controller.abort();
  }, [data, revision, updating, verificationKey]);

  const verification = verified?.page === data && verified.key === verificationKey && verified.revision === revision ? verified : undefined;
  const selectionReady = !updating && (!verificationKey || Boolean(verification?.results));
  const checkedPages = verification?.results ?? [];
  const selectedById = new Map(checkedPages.flatMap((page) => page.experiments).map((experiment) => [experiment.id, experiment]));
  const selected = selection.flatMap((id) => {
    if (unavailableIds.includes(id)) return [];
    const experiment = (compare ? undefined : pageExperiments.get(id)) ?? selectedById.get(id);
    return experiment ? [experiment] : [];
  });
  const selectedIds = new Set(selection);
  const selectionMissing = selection.some((id) => unavailableIds.includes(id))
    || (selectionReady && selected.length < selection.length);
  const comparing = compare && selectionReady && selected.length >= 2;
  const candidates = compare ? comparing ? selected : [] : data.experiments;
  const pairs = pair ? [pair] : qualityComparisons;
  const visible = candidates.filter((item) => item.filename.toLocaleLowerCase('ru-RU').includes(query.trim().toLocaleLowerCase('ru-RU'))
    && (!mode || mode === item.mode) && (!status || status === item.status) && (!pair || item.quality[pair] !== undefined)
    && (!metric || pairs.some((selectedPair) => item.quality[selectedPair]?.[metric]?.status === 'success'))
    && (!matrix || [item.selected_matrix, item.applied_matrix].some((size) => size === Number(matrix))));
  if (sort === 'new') visible.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
  if (sort === 'old') visible.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  if (sort === 'name') visible.sort((a, b) => a.filename.localeCompare(b.filename, 'ru'));
  if (sort === 'matrix') visible.sort((a, b) => (b.applied_matrix ?? -1) - (a.applied_matrix ?? -1));
  if (sort === 'PESQ' || sort === 'ViSQOL' || sort === 'ViSQOL_LATTICE') {
    const rating = (item: Experiment) => {
      const score = item.quality[pair || 'masked']?.[sort];
      return score?.status === 'success' ? score.value : -1;
    };
    visible.sort((a, b) => rating(b) - rating(a));
  }
  const canExport = selectionReady && !selectionMissing && selection.length > 0;

  async function exportCurrent(format: 'csv' | 'md') {
    setExportError('');
    const exportIds = selection;
    try {
      const pages = await readExperimentSelection(exportIds);
      const experiments = new Map(pages.flatMap((page) => page.experiments).map((item) => [item.id, item]));
      const unavailable = exportIds.filter((id) => !experiments.has(id));
      if (unavailable.length) {
        setUnavailableIds((current) => [...new Set([...current, ...unavailable])]);
        throw new Error('Экспорт не выполнен. Некоторые эксперименты удалены или недоступны.');
      }
      const notes = (await Promise.all(pages.map(async (page) => page.linked_notes_truncated
        ? (await Promise.all(page.experiments.map((item) => allNotes(item.id)))).flat()
        : page.linked_notes ?? page.notes))).flat();
      return exportResults(resultRows(exportIds.map((id) => experiments.get(id)!), notes), format);
    } catch (failure) {
      setExportError(failure instanceof Error ? failure.message : 'Не удалось подготовить экспорт.');
      setRevision((value) => value + 1);
      throw failure;
    }
  }

  async function remove(id: string) {
    if (!await onDelete(id)) return;
    setSelection((items) => items.filter((item) => item !== id));
    setUnavailableIds((items) => items.filter((item) => item !== id));
    setExpanded((items) => items.filter((item) => item !== id));
    if (selection.filter((item) => item !== id).length < 2) setCompare(false);
    setDeleting(undefined);
  }

  const emptyHistory = !data.experiments.length && !compare && !selection.length && !updating;

  return <div className="account-stack">
    {emptyHistory ? <p>История пока пуста. <a href="/process">Перейти к обработке</a></p>
      : <p className="small-note">Фильтры и сортировка применяются к текущей странице или выбранным экспериментам в режиме сравнения.</p>}
    {!emptyHistory ? <div className="account-filters">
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
        {qualityMetrics.map((metric) => <option key={metric} value={metric}>По {metricLabels[metric]}</option>)}
      </select></label>
      <label>Пара сравнения<select value={pair} onChange={(event) => setPair(event.target.value as typeof pair)}>
        <option value="">Все пары</option>{qualityComparisons.map((key) => <option key={key} value={key}>{pairLabels[key]}</option>)}
      </select></label>
      <label>Рассчитанная метрика<select value={metric} onChange={(event) => setMetric(event.target.value as typeof metric)}>
        <option value="">Любая метрика</option>{qualityMetrics.map((key) => <option key={key} value={key}>{metricLabels[key]}</option>)}
      </select></label>
    </div> : null}
    {!emptyHistory && !pair && qualityMetrics.some((metric) => metric === sort)
      ? <p className="small-note">Оценки отсортированы по паре «{pairLabels.masked}».</p> : null}
    <div className="account-actions">
      <button className="button secondary" disabled={!compare && (!selectionReady || selected.length < 2)} onClick={() => {
        if (!compare) setRevision((value) => value + 1);
        setCompare(!compare);
      }}>{compare ? 'Показать все эксперименты' : 'Сравнить выбранные'}</button>
      {selection.length ? <button className="text-button" onClick={() => { setSelection([]); setUnavailableIds([]); setCompare(false); setExportError(''); }}>Сбросить выбор</button> : null}
      <SaveFileButton label="Экспорт CSV" filename="audiomask-experiments.csv" extension=".csv" showLabel
        content={canExport ? () => exportCurrent('csv') : undefined} />
      <SaveFileButton label="Экспорт Markdown" filename="audiomask-experiments.md" extension=".md" showLabel
        content={canExport ? () => exportCurrent('md') : undefined} />
      <span role="status">{`Выбрано экспериментов: ${selection.length}`}</span>
      {verificationKey && !selectionReady ? <p role="status">{verification && !verification.results
        ? 'Не удалось обновить выбранные эксперименты. Сбросьте выбор или обновите историю.'
        : 'Обновляем выбранные эксперименты…'}</p> : null}
      {selectionMissing ? <p role="status">Некоторые выбранные эксперименты удалены или недоступны.</p> : null}
    </div>
    {selection.length ? <p className="small-note">В экспорт выбранных экспериментов входят все пары, транскрипции и связанные заметки.</p> : null}
    {exportError ? <p role="alert" className="message error">{exportError}</p> : null}
    {!emptyHistory && !visible.length && selectionReady && !selectionMissing ? <p role="status">По заданным параметрам ничего не найдено.</p> : null}
    {visible.length ? <div className="account-table-wrap" role="region" aria-label="История экспериментов" tabIndex={0}>
      <table className="account-table experiment-table" aria-label="История экспериментов">
        <thead><tr>{['Выбор', 'Запись', 'Дата эксперимента', 'Режим', 'Применённая матрица', 'Результаты', 'Действия'].map((column) =>
          <th key={column} scope="col">{column}</th>)}</tr></thead>
        <tbody>{visible.map((experiment) => {
          const { id, filename } = experiment;
          const open = expanded.includes(id);
          const isDeleting = deleting === id;
          const source = compare ? checkedPages.find((page) => page.experiments.some((item) => item.id === id)) : data;
          const notes = (source?.linked_notes ?? source?.notes ?? []).filter((note) => note.experiment_id === id);
          return <Fragment key={id}>
            <tr>
              <td><input type="checkbox" aria-label={`Выбрать эксперимент ${filename} от ${dateLabel(experiment.created_at)}`}
                checked={selectedIds.has(id)} disabled={updating}
                onChange={(event) => {
                  const checked = event.target.checked;
                  setSelection((items) => checked ? [...items, id] : items.filter((item) => item !== id));
                  if (!checked) {
                    setUnavailableIds((items) => items.filter((item) => item !== id));
                    if (compare && selection.length <= 2) setCompare(false);
                  }
                  setExportError('');
                }} /></td>
              <th scope="row">{filename}</th>
              <td>{dateLabel(experiment.created_at)}</td>
              <td>{experiment.mode ? modeLabels[experiment.mode] : emptyCell}</td>
              <td>{experiment.applied_matrix ?? emptyCell}</td>
              <td>{statusLabels[experiment.status]}<br />{resultSummary(experiment)}</td>
              <td><div className="account-actions">
                <button type="button" className="account-disclosure" aria-expanded={open} aria-controls={open ? `experiment-${id}` : undefined}
                  aria-label={`${open ? 'Свернуть' : 'Раскрыть'} эксперимент ${filename}`}
                  onClick={() => setExpanded((items) => open ? items.filter((item) => item !== id) : [...items, id])} />
                <button type="button" className="text-button account-delete" aria-label={`Удалить эксперимент ${filename}`}
                  disabled={updating} onClick={() => setDeleting(id)}>Удалить</button>
              </div></td>
            </tr>
            {open || isDeleting ? <tr className="experiment-detail-row"><td colSpan={7}>
              {isDeleting ? <div className="account-actions" role="group" aria-label="Подтверждение удаления">
                <span>Удалить эксперимент «{filename}»? Его заметки останутся самостоятельными.</span>
                <button className="button secondary account-delete" disabled={updating} onClick={() => void remove(id)}>Подтвердить удаление</button>
                <button className="text-button" onClick={() => setDeleting(undefined)}>Отмена</button>
              </div> : null}
              {open ? <section className="account-stack experiment-expanded" id={`experiment-${id}`} aria-label={`Результаты: ${filename}`}>
                <ExperimentResults experiment={experiment} updating={updating} />
                {!updating ? <LinkedNotes id={id} notes={notes} truncated={Boolean(source?.linked_notes_truncated)} /> : null}
              </section> : null}
            </td></tr> : null}
          </Fragment>;
        })}</tbody>
      </table>
    </div> : null}
    {comparing && visible.length >= 2 ? <Comparison experiments={visible} pairs={pairs} /> : null}
  </div>;
}
