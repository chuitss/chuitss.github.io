import React from 'react';
import { LogOut, Volume2, VolumeX, Pause, RotateCcw } from 'lucide-react';
import { STANDARD_RELOAD_TIME } from '../game/engine';
import { GamePhase, TANK_PALETTES, TankState } from '../game/types';

interface GameHudProps {
  phase: GamePhase;
  roundNumber: number;
  targetScore: number;
  tanks: TankState[];
  lastRoundWinnerId: number | null;
  muted: boolean;
  isOnline: boolean;
  localSlotId: number | null;
  onToggleMute: () => void;
  onPause: () => void;
  onRestartRound: () => void;
  onReturnTitle?: () => void;
}

export const GameHud: React.FC<GameHudProps> = ({
  phase,
  roundNumber,
  targetScore,
  tanks,
  lastRoundWinnerId,
  muted,
  isOnline,
  localSlotId,
  onToggleMute,
  onPause,
  onRestartRound,
  onReturnTitle,
}) => {
  const roundWinner =
    lastRoundWinnerId !== null ? tanks.find((t) => t.id === lastRoundWinnerId) : null;

  return (
    <div className="absolute inset-0 pointer-events-none z-10 flex flex-col justify-between p-3 sm:p-4">
      {/* Top Perimeter HUD Bar */}
      <div className="flex items-start justify-between gap-3">
        {/* Player Status Clusters (compact corner strip) */}
        <div className="flex flex-wrap items-center gap-2">
          {tanks.map((tank) => {
            const palette = TANK_PALETTES[tank.id] ?? TANK_PALETTES[0];
            const isLocalHighlight = isOnline && localSlotId === tank.id;
            const reloadFraction =
              tank.ammo < tank.maxAmmo
                ? Math.min(1, tank.reloadTimer / STANDARD_RELOAD_TIME)
                : 0;

            return (
              <div
                key={tank.id}
                className="flex items-center gap-2.5 px-3 py-1.5 rounded-md border transition-opacity duration-150"
                style={{
                  backgroundColor: 'rgba(15, 20, 27, 0.90)',
                  borderColor: isLocalHighlight
                    ? palette.hull
                    : tank.alive
                    ? 'rgba(148, 163, 184, 0.22)'
                    : 'rgba(148, 163, 184, 0.08)',
                  opacity: tank.alive ? 1 : 0.5,
                }}
              >
                {/* Tank Number + Color Marker */}
                <div
                  className="w-6 h-6 rounded flex items-center justify-center font-mono-tabular text-xs font-bold shrink-0"
                  style={{
                    backgroundColor: palette.hull,
                    color: '#0B0F14',
                  }}
                >
                  {tank.id + 1}
                </div>

                <div className="flex flex-col min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-slate-100 truncate max-w-[90px]">
                      {tank.label}
                    </span>
                    <span className="font-mono-tabular text-sm font-bold text-white">
                      {tank.score}
                    </span>
                  </div>

                  {/* Live Weapon / Ammo & Shield Status */}
                  <div className="flex items-center gap-2 mt-0.5">
                    {tank.weapon === 'minigun' ? (
                      <div className="flex items-center gap-1 text-[11px] font-mono-tabular text-amber-300">
                        <span>ПУЛ</span>
                        <span>{tank.weaponAmmo}</span>
                      </div>
                    ) : tank.weapon === 'missile' || tank.activeMissileId !== null ? (
                      <div className="text-[11px] font-mono-tabular text-rose-300">
                        {tank.activeMissileId !== null ? 'НАВЕДЕНИЕ' : 'РАКЕТА'}
                      </div>
                    ) : (
                      <div className="flex items-center gap-1" aria-label={`Боезапас ${tank.ammo} из 4`}>
                        {[0, 1, 2, 3].map((pipIdx) => {
                          const filled = pipIdx < tank.ammo;
                          const rechargingThis = pipIdx === tank.ammo && tank.ammo < tank.maxAmmo;
                          return (
                            <div
                              key={pipIdx}
                              className="w-2.5 h-1.5 rounded-xs overflow-hidden bg-slate-700"
                            >
                              {filled ? (
                                <div className="w-full h-full bg-slate-100" />
                              ) : rechargingThis ? (
                                <div
                                  className="h-full bg-amber-400"
                                  style={{ width: `${Math.round(reloadFraction * 100)}%` }}
                                />
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {tank.shieldTimer > 0 && (
                      <span className="text-[11px] font-mono-tabular text-sky-300">
                        Щит {tank.shieldTimer.toFixed(1)}с
                      </span>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        {/* Center-Right Round Info & Compact Icon Controls */}
        <div className="flex items-center gap-2 shrink-0">
          <div
            className="hidden sm:flex items-center gap-2 px-3 py-1.5 rounded-md border text-xs text-slate-300"
            style={{
              backgroundColor: 'rgba(15, 20, 27, 0.90)',
              borderColor: 'rgba(148, 163, 184, 0.22)',
            }}
          >
            <span className="font-semibold text-slate-100 tabular-nums">Раунд {roundNumber}</span>
            <span aria-hidden="true" className="text-slate-500">·</span>
            <span className="tabular-nums">до {targetScore}</span>
          </div>

          <div className="flex items-center gap-1.5 pointer-events-auto">
            <button
              type="button"
              tabIndex={-1}
              aria-label={muted ? 'Включить звук (M)' : 'Выключить звук (M)'}
              onClick={(e) => {
                e.currentTarget.blur();
                onToggleMute();
              }}
              className="w-9 h-9 rounded-md border border-slate-700/80 bg-[#0F141B]/90 hover:bg-slate-800 text-slate-200 flex items-center justify-center transition-colors cursor-pointer"
            >
              {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
            </button>

            {!isOnline && (
              <>
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label="Перезапустить раунд (R)"
                  onClick={(e) => {
                    e.currentTarget.blur();
                    onRestartRound();
                  }}
                  className="w-9 h-9 rounded-md border border-slate-700/80 bg-[#0F141B]/90 hover:bg-slate-800 text-slate-200 flex items-center justify-center transition-colors cursor-pointer"
                >
                  <RotateCcw className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label="Пауза (Esc)"
                  onClick={(e) => {
                    e.currentTarget.blur();
                    onPause();
                  }}
                  className="w-9 h-9 rounded-md border border-slate-700/80 bg-[#0F141B]/90 hover:bg-slate-800 text-slate-200 flex items-center justify-center transition-colors cursor-pointer"
                >
                  <Pause className="w-4 h-4" />
                </button>
              </>
            )}
            {isOnline && onReturnTitle && (
              <button
                type="button"
                tabIndex={-1}
                aria-label="Выйти в меню"
                onClick={(e) => {
                  e.currentTarget.blur();
                  onReturnTitle();
                }}
                className="w-9 h-9 rounded-md border border-slate-700/80 bg-[#0F141B]/90 hover:bg-slate-800 text-slate-200 flex items-center justify-center transition-colors cursor-pointer"
              >
                <LogOut className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Round-Over Brief Banner (non-blocking) */}
      {phase === 'round_over' && (
        <div className="self-center mb-8 px-5 py-2.5 rounded-md border border-slate-600/60 bg-[#0F141B]/95 text-center shadow-lg">
          <p className="font-display text-xl tracking-wide text-slate-100">
            {roundWinner ? `${roundWinner.label} забирает раунд` : 'Ничья в раунде'}
          </p>
        </div>
      )}
    </div>
  );
};
