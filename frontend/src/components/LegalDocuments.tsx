import { useEffect, useState } from 'react';
import { legalDocuments, legalLinks, type DocumentId, type LegalDocument } from '../adapters/httpLegal';

export function useLegalDocuments(enabled = true) {
  const [documents, setDocuments] = useState<LegalDocument[]>([]);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void legalDocuments(controller.signal).then((items) => {
      if (!controller.signal.aborted) {
        if (!Array.isArray(items) || !legalLinks.every(({ id }) => items.some((item) => item.document_id === id))) {
          throw new Error('Incomplete publication');
        }
        setDocuments(items);
      }
    }).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [attempt, enabled]);
  return { documents, failed, retry: () => { setFailed(false); setAttempt((value) => value + 1); } };
}

export function LegalLinks({ ids, newTab = false }: { ids?: readonly DocumentId[]; newTab?: boolean }) {
  return <nav className="legal-links" aria-label="Документы AudioMask">
    {legalLinks.filter(({ id }) => !ids || ids.includes(id)).map(({ id, label }) =>
      <a key={id} className="legal-link" href={`/${id}`} target={newTab ? '_blank' : undefined} rel={newTab ? 'noopener' : undefined}
        aria-label={newTab ? `${label} (новая вкладка)` : undefined}>{label}</a>)}
  </nav>;
}

export function AudioConsentGrant({ disabled, onGrant }: { disabled: boolean; onGrant: () => void }) {
  return <div className="account-stack">
    <p>Согласие действует 365 дней либо до отзыва или смены редакции. Для каждой записи вы подтверждаете обязанность соблюдать правила и иметь права и законные основания для обработки.</p>
    <button type="button" className="button primary" disabled={disabled} onClick={onGrant}>Дать согласие на обработку аудиозаписей</button>
  </div>;
}

export function LegalLoadStatus({ failed, retry }: { failed: boolean; retry: () => void }) {
  return failed ? <div><p role="status">Не удалось загрузить актуальные документы.</p>
    <button type="button" className="text-button" onClick={retry}>Повторить загрузку</button></div>
    : <p role="status">Загружаем актуальные документы…</p>;
}

export function LegalPage({ id }: { id: DocumentId }) {
  const { documents, failed, retry } = useLegalDocuments();
  const document = documents.find((item) => item.document_id === id);
  return <article className="workspace-section legal-page">
    <h1>{document?.title ?? legalLinks.find((item) => item.id === id)?.label}</h1>
    <p><strong>Учебный MVP — проект документа</strong></p>
    {document ? <>
      <p>Редакция {document.version} · <time dateTime={document.published_at}>{document.published_at}</time></p>
      <div className="legal-text">{document.text}</div>
    </> : <LegalLoadStatus failed={failed} retry={retry} />}
  </article>;
}

export function AccountChoiceFields({ documents }: { documents: LegalDocument[] }) {
  return <fieldset className="legal-choices" disabled={!documents.length}>
    <legend>Подтверждение документов</legend>
    <p>Для учебного MVP используйте только вымышленные данные.</p>
    <LegalLinks ids={['privacy', 'consent', 'terms']} newTab />
    <label><input type="checkbox" name="confirmConsent" required /> Даю согласие на обработку данных аккаунта.</label>
    <label><input type="checkbox" name="confirmTerms" required /> Принимаю пользовательское соглашение.</label>
  </fieldset>;
}
