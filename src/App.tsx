import { useEffect, useState } from 'react';
import { GamePlayerOverlay } from './components/GamePlayerOverlay';
import { GamesSection } from './components/GamesSection';
import { P2PTransferSection } from './components/P2PTransferSection';
import { QrGeneratorSection } from './components/QrGeneratorSection';
import { DEFAULT_GAMES, GameItem } from './utils/games';

type SectionId = 'games' | 'p2p' | 'qr';

function getInitialSection(): SectionId {
  const hash = window.location.hash.replace('#', '').toLowerCase();
  if (hash === 'p2p' || hash === 'qr' || hash === 'games') {
    return hash;
  }
  const params = new URLSearchParams(window.location.search);
  if (params.has('connect')) return 'p2p';
  return 'games';
}

export default function App() {
  const [activeSection, setActiveSection] = useState<SectionId>(() =>
    getInitialSection()
  );
  const [playingGame, setPlayingGame] = useState<GameItem | null>(null);

  useEffect(() => {
    const onHashChange = () => {
      const h = window.location.hash.replace('#', '').toLowerCase();
      if (h === 'games' || h === 'p2p' || h === 'qr') {
        setActiveSection(h);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const navigateTo = (section: SectionId) => {
    setActiveSection(section);
    window.history.replaceState(null, '', `#${section}${window.location.search}`);
  };

  const navItems: Array<{ id: SectionId; label: string }> = [
    { id: 'games', label: 'Игры' },
    { id: 'p2p', label: 'Передача файлов' },
    { id: 'qr', label: 'QR-генератор' },
  ];

  return (
    <div className="flex min-h-screen flex-col bg-[#090A0F] text-[#F1F5F9]">
      {/* Clean 3-Zone Top Bar */}
      <header className="border-b border-white/[0.08] bg-[#090A0F]">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-8 px-4 py-4 sm:px-6">
          {/* Zone 1: Brand Wordmark */}
          <a
            href="#games"
            onClick={(e) => {
              e.preventDefault();
              navigateTo('games');
            }}
            className="font-display text-lg font-bold tracking-tight text-[#F8FAFC] whitespace-nowrap shrink-0"
          >
            chuits hub
          </a>

          {/* Primary Navigation Links */}
          <nav
            aria-label="Основные разделы"
            className="hidden items-center gap-7 md:flex"
          >
            {navItems.map((item) => {
              const isActive = activeSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => navigateTo(item.id)}
                  aria-current={isActive ? 'page' : undefined}
                  className={`relative py-1 text-sm font-medium transition-colors whitespace-nowrap shrink-0 ${
                    isActive
                      ? 'text-[#F8FAFC] after:absolute after:bottom-0 after:left-0 after:right-0 after:h-0.5 after:bg-[#4F7DF3]'
                      : 'text-[#94A3B8] hover:text-[#F8FAFC]'
                  }`}
                >
                  {item.label}
                </button>
              );
            })}
          </nav>
        </div>

        {/* Mobile Section Switcher */}
        <nav
          aria-label="Мобильная навигация"
          className="flex items-center gap-2 overflow-x-auto border-t border-white/[0.06] px-4 py-2 md:hidden"
        >
          {navItems.map((item) => {
            const isActive = activeSection === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigateTo(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                  isActive
                    ? 'bg-[#4F7DF3] text-white'
                    : 'text-[#94A3B8] hover:text-white'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>
      </header>

      {/* Main Content */}
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-8 sm:px-6 sm:py-10">
        {activeSection === 'games' && (
          <GamesSection
            games={DEFAULT_GAMES}
            onPlayGame={(game) => setPlayingGame(game)}
          />
        )}

        {activeSection === 'p2p' && <P2PTransferSection />}

        {activeSection === 'qr' && <QrGeneratorSection />}
      </main>

      <GamePlayerOverlay
        game={playingGame}
        onClose={() => setPlayingGame(null)}
      />
    </div>
  );
}
