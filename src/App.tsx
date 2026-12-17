import { useCallback, useEffect, useState } from 'react';
import { GamePlayerOverlay } from './components/GamePlayerOverlay';
import { GamesSection } from './components/GamesSection';
import { P2PTransferSection } from './components/P2PTransferSection';
import { QrGeneratorSection } from './components/QrGeneratorSection';
import { TanksGameView } from './components/TanksGameView';
import { DEFAULT_GAMES, GameItem } from './utils/games';

type HubTab = 'games' | 'p2p' | 'qr';
type BuiltInGameId = 'tanks-in-maze';

interface RouteState {
  tab: HubTab;
  builtInGame: BuiltInGameId | null;
}

const NAV_ITEMS: Array<{ id: HubTab; label: string }> = [
  { id: 'games', label: 'Игры' },
  { id: 'p2p', label: 'Передача файлов' },
  { id: 'qr', label: 'QR-генератор' },
];

function parseRoute(): RouteState {
  if (typeof window === 'undefined') {
    return { tab: 'games', builtInGame: null };
  }
  const rawHash = window.location.hash.replace(/^#/, '').split('?')[0].toLowerCase();
  if (rawHash === 'game/tanks-in-maze') {
    return { tab: 'games', builtInGame: 'tanks-in-maze' };
  }
  if (rawHash === 'qr') {
    return { tab: 'qr', builtInGame: null };
  }
  if (rawHash === 'p2p' || new URLSearchParams(window.location.search).has('connect')) {
    return { tab: 'p2p', builtInGame: null };
  }
  return { tab: 'games', builtInGame: null };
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
    const targetHash = `#${tab}`;
    if (window.location.hash !== targetHash) {
      window.location.hash = targetHash;
    }
  }, []);

  const handlePlayGame = useCallback((game: GameItem) => {
    if (game.isBuiltIn && game.id === 'tanks-in-maze') {
      setActiveExternalGame(null);
      setRoute({ tab: 'games', builtInGame: 'tanks-in-maze' });
      window.location.hash = '#game/tanks-in-maze';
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

  if (route.builtInGame === 'tanks-in-maze') {
    return <TanksGameView onExit={handleExitBuiltInGame} />;
  }

  return (
    <div className="min-h-screen bg-[#090A0F] text-[#F8FAFC]">
      <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#090A0F]/90 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-3 px-4 sm:px-6">
          <a
            href="#games"
            onClick={(e) => {
              e.preventDefault();
              navigateTab('games');
            }}
            className="text-sm font-bold tracking-tight text-[#F8FAFC] transition-colors hover:text-white sm:text-lg whitespace-nowrap shrink-0"
          >
            chuits hub
          </a>

          <nav
            aria-label="Основные разделы"
            className="flex items-center gap-3 sm:gap-6"
          >
            {NAV_ITEMS.map((item) => {
              const active = route.tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigateTab(item.id)}
                  aria-current={active ? 'page' : undefined}
                  className={`border-b-2 py-1.5 text-xs font-medium transition-colors sm:text-sm whitespace-nowrap shrink-0 cursor-pointer ${
                    active
                      ? 'border-[#4F7DF3] text-[#F8FAFC]'
                      : 'border-transparent text-[#94A3B8] hover:text-[#F8FAFC]'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      <main className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6 sm:py-10">
        {route.tab === 'games' && (
          <GamesSection games={DEFAULT_GAMES} onPlayGame={handlePlayGame} />
        )}
        {route.tab === 'p2p' && <P2PTransferSection />}
        {route.tab === 'qr' && <QrGeneratorSection />}
      </main>

      <GamePlayerOverlay
        game={activeExternalGame}
        onClose={() => setActiveExternalGame(null)}
      />
    </div>
  );
}
