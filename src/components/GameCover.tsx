import type { GameItem } from '../utils/games';

// Captured while playing the exact games that the corresponding cards open.
const GAME_SCREENSHOTS = new Map([
  ['astromine', 'astromine.webp'],
  ['tanks-in-maze', 'tanks-in-maze.webp'],
  ['pong', 'pong.webp'],
]);

export function GameCover({ game }: { game: GameItem }) {
  const screenshot = GAME_SCREENSHOTS.get(game.id);
  if (!screenshot) return null;

  return (
    <div className="hub-cover">
      <img
        src={`${import.meta.env.BASE_URL}assets/game-covers/${screenshot}`}
        alt=""
        className="hub-cover-art"
        width={720}
        height={352}
        loading="lazy"
        decoding="async"
        style={{ objectFit: 'cover' }}
      />
    </div>
  );
}
