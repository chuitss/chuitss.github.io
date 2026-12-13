import { useEffect, useState } from 'react';
import { GameModal } from './components/GameModal';
import { GamePlayerOverlay } from './components/GamePlayerOverlay';
import { GamesSection } from './components/GamesSection';
import { P2PTransferSection } from './components/P2PTransferSection';
import { QrGeneratorSection } from './components/QrGeneratorSection';
import { DEFAULT_GAMES, GameItem } from './utils/games';

type SectionId = 'games' | 'p2p' | 'qr';

const GAMES_STORAGE_KEY = 'nexus_hub_games_v2';

function loadStoredGames(): GameItem[] {
  try {
    const raw = localStorage.getItem(GAMES_STORAGE_KEY);
    if (!raw) return DEFAULT_GAMES;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // Ignore storage errors
  }
  return DEFAULT_GAMES;
}

function getInitialSection(): SectionId {
  const hash = window.location.hash.replace('#', '').toLowerCase();
  if (hash === 'p2p' || hash === 'qr' || hash === 'games') {
    return hash;
  }
  const params = new URLSearchParams(window.location.search);
  if (params.has('room') || params.has('connect')) return 'p2p';
  return 'games';
}

export default function App() {
  const [activeSection, setActiveSection] = useState<SectionId>(() =>
    getInitialSection()
  );
  const [games, setGames] = useState<GameItem[]>(() => loadStoredGames());
  const [modalOpen, setModalOpen] = useState(false);
  const [editingGame, setEditingGame] = useState<GameItem | null>(null);
  const [playingGame, setPlayingGame] = useState<GameItem | null>(null);

  useEffect(() => {
    try {
      localStorage.setItem(GAMES_STORAGE_KEY, JSON.stringify(games));
    } catch {
      // Ignore storage quota issues
    }
  }, [games]);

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

  const handleSaveGame = (
    data: Omit<GameItem, 'id' | 'createdAt'>,
    existingId?: string
  ) => {
    if (existingId) {
      setGames((prev) =>
        prev.map((g) => (g.id === existingId ? { ...g, ...data } : g))
      );
    } else {
      const created: GameItem = {
        ...data,
        id: `game-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        createdAt: Date.now(),
      };
      setGames((prev) => [created, ...prev]);
    }
  };

  const handleDeleteGame = (id: string) => {
    setGames((prev) => prev.filter((g) => g.id !== id));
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

          {/* Zone 2: Primary Navigation Links */}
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

          {/* Zone 3: Single Primary Action */}
          <div className="flex items-center shrink-0">
            <button
              type="button"
              onClick={() => {
                navigateTo('games');
                setEditingGame(null);
                setModalOpen(true);
              }}
              className="rounded-lg bg-[#4F7DF3] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#3D6AE0] whitespace-nowrap shrink-0"
            >
              Добавить игру
            </button>
          </div>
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
            games={games}
            onAddClick={() => {
              setEditingGame(null);
              setModalOpen(true);
            }}
            onEditClick={(game) => {
              setEditingGame(game);
              setModalOpen(true);
            }}
            onDeleteGame={handleDeleteGame}
            onPlayGame={(game) => setPlayingGame(game)}
          />
        )}

        {activeSection === 'p2p' && <P2PTransferSection />}

        {activeSection === 'qr' && <QrGeneratorSection />}
      </main>

      <GameModal
        open={modalOpen}
        editingGame={editingGame}
        onClose={() => {
          setModalOpen(false);
          setEditingGame(null);
        }}
        onSave={handleSaveGame}
      />

      <GamePlayerOverlay
        game={playingGame}
        onClose={() => setPlayingGame(null)}
      />
    </div>
  );
}
