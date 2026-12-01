export function HomePage() {
  return <><section className="workspace-section" aria-labelledby="home-heading">
    <div className="workspace-intro"><div><p className="studio-label"><span className="studio-dot" aria-hidden="true" />Аудиостудия</p><h1 id="home-heading">Маскирование аудиозаписей</h1><p className="intro-copy">AudioMask — пространство для исследования маскирования аудио: от выбора записи до прослушивания и анализа результата.</p></div></div>
    <div className="demo-banner" role="note"><span className="demo-icon" aria-hidden="true">i</span><div><strong>Учебный MVP</strong><span>Используйте тестовые записи. Доступность вычислений зависит от подключения локальных компонентов и отображается в рабочей области.</span></div></div>
    <div className="form-actions"><a className="button primary" href="/process">Начать обработку</a><a className="text-button" href="/how-it-works">Как это работает</a></div>
  </section>
  <section className="how-section" aria-labelledby="features-heading">
    <div className="info-heading"><h2 id="features-heading">Возможности AudioMask</h2><p>Инструменты для работы с записью и изучения изменений после обработки.</p></div>
    <ul className="info-list">
      <li><strong>Маскирование аудио.</strong> Односторонний и двусторонний режимы с результатами маскирования и демаскирования.</li>
      <li><strong>Прослушивание и сравнение.</strong> Исходную, маскированную и демаскированную записи можно прослушивать и сравнивать в рабочей области.</li>
      <li><strong>Оценка качества.</strong> PESQ, ViSQOL и ViSQOL с решётками для сравнения дорожек.</li>
      <li><strong>Транскрибация аудио.</strong> GigaAM для русского языка и Whisper для английского при подключённых локальных моделях.</li>
      <li><strong>Личный кабинет.</strong> История экспериментов, заметки и управление персональными данными.</li>
    </ul>
  </section>
  <section className="how-section" aria-labelledby="process-heading">
    <div className="info-heading"><h2 id="process-heading">Как устроен процесс</h2><p>Три шага в одной рабочей области.</p></div>
    <ol className="steps">
      <li><span className="step-number" aria-hidden="true">1</span><h3>Загрузите аудиофайл</h3><p>Выберите WAV, MP3, M4A, FLAC или OGG. Для преобразования сжатых форматов нужен FFmpeg.</p></li>
      <li><span className="step-number" aria-hidden="true">2</span><h3>Запустите маскирование</h3><p>Выберите режим и размер матрицы. Рабочая область покажет доступность алгоритма и обозначит тестовый режим.</p></li>
      <li><span className="step-number" aria-hidden="true">3</span><h3>Изучите результат</h3><p>Сравните звучание дорожек, запросите доступные метрики и распознавание речи.</p></li>
    </ol>
  </section>
  <section className="how-section" aria-labelledby="analysis-heading">
    <h2 id="analysis-heading">Анализ результата</h2>
    <p className="info-copy">Сравнение с оригиналом помогает услышать, как изменились звучание и разборчивость записи. Прослушивание дополняет числовые оценки и позволяет заметить искажения, которые одно число не описывает полностью.</p>
    <p className="info-copy">На экране результата можно отдельно запросить PESQ, ViSQOL и ViSQOL с решётками или транскрибацию выбранной дорожки. Метрики описывают качество относительно эталона, но сами по себе не доказывают эффективность сокрытия информации.</p>
    <div className="form-actions"><a className="text-button" href="/how-it-works#quality">Подробнее об оценке качества</a></div>
  </section>
  <section className="how-section" aria-labelledby="start-heading">
    <h2 id="start-heading">Перейдите к работе с аудио</h2><p className="info-copy">Выберите запись, прослушайте оригинал и запросите транскрибацию через локальный backend AudioMask.</p>
    <div className="form-actions"><a className="button primary" href="/process">Перейти к обработке</a></div>
  </section></>;
}

