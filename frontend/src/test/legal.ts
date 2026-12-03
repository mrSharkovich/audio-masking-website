import { screen, waitFor } from '@testing-library/react';
import type userEvent from '@testing-library/user-event';
import { legalLinks } from '../adapters/httpLegal';

export const legalCatalog = legalLinks.map(({ id, label }) => ({
  document_id: id, title: label, version: 1, sha256: 'a'.repeat(64), published_at: '2026-11-30',
  text: `Точный текст проекта ${id}.`,
}));

export async function confirmAudio(user: ReturnType<typeof userEvent.setup>) {
  const consent = await screen.findByRole('checkbox', { name: /Даю согласие на обработку собственных данных/ });
  await waitFor(() => { if (consent.matches(':disabled')) throw new Error('Loading legal documents'); });
  await user.click(consent);
  await user.click(screen.getByRole('checkbox', { name: /Подтверждаю право на материалы/ }));
  await user.click(screen.getByRole('button', { name: 'Подтвердить' }));
  await screen.findByText('Согласие подтверждено');
}
