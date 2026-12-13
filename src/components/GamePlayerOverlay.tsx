import React, { useRef } from 'react';
import { ExternalLink, Maximize2, X } from 'lucide-react';
import { extractDomainLabel, GameItem } from '../utils/games';

interface GamePlayerOverlayProps {
  game: GameItem | null;
  onClose: () => void;
}

export const GamePlayerOverlay: React.FC<GamePlayerOverlayProps> = ({ game, onClose }) => {
  const frameRef = useRef<HTMLIFrameElement>(null);

  if (!game) return null;

  const handleFullscreen = () => {
    const el = frameRef.current;
    if (el && el.requestFullscreen) {
      el.requestFullscreen().catch(() => {});
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col bg-[#090A0F]/95 p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="player-game-title"
    >
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-white/[0.08] bg-[#12151C] px-4 py-3">
        <div className="min-w-0">
          <h2 id="player-game-title" className="truncate text-base font-semibold text-[#F8FAFC]">
            {game.title}
          </h2>
          <p className="truncate text-xs text-[#94A3B8]">
            {game.genre} · {extractDomainLabel(game.url)}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <a
            href={game.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.1] px-3 py-2 text-xs font-medium text-[#E2E8F0] transition-colors hover:bg-white/[0.06] whitespace-nowrap shrink-0"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            В новой вкладке
          </a>
          <button
            type="button"
            onClick={handleFullscreen}
            className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.1] px-3 py-2 text-xs font-medium text-[#E2E8F0] transition-colors hover:bg-white/[0.06] whitespace-nowrap shrink-0"
          >
            <Maximize2 className="h-3.5 w-3.5" />
            На весь экран
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть плеер"
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#4F7DF3] px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#3D6AE0] whitespace-nowrap shrink-0"
          >
            <X className="h-3.5 w-3.5" />
            Закрыть
          </button>
        </div>
      </div>

      <div className="relative flex-1 overflow-hidden rounded-xl border border-white/[0.08] bg-[#12151C]">
        <iframe
          ref={frameRef}
          src={game.url}
          title={game.title}
          className="h-full w-full border-0"
          allow="fullscreen; gamepad; autoplay"
        />
      </div>
      <p className="mt-2 text-center text-xs text-[#64748B]">
        Если внешний сайт запрещает встраивание в iframe, используйте кнопку «В новой вкладке».
      </p>
    </div>
  );
};
