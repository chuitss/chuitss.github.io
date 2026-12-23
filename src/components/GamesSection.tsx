import { useMemo, useState } from 'react';
import { ExternalLink, Gamepad2, Play, Search } from 'lucide-react';
import { extractDomainLabel, filterGames, GameItem } from '../utils/games';
import { GameCover } from './GameCover';

interface GamesSectionProps {
  games: GameItem[];
  onPlayGame: (game: GameItem) => void;
}

export function GamesSection({ games, onPlayGame }: GamesSectionProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedGenre, setSelectedGenre] = useState('Все');
  const genres = useMemo(() => ['Все', ...new Set(games.map(g => g.genre).filter(Boolean))], [games]);
  const filteredGames = useMemo(() => filterGames(games, searchQuery, selectedGenre), [games, searchQuery, selectedGenre]);

  return (
    <section aria-labelledby="games-heading" className="hub-catalog">
      <div className="hub-catalog-heading">
        <div>
          <h2 id="games-heading" tabIndex={-1}>Каталог веб-игр</h2>
        </div>
        <span className="hub-count" aria-live="polite">{filteredGames.length} / {games.length}</span>
      </div>
      {games.length > 0 && (
        <div className="hub-catalog-controls">
          <div className="hub-search">
            <Search aria-hidden="true" />
            <input type="search" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} placeholder="Поиск игр" aria-label="Поиск игр" />
          </div>
          <div className="hub-filter" role="group" aria-label="Фильтр по жанру">
            {genres.map(genre => <button key={genre} type="button" aria-pressed={selectedGenre === genre} onClick={() => setSelectedGenre(genre)}>{genre}</button>)}
          </div>
        </div>
      )}
      {filteredGames.length === 0 ? (
        <div className="hub-empty-games">
          <Gamepad2 aria-hidden="true" />
          <h3>{games.length === 0 ? 'Список игр пока пуст' : 'Игры по запросу не найдены'}</h3>
          {games.length > 0 && <button type="button" onClick={() => { setSearchQuery(''); setSelectedGenre('Все'); }} className="hub-action-secondary">Сбросить фильтры</button>}
        </div>
      ) : (
        <div className="hub-game-grid" data-testid="games-grid">
          {filteredGames.map(game => (
            <article key={game.id} className="hub-game-card">
              <GameCover game={game} />
              <div className="hub-game-body">
                <div className="hub-game-meta"><span>{game.genre}</span><span className="hub-game-domain" title={extractDomainLabel(game.url)}>{extractDomainLabel(game.url)}</span></div>
                <h3>{game.title}</h3>
                <p>{game.description || game.url}</p>
                <div className="hub-game-actions">
                  {game.openMode === 'embed' ? <button type="button" onClick={() => onPlayGame(game)} className="hub-game-play"><Play aria-hidden="true" /> Играть</button>
                    : <a href={game.url} target="_blank" rel="noopener noreferrer" className="hub-game-play"><ExternalLink aria-hidden="true" /> Открыть</a>}
                  {game.openMode === 'embed' && <a href={game.url} target="_blank" rel="noopener noreferrer" aria-label={`Открыть '${game.title}' в новой вкладке`} className="hub-open-icon"><ExternalLink aria-hidden="true" /></a>}
                </div>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
