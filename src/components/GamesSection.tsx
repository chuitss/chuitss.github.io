import React, { useMemo, useState } from 'react';
import {
  ExternalLink,
  Gamepad2,
  Pencil,
  Play,
  Search,
  Trash2,
} from 'lucide-react';
import {
  extractDomainLabel,
  filterGames,
  GameItem,
} from '../utils/games';

interface GamesSectionProps {
  games: GameItem[];
  onAddClick: () => void;
  onEditClick: (game: GameItem) => void;
  onDeleteGame: (id: string) => void;
  onPlayGame: (game: GameItem) => void;
}

export const GamesSection: React.FC<GamesSectionProps> = ({
  games,
  onAddClick,
  onEditClick,
  onDeleteGame,
  onPlayGame,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedGenre, setSelectedGenre] = useState('Все');

  const genres = useMemo(() => {
    const unique = Array.from(new Set(games.map((g) => g.genre).filter(Boolean)));
    return ['Все', ...unique];
  }, [games]);

  const filteredGames = useMemo(
    () => filterGames(games, searchQuery, selectedGenre),
    [games, searchQuery, selectedGenre]
  );

  return (
    <section aria-labelledby="games-heading" className="space-y-6">
      <div className="border-b border-white/[0.08] pb-6">
        <h1
          id="games-heading"
          className="text-2xl font-semibold text-[#F8FAFC] sm:text-3xl"
          style={{ textWrap: 'balance' }}
        >
          Каталог веб-игр
        </h1>
        <p className="mt-1.5 max-w-2xl text-sm text-[#94A3B8]">
          Добавляйте ссылки на свои браузерные проекты и запускайте их прямо на странице или в новой вкладке.
        </p>
      </div>

      {/* Search & Genre filter */}
      {games.length > 0 && (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="relative w-full sm:max-w-xs">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64748B]"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Поиск по названию или URL..."
              aria-label="Поиск игр"
              className="w-full rounded-lg border border-white/[0.08] bg-[#12151C] py-2 pl-9 pr-3 text-sm text-[#F8FAFC] placeholder:text-[#64748B] focus:border-[#4F7DF3] focus:outline-none"
            />
          </div>

          <div
            className="flex flex-wrap items-center gap-1 rounded-lg border border-white/[0.08] bg-[#12151C] p-1"
            role="group"
            aria-label="Фильтр по жанру"
          >
            {genres.map((genre) => {
              const active = selectedGenre === genre;
              return (
                <button
                  key={genre}
                  type="button"
                  onClick={() => setSelectedGenre(genre)}
                  className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-[#4F7DF3] text-white'
                      : 'text-[#94A3B8] hover:text-[#F8FAFC]'
                  }`}
                >
                  {genre}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Games Grid */}
      {filteredGames.length === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-white/[0.12] bg-[#12151C]/60 px-6 py-14 text-center">
          <Gamepad2 className="mb-3 h-8 w-8 text-[#64748B]" aria-hidden="true" />
          <h2 className="text-base font-medium text-[#F8FAFC]">
            {games.length === 0 ? 'Список игр пока пуст' : 'Игры по запросу не найдены'}
          </h2>
          <p className="mt-1 max-w-md text-sm text-[#94A3B8]">
            {games.length === 0
              ? 'Добавьте URL своей первой веб-игры, чтобы она появилась в каталоге.'
              : 'Попробуйте изменить поисковый запрос или сбросить фильтр по жанру.'}
          </p>
          <div className="mt-5 flex items-center gap-3">
            {games.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setSelectedGenre('Все');
                }}
                className="rounded-lg border border-white/[0.12] px-4 py-2 text-xs font-medium text-[#E2E8F0] hover:bg-white/[0.06]"
              >
                Сбросить фильтры
              </button>
            ) : (
              <button
                type="button"
                onClick={onAddClick}
                className="rounded-lg bg-[#4F7DF3] px-4 py-2 text-xs font-semibold text-white hover:bg-[#3D6AE0]"
              >
                Добавить первую игру
              </button>
            )}
          </div>
        </div>
      ) : (
        <div
          className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3"
          data-testid="games-grid"
        >
          {filteredGames.map((game) => (
            <article
              key={game.id}
              className="flex flex-col justify-between rounded-xl border border-white/[0.08] bg-[#12151C] p-5 transition-colors hover:border-white/[0.16]"
            >
              <div>
                <div className="flex items-center gap-2 text-xs text-[#94A3B8]">
                  <span>{game.genre}</span>
                  <span aria-hidden="true">·</span>
                  <span className="truncate font-mono">{extractDomainLabel(game.url)}</span>
                </div>

                <h2 className="mt-2 text-lg font-semibold text-[#F8FAFC]">{game.title}</h2>

                <p className="mt-1.5 line-clamp-2 text-sm leading-relaxed text-[#94A3B8]">
                  {game.description || game.url}
                </p>
              </div>

              <div className="mt-5 flex items-center justify-between gap-2 border-t border-white/[0.06] pt-4">
                <div className="flex items-center gap-2">
                  {game.openMode === 'embed' ? (
                    <button
                      type="button"
                      onClick={() => onPlayGame(game)}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#4F7DF3] px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#3D6AE0] whitespace-nowrap shrink-0"
                    >
                      <Play className="h-3.5 w-3.5" />
                      Играть
                    </button>
                  ) : (
                    <a
                      href={game.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#4F7DF3] px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#3D6AE0] whitespace-nowrap shrink-0"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      Открыть
                    </a>
                  )}

                  {game.openMode === 'embed' && (
                    <a
                      href={game.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={`Открыть '${game.title}' в новой вкладке`}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-white/[0.08] text-[#94A3B8] transition-colors hover:bg-white/[0.06] hover:text-white"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  )}
                </div>

                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => onEditClick(game)}
                    aria-label={`Изменить '${game.title}'`}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[#94A3B8] transition-colors hover:bg-white/[0.06] hover:text-white"
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteGame(game.id)}
                    aria-label={`Удалить '${game.title}'`}
                    className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[#94A3B8] transition-colors hover:bg-rose-500/15 hover:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
};
