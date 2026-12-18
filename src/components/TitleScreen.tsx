import React, { useState } from 'react';
import { ArrowLeft, Bot, Copy, Check, User, Ban, Users, Gamepad2 } from 'lucide-react';
import { RoomSummary } from '../game/netTypes';
import { MapSizePreset, SlotConfig, SlotType, TANK_PALETTES } from '../game/types';

interface TitleScreenProps {
  mode: 'local' | 'online';
  onModeChange: (mode: 'local' | 'online') => void;
  localSlots: SlotConfig[];
  onLocalSlotChange: (slotId: number, type: SlotType) => void;
  targetScore: number;
  onTargetScoreChange: (score: number) => void;
  mapSize: MapSizePreset;
  onMapSizeChange: (size: MapSizePreset) => void;
  onStartLocal: () => void;
  // Online multiplayer props
  playerName: string;
  onPlayerNameChange: (name: string) => void;
  joinCode: string;
  onJoinCodeChange: (code: string) => void;
  room: RoomSummary | null;
  localSlotId: number | null;
  netError: string | null;
  netConnecting: boolean;
  onCreateRoom: () => void;
  onJoinRoom: () => void;
  onLeaveRoom: () => void;
  onOnlineSlotToggle: (slotId: number, mode: 'bot' | 'empty') => void;
  onStartOnline: () => void;
  onExit?: () => void;
}

export const TitleScreen: React.FC<TitleScreenProps> = ({
  mode,
  onModeChange,
  localSlots,
  onLocalSlotChange,
  targetScore,
  onTargetScoreChange,
  mapSize,
  onMapSizeChange,
  onStartLocal,
  playerName,
  onPlayerNameChange,
  joinCode,
  onJoinCodeChange,
  room,
  localSlotId,
  netError,
  netConnecting,
  onCreateRoom,
  onJoinRoom,
  onLeaveRoom,
  onOnlineSlotToggle,
  onStartOnline,
  onExit,
}) => {
  const [copied, setCopied] = useState(false);

  const activeLocalCount = localSlots.filter((s) => s.type !== 'empty').length;
  const canStartLocal = activeLocalCount >= 2;

  const isHost = room !== null && localSlotId === room.hostSlotId;
  const activeOnlineCount = room ? room.slots.filter((s) => s.type !== 'empty').length : 0;

  const handleCopyCode = () => {
    if (!room) return;
    navigator.clipboard?.writeText(room.code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div
      className="absolute inset-0 z-20 flex flex-col justify-between p-5 sm:p-8 overflow-y-auto"
      style={{
        background:
          'radial-gradient(circle at 75% 48%, rgba(17, 21, 27, 0.22) 0%, rgba(13, 17, 23, 0.78) 54%, rgba(11, 15, 20, 0.92) 100%)',
      }}
    >
      {/* Top bar with optional return to hub */}
      <div>
        {onExit && (
          <button
            type="button"
            onClick={onExit}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-700/80 bg-[#0D1117]/85 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-800 hover:text-white cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            К играм
          </button>
        )}
      </div>

      {/* Main Left-Aligned / Centered Setup Panel */}
      <div className="w-full max-w-[540px] mx-auto lg:mx-0 lg:ml-10 my-auto py-4">
        {/* Bespoke SVG Emblem & Title Lockup */}
        <div className="flex items-center gap-4 mb-5">
          <svg
            viewBox="0 0 64 64"
            className="w-14 h-14 shrink-0"
            aria-hidden="true"
          >
            <rect x="4" y="4" width="56" height="56" rx="10" fill="#181F29" stroke="#F59E0B" strokeWidth="2.5" />
            <rect x="13" y="16" width="38" height="8" rx="2" fill="#334155" />
            <rect x="13" y="40" width="38" height="8" rx="2" fill="#334155" />
            <rect x="16" y="21" width="32" height="22" rx="4" fill="#F59E0B" stroke="#0F172A" strokeWidth="2" />
            <rect x="33" y="29" width="21" height="6" rx="1.5" fill="#1E293B" stroke="#0F172A" strokeWidth="1.5" />
            <circle cx="30" cy="32" r="8.5" fill="#FBBF24" stroke="#0F172A" strokeWidth="2" />
          </svg>
          <div>
            <h1
              className="font-display text-4xl sm:text-5xl font-bold tracking-tight text-slate-50 leading-none"
              style={{ textWrap: 'balance' }}
            >
              Танки в лабиринте
            </h1>
            <p
              className="text-sm text-slate-300 mt-1.5"
              style={{ textWrap: 'balance' }}
            >
              Рикошеты, бонусы и бои до 4 участников на одном экране или по сети
            </p>
          </div>
        </div>

        {/* Mode Switcher */}
        <div className="flex items-center gap-1 p-1 rounded-lg bg-[#0D1117]/90 border border-slate-800 mb-4 w-fit">
          <button
            type="button"
            onClick={() => onModeChange('local')}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-md text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              mode === 'local'
                ? 'bg-amber-500 text-slate-950'
                : 'text-slate-300 hover:text-white'
            }`}
          >
            <Gamepad2 className="w-3.5 h-3.5" />
            На одном экране + Боты
          </button>
          <button
            type="button"
            onClick={() => onModeChange('online')}
            className={`flex items-center gap-2 px-3.5 py-2 rounded-md text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              mode === 'online'
                ? 'bg-amber-500 text-slate-950'
                : 'text-slate-300 hover:text-white'
            }`}
          >
            <Users className="w-3.5 h-3.5" />
            Онлайн-комната
          </button>
        </div>

        {/* Configuration Card */}
        <div
          className="rounded-lg border border-slate-700/70 p-4 sm:p-5"
          style={{ backgroundColor: 'rgba(17, 22, 29, 0.94)' }}
        >
          {mode === 'local' ? (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 mb-4">
                {localSlots.map((slot) => {
                  const palette = TANK_PALETTES[slot.id];
                  const nextTypeMap: Record<SlotType, SlotType> = {
                    human: 'bot',
                    bot: 'empty',
                    empty: 'human',
                  };
                  return (
                    <div
                      key={slot.id}
                      className="flex items-center justify-between gap-2 px-3 py-2.5 rounded-md border border-slate-800 bg-[#141A22]"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span
                          className="w-3 h-7 rounded-xs shrink-0"
                          style={{ backgroundColor: slot.type === 'empty' ? '#334155' : palette.hull }}
                        />
                        <div className="min-w-0">
                          <div className="text-xs font-bold text-slate-100 truncate">
                            Танк {slot.id + 1}
                          </div>
                          <div className="text-[11px] text-slate-400 truncate">
                            {slot.type === 'human'
                              ? palette.controlsHint
                              : slot.type === 'bot'
                              ? 'ИИ-соперник'
                              : 'Отключён'}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => onLocalSlotChange(slot.id, nextTypeMap[slot.type])}
                          aria-label={`Сменить тип для Танк ${slot.id + 1}`}
                          className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                            slot.type === 'human'
                              ? 'bg-slate-100 text-slate-950 hover:bg-white'
                              : slot.type === 'bot'
                              ? 'bg-sky-500/20 text-sky-300 border border-sky-500/40 hover:bg-sky-500/30'
                              : 'bg-slate-800 text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          {slot.type === 'human' && <User className="w-3 h-3" />}
                          {slot.type === 'bot' && <Bot className="w-3 h-3" />}
                          {slot.type === 'empty' && <Ban className="w-3 h-3" />}
                          {slot.type === 'human' ? 'Игрок' : slot.type === 'bot' ? 'Бот' : 'Пусто'}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Match Options Row */}
              <div className="flex flex-wrap items-center justify-between gap-3 pt-3 pb-4 border-t border-slate-800/90 text-xs">
                <div className="flex items-center gap-2">
                  <span className="text-slate-400">Карта:</span>
                  {(['small', 'medium', 'large'] as MapSizePreset[]).map((sz) => (
                    <button
                      key={sz}
                      type="button"
                      onClick={() => onMapSizeChange(sz)}
                      className={`px-2.5 py-1 rounded font-medium transition-colors cursor-pointer ${
                        mapSize === sz
                          ? 'bg-slate-200 text-slate-950'
                          : 'bg-slate-800/80 text-slate-300 hover:bg-slate-700'
                      }`}
                    >
                      {sz === 'small' ? 'Малая' : sz === 'medium' ? 'Средняя' : 'Большая'}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-2">
                  <span className="text-slate-400">До побед:</span>
                  {[3, 5, 7].map((score) => (
                    <button
                      key={score}
                      type="button"
                      onClick={() => onTargetScoreChange(score)}
                      className={`px-2.5 py-1 rounded font-mono-tabular font-semibold transition-colors cursor-pointer ${
                        targetScore === score
                          ? 'bg-slate-200 text-slate-950'
                          : 'bg-slate-800/80 text-slate-300 hover:bg-slate-700'
                      }`}
                    >
                      {score}
                    </button>
                  ))}
                </div>
              </div>

              <button
                type="button"
                data-start="true"
                disabled={!canStartLocal}
                onClick={onStartLocal}
                className="w-full py-3 px-6 rounded-md bg-amber-500 hover:bg-amber-400 disabled:bg-slate-700 disabled:text-slate-400 text-slate-950 font-bold text-sm tracking-wide transition-colors cursor-pointer"
              >
                {canStartLocal
                  ? 'Начать бой'
                  : 'Выберите минимум 2 участников'}
              </button>
            </>
          ) : !room ? (
            /* Online Lobby Entry */
            <div className="space-y-4">
              <div>
                <label htmlFor="player-name-input" className="block text-xs text-slate-300 mb-1.5">
                  Ваш позывной
                </label>
                <input
                  id="player-name-input"
                  type="text"
                  maxLength={14}
                  value={playerName}
                  onChange={(e) => onPlayerNameChange(e.target.value)}
                  placeholder="Игрок"
                  className="w-full px-3 py-2 rounded-md bg-[#12171F] border border-slate-700 text-sm text-slate-100 focus:outline-none focus:border-amber-500"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  disabled={netConnecting}
                  onClick={onCreateRoom}
                  className="py-2.5 px-4 rounded-md bg-amber-500 hover:bg-amber-400 text-slate-950 font-bold text-sm transition-colors cursor-pointer"
                >
                  {netConnecting ? 'Подключение...' : 'Создать комнату'}
                </button>

                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    maxLength={4}
                    aria-label="Код комнаты"
                    value={joinCode}
                    onChange={(e) => onJoinCodeChange(e.target.value.toUpperCase())}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && joinCode.trim().length >= 4 && !netConnecting) {
                        e.preventDefault();
                        onJoinRoom();
                      }
                    }}
                    placeholder="КОД"
                    className="w-24 px-3 py-2 rounded-md bg-[#12171F] border border-slate-700 text-sm font-mono-tabular text-center uppercase text-slate-100 focus:outline-none focus:border-amber-500"
                  />
                  <button
                    type="button"
                    disabled={netConnecting || joinCode.trim().length < 4}
                    onClick={onJoinRoom}
                    className="flex-1 py-2.5 px-3 rounded-md bg-slate-200 hover:bg-white disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 font-semibold text-sm transition-colors cursor-pointer"
                  >
                    Войти
                  </button>
                </div>
              </div>

              {netError && (
                <p className="text-xs text-rose-400" role="alert">
                  {netError}
                </p>
              )}
            </div>
          ) : (
            /* Connected Online Room Lobby */
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3 pb-3 border-b border-slate-800">
                <div>
                  <span className="text-xs text-slate-400">Код комнаты</span>
                  <div className="flex items-center gap-2 mt-0.5">
                    <span className="font-mono-tabular text-2xl font-bold tracking-widest text-amber-400">
                      {room.code}
                    </span>
                    <button
                      type="button"
                      onClick={handleCopyCode}
                      aria-label="Скопировать код комнаты"
                      className="p-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 transition-colors cursor-pointer"
                    >
                      {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onLeaveRoom}
                  className="px-3 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-xs text-slate-300 cursor-pointer"
                >
                  Выйти
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {room.slots.map((slot) => {
                  const palette = TANK_PALETTES[slot.id];
                  const isHuman = slot.type === 'human';
                  const isYou = localSlotId === slot.id;
                  return (
                    <div
                      key={slot.id}
                      className="flex items-center justify-between gap-2 px-3 py-2 rounded-md border border-slate-800 bg-[#141A22]"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className="w-2.5 h-6 rounded-xs shrink-0"
                          style={{ backgroundColor: slot.type === 'empty' ? '#334155' : palette.hull }}
                        />
                        <div className="min-w-0">
                          <div className="text-xs font-semibold text-slate-100 truncate">
                            {isHuman ? slot.label : slot.type === 'bot' ? `Бот ${slot.id + 1}` : 'Свободно'}
                            {isYou ? ' (Вы)' : ''}
                          </div>
                          <div className="text-[11px] text-slate-400">
                            {isHuman ? 'Игрок в сети' : slot.type === 'bot' ? 'ИИ-бот' : 'Ожидание'}
                          </div>
                        </div>
                      </div>

                      {isHost && !isHuman && (
                        <button
                          type="button"
                          onClick={() => onOnlineSlotToggle(slot.id, slot.type === 'bot' ? 'empty' : 'bot')}
                          className="px-2 py-1 rounded text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
                        >
                          {slot.type === 'bot' ? 'Убрать бота' : '+ Бот'}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              {isHost && (
                <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-800/90 text-xs">
                  <div className="flex items-center gap-1.5">
                    <span className="text-slate-400">Карта:</span>
                    {(['small', 'medium', 'large'] as MapSizePreset[]).map((sz) => (
                      <button
                        key={sz}
                        type="button"
                        onClick={() => onMapSizeChange(sz)}
                        className={`px-2 py-1 rounded font-medium transition-colors cursor-pointer ${
                          room.mapSize === sz
                            ? 'bg-slate-200 text-slate-950'
                            : 'bg-slate-800/80 text-slate-300 hover:bg-slate-700'
                        }`}
                      >
                        {sz === 'small' ? 'Малая' : sz === 'medium' ? 'Средняя' : 'Большая'}
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="text-slate-400">До побед:</span>
                    {[3, 5, 7].map((score) => (
                      <button
                        key={score}
                        type="button"
                        onClick={() => onTargetScoreChange(score)}
                        className={`px-2 py-1 rounded font-mono-tabular font-semibold transition-colors cursor-pointer ${
                          room.targetScore === score
                            ? 'bg-slate-200 text-slate-950'
                            : 'bg-slate-800/80 text-slate-300 hover:bg-slate-700'
                        }`}
                      >
                        {score}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {isHost ? (
                <button
                  type="button"
                  data-start="true"
                  disabled={activeOnlineCount < 2}
                  onClick={onStartOnline}
                  className="w-full py-3 px-6 rounded-md bg-amber-500 hover:bg-amber-400 disabled:bg-slate-700 disabled:text-slate-400 text-slate-950 font-bold text-sm transition-colors cursor-pointer"
                >
                  {activeOnlineCount >= 2 ? 'Начать матч' : 'Нужно минимум 2 участника'}
                </button>
              ) : (
                <p className="text-xs text-center text-slate-300 py-2">
                  Ожидание запуска матча хостом...
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Bottom Safe Margin: Single Flat Control & Mechanics Hint Line */}
      <div className="text-xs text-slate-400 flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-x-3 gap-y-1">
        <span>Управление: WASD / Стрелки · Огонь: Space / M</span>
        <span aria-hidden="true" className="hidden sm:inline">·</span>
        <span>4 заряда с автоперезарядкой</span>
        <span aria-hidden="true" className="hidden sm:inline">·</span>
        <span>Бонусы: Щит 10с · Пулемёт · Управляемая ракета</span>
        <span aria-hidden="true" className="hidden sm:inline">·</span>
        <span className="hidden sm:inline">Esc Пауза</span>
      </div>
    </div>
  );
};
