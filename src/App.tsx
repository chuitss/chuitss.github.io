import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { Files, Gamepad2, QrCode } from 'lucide-react';
import { HubHero, HubMark } from './components/HubHero';
import './hub.css';
import { GamePlayerOverlay } from './components/GamePlayerOverlay';
import { GamesSection } from './components/GamesSection';
import { P2PTransferSection } from './components/P2PTransferSection';
import { QrGeneratorSection } from './components/QrGeneratorSection';
import { TanksGameView } from './components/TanksGameView';
import { DEFAULT_GAMES, GameItem } from './utils/games';

import { resolveHubRoute, type HubTab, type RouteState } from './utils/hubRoute';

const PongGameView = lazy(() =>
  import('./components/PongGameView').then(({ PongGameView }) => ({ default: PongGameView }))
);

const NAV_ITEMS = [
  { id: 'games', label: 'Игры', icon: Gamepad2 },
  { id: 'p2p', label: 'Передача файлов', icon: Files },
  { id: 'qr', label: 'QR-генератор', icon: QrCode },
] as const;

function parseRoute(): RouteState {
  return typeof window === 'undefined'
    ? { tab: 'games', builtInGame: null }
    : resolveHubRoute(window.location.hash, window.location.search);
}

export default function App() {
  const [route, setRoute] = useState<RouteState>(parseRoute);
  const [activeExternalGame, setActiveExternalGame] = useState<GameItem | null>(null);

  useEffect(() => {
    const onHashChange = () => {
      setRoute(parseRoute());
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const navigateTab = useCallback((tab: HubTab) => {
    setActiveExternalGame(null);
    setRoute({ tab, builtInGame: null });
    window.scrollTo({ top: 0, behavior: 'instant' });
    const targetHash = `#${tab}`;
    if (window.location.hash !== targetHash) {
      window.location.hash = targetHash;
    }
  }, []);

  const handlePlayGame = useCallback((game: GameItem) => {
    if (game.isBuiltIn && (game.id === 'tanks-in-maze' || game.id === 'pong')) {
      setActiveExternalGame(null);
      setRoute({ tab: 'games', builtInGame: game.id });
      window.location.hash = `#game/${game.id}`;
      return;
    }
    setActiveExternalGame(game);
  }, []);

  const handleExitBuiltInGame = useCallback(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has('autostart')) {
      url.searchParams.delete('autostart');
      url.hash = 'games';
      window.history.replaceState(null, '', url.toString());
    } else {
      window.location.hash = '#games';
    }
    setRoute({ tab: 'games', builtInGame: null });
  }, []);

  if (route.builtInGame === 'pong') {
    return (
      <Suspense fallback={<p role="status" className="p-6 text-slate-300">Загрузка Pong…</p>}>
        <PongGameView key={window.location.hash} onBack={handleExitBuiltInGame} />
      </Suspense>
    );
  }
  if (route.builtInGame === 'tanks-in-maze') {
    return <TanksGameView onExit={handleExitBuiltInGame} />;
  }

  return (
    <div className="hub-shell">
      <header className="hub-header">
        <div className="hub-header-inner">
          <a
            href="#games"
            onClick={(e) => { e.preventDefault(); navigateTab('games'); }}
            className="hub-brand"
            aria-label="chuits hub — на главную"
          >
            <HubMark className="hub-brand-mark" />
            <span className="hub-brand-label">chuits<span className="hub-brand-suffix">hub</span></span>
          </a>
          <nav aria-label="Основные разделы" className="hub-nav">
            {NAV_ITEMS.map((item) => {
              const active = route.tab === item.id;
              const Icon = item.icon;
              return <button key={item.id} type="button" onClick={() => navigateTab(item.id)}
                aria-current={active ? 'page' : undefined} className="hub-nav-item">
                <Icon aria-hidden="true" /><span>{item.label}</span>
              </button>;
            })}
          </nav>
          <span className="hub-header-end" aria-hidden="true">chuits.ru</span>
        </div>
      </header>
      <main className="hub-main" id="main-content">
        {route.tab === 'games' && (
          <>
            <HubHero />
            <GamesSection games={DEFAULT_GAMES} onPlayGame={handlePlayGame} />
          </>
        )}
        {route.tab === 'p2p' && <div className="hub-tool-view"><P2PTransferSection /></div>}
        {route.tab === 'qr' && <div className="hub-tool-view"><QrGeneratorSection /></div>}
      </main>
      <footer className="hub-footer"><span>chuits.ru</span></footer>
      <GamePlayerOverlay game={activeExternalGame} onClose={() => setActiveExternalGame(null)} />
    </div>
  );
}
