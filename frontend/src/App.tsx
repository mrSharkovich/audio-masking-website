import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { useTheme } from './hooks/useTheme';
import { HomePage } from './pages/HomePage';
import { ProcessPage } from './pages/ProcessPage';
import { HowItWorksPage } from './pages/HowItWorksPage';
import { AboutPage } from './pages/AboutPage';
import { AccountPage } from './pages/AccountPage';
import { accountRequest, AccountRequestError, currentAccount, type AccountUser } from './adapters/httpAccount';
import type { AudioAdapters, AudioLanguage } from './types/audio';

import { legalLinks } from './adapters/httpLegal';
import { LegalLinks, LegalPage } from './components/LegalDocuments';

const pages = [
  { path: '/', label: 'Главная' },
  { path: '/process', label: 'Обработка' },
  { path: '/how-it-works', label: 'Как это работает' },
  { path: '/about', label: 'О проекте' },
  { path: '/account', label: 'Личный кабинет' },
];

const routes = [...pages, ...legalLinks.map(({ id, label }) => ({ path: `/${id}`, label }))];

function Brand() {
  return <a className="brand" href="/" aria-label="AudioMask — на главную"><span>AudioMask</span></a>;
}

export function App({ adapters }: { adapters?: AudioAdapters }) {
  const { theme, toggle } = useTheme();
  const [audioLanguage, setAudioLanguage] = useState<AudioLanguage>('ru');
  const [path, setPath] = useState(window.location.pathname);
  const [user, setUser] = useState<AccountUser | null>();
  const [sessionError, setSessionError] = useState('');
  const [sessionAttempt, setSessionAttempt] = useState(0);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void currentAccount(controller.signal)
      .then((current) => { if (!controller.signal.aborted) setUser(current); })
      .catch((error: Error) => { if (!controller.signal.aborted) setSessionError(error.message); });
    return () => controller.abort();
  }, [sessionAttempt]);
  const main = useRef<HTMLElement>(null);
  const previousPath = useRef(path);
  useEffect(() => {
    const onPopState = () => setPath(window.location.pathname);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);
  useEffect(() => {
    document.title = `${routes.find((page) => page.path === path)?.label ?? 'Страница не найдена'} — AudioMask`;
    if (previousPath.current !== path) {
      main.current?.focus();
      const target = document.getElementById(window.location.hash.slice(1));
      if (target) target.scrollIntoView();
      else window.scrollTo(0, 0);
      previousPath.current = path;
    }
  }, [path]);
  function navigate(event: MouseEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = (event.target as Element).closest('a');
    if (!anchor || anchor.target || anchor.hasAttribute('download')) return;
    const url = new URL(anchor.href);
    if (url.origin !== window.location.origin || !routes.some((page) => page.path === url.pathname)) return;
    if (url.pathname === path && url.hash) return;
    event.preventDefault();
    if (url.pathname === path) return;
    window.history.pushState(null, '', url.pathname + url.hash);
    setPath(url.pathname);
  }
  async function logout() {
    if (loggingOut) return;
    setLoggingOut(true);
    setLogoutError('');
    try {
      await accountRequest('logout', 'POST');
      setUser(null);
    } catch (failure) {
      if (failure instanceof AccountRequestError && failure.status === 401) setUser(null);
      else setLogoutError(failure instanceof Error ? failure.message : 'Не удалось выполнить запрос.');
    } finally {
      setLoggingOut(false);
    }
  }

  const legal = legalLinks.find(({ id }) => path === `/${id}`);
  return <div onClick={navigate}>
    <a className="skip-link" href="#main-content">К содержимому страницы</a>
    <header className="site-header"><div className="header-inner"><Brand />
      <nav aria-label="Основная навигация">{pages.map((page) => <a key={page.path} href={page.path} aria-current={path === page.path ? 'page' : undefined}>{page.label}{page.path === '/account' && user ? <span className="nav-account-name"> · {user.name}</span> : null}</a>)}</nav>
      <div className="header-actions">
        <button type="button" className="theme-toggle" onClick={toggle} aria-label="Тёмная тема"
          title={theme === 'dark' ? 'Включить светлую тему' : 'Включить тёмную тему'} aria-pressed={theme === 'dark'}>
          <span aria-hidden="true">{theme === 'dark' ? '☾' : '☀'}</span>
        </button>
        {user ? <button type="button" className="button secondary" disabled={loggingOut} onClick={() => void logout()}>Выйти</button> : null}
      </div>
    </div></header>
    <main className="page-shell" id="main-content" ref={main} tabIndex={-1}>
      {user && logoutError ? <p className="message error" role="alert">{logoutError}</p> : null}
      {path === '/' ? <HomePage /> : path === '/process' ? <ProcessPage key={user?.id ?? 'guest'} signedIn={Boolean(user)} adapters={adapters} audioLanguage={audioLanguage} onAudioLanguageChange={setAudioLanguage} /> : path === '/how-it-works' ? <HowItWorksPage /> : path === '/about' ? <AboutPage /> : path === '/account'
        ? <AccountPage user={user} sessionError={sessionError} onUser={setUser} retry={() => {
          setSessionError('');
          setSessionAttempt((value) => value + 1);
        }} /> : legal ? <LegalPage id={legal.id} /> : <section className="workspace-section"><h1>Страница не найдена</h1><a href="/">На главную</a></section>}
    </main>
    <footer className="site-footer"><span>AudioMask</span><p>Исследование маскирования аудиозаписей</p><LegalLinks /></footer>
  </div>;
}
