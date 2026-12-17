import React from 'react';
import { GamePhase, TANK_PALETTES, TankState } from '../game/types';

interface StatusModalsProps {
  phase: GamePhase;
  tanks: TankState[];
  matchWinnerId: number | null;
  roundNumber: number;
  isOnline: boolean;
  isOnlineHost: boolean;
  onResume: () => void;
  onRestart: () => void;
  onReturnTitle: () => void;
  onExit?: () => void;
}

export const StatusModals: React.FC<StatusModalsProps> = ({
  phase,
  tanks,
  matchWinnerId,
  roundNumber,
  isOnline,
  isOnlineHost,
  onResume,
  onRestart,
  onReturnTitle,
  onExit,
}) => {
  if (phase !== 'paused' && phase !== 'match_over') return null;

  const sortedTanks = [...tanks].sort((a, b) => b.score - a.score);
  const winnerTank =
    matchWinnerId !== null ? tanks.find((t) => t.id === matchWinnerId) : sortedTanks[0];
  const winnerPalette = winnerTank ? TANK_PALETTES[winnerTank.id] ?? TANK_PALETTES[0] : TANK_PALETTES[0];

  return (
    <div
      className="absolute inset-0 z-30 flex items-center justify-center p-4"
      style={{ backgroundColor: 'rgba(9, 12, 17, 0.78)' }}
      role="dialog"
      aria-modal="true"
    >
      {phase === 'paused' ? (
        <div
          className="w-full max-w-sm rounded-lg border border-slate-700/80 p-6 shadow-2xl"
          style={{ backgroundColor: '#151B24' }}
        >
          <h2 className="font-display text-2xl font-bold text-slate-50 mb-1">
            Пауза
          </h2>
          <p className="text-xs text-slate-400 mb-5 tabular-nums">
            Раунд {roundNumber} · Нажмите Esc или P чтобы продолжить
          </p>

          <div className="flex flex-col gap-2.5">
            <button
              type="button"
              onClick={onResume}
              className="w-full py-2.5 px-4 rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-sm transition-colors cursor-pointer"
            >
              Продолжить
            </button>
            <button
              type="button"
              onClick={onRestart}
              className="w-full py-2.5 px-4 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-100 font-semibold text-sm transition-colors cursor-pointer"
            >
              Начать заново
            </button>
            <button
              type="button"
              onClick={onReturnTitle}
              className="w-full py-2.5 px-4 rounded-md border border-slate-700 hover:bg-slate-800 text-slate-300 font-medium text-sm transition-colors cursor-pointer"
            >
              В главное меню
            </button>
            {onExit && (
              <button
                type="button"
                onClick={onExit}
                className="w-full py-2 px-4 rounded-md text-slate-400 hover:text-slate-100 text-xs font-medium transition-colors cursor-pointer"
              >
                Выйти в каталог игр
              </button>
            )}
          </div>
        </div>
      ) : (
        <div
          className="w-full max-w-md rounded-lg border border-slate-700/80 p-6 shadow-2xl"
          style={{ backgroundColor: '#151B24' }}
        >
          <div className="flex items-center gap-3 mb-4">
            <div
              className="w-10 h-10 rounded-md flex items-center justify-center font-mono-tabular text-lg font-bold shrink-0"
              style={{ backgroundColor: winnerPalette.hull, color: '#0B0F14' }}
            >
              {winnerTank ? winnerTank.id + 1 : 1}
            </div>
            <div>
              <h2 className="font-display text-2xl font-bold text-slate-50 leading-tight">
                {winnerTank ? `${winnerTank.label} побеждает!` : 'Матч завершён'}
              </h2>
              <p className="text-xs text-slate-400 tabular-nums">
                Сыграно раундов: {roundNumber}
              </p>
            </div>
          </div>

          {/* Final Standings */}
          <div className="space-y-1.5 mb-5">
            {sortedTanks.map((tank, idx) => {
              const p = TANK_PALETTES[tank.id] ?? TANK_PALETTES[0];
              return (
                <div
                  key={tank.id}
                  className="flex items-center justify-between px-3 py-2 rounded bg-[#10151C] border border-slate-800/90"
                >
                  <div className="flex items-center gap-2.5">
                    <span className="font-mono-tabular text-xs text-slate-400 w-4">
                      {idx + 1}.
                    </span>
                    <span
                      className="w-2.5 h-2.5 rounded-xs"
                      style={{ backgroundColor: p.hull }}
                    />
                    <span className="text-sm font-semibold text-slate-100">
                      {tank.label}
                    </span>
                    {tank.isBot && (
                      <span className="text-xs text-slate-500">· Бот</span>
                    )}
                  </div>
                  <span className="font-mono-tabular text-base font-bold text-white">
                    {tank.score}
                  </span>
                </div>
              );
            })}
          </div>

          <div className="flex flex-col sm:flex-row gap-2.5">
            {(!isOnline || isOnlineHost) && (
              <button
                type="button"
                data-start="true"
                onClick={onRestart}
                className="flex-1 py-2.5 px-4 rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-sm transition-colors cursor-pointer"
              >
                Играть снова
              </button>
            )}
            <button
              type="button"
              onClick={onReturnTitle}
              className="flex-1 py-2.5 px-4 rounded-md border border-slate-700 hover:bg-slate-800 text-slate-200 font-semibold text-sm transition-colors cursor-pointer"
            >
              В меню
            </button>
          </div>
          {onExit && (
            <button
              type="button"
              onClick={onExit}
              className="mt-2.5 w-full py-2 px-4 rounded-md text-slate-400 hover:text-slate-100 text-xs font-medium transition-colors cursor-pointer"
            >
              Выйти в каталог игр
            </button>
          )}
        </div>
      )}
    </div>
  );
};
