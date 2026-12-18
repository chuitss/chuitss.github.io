import React, { useCallback, useEffect, useRef, useState } from 'react';
import { GameHud } from './GameHud';
import { NetworkDiagnosticsPanel } from './NetworkDiagnosticsPanel';
import { StatusModals } from './StatusModals';
import { TitleScreen } from './TitleScreen';
import { createEmptyDiagnostics, NetworkDiagnostics, resolveGameWsUrl } from '../config/network';
import { soundEngine } from '../game/audio';
import { InputTracker } from '../game/controls';
import {
  createArenaState,
  InputMap,
  startNextRound,
  stepArena,
  TANK_BACKWARD_SPEED,
  TANK_FORWARD_SPEED,
  TANK_TURN_SPEED,
} from '../game/engine';
import { ClientMessage, NetArenaSnapshot, RoomSummary, ServerMessage } from '../game/netTypes';
import {
  normalizeAngle,
  resolveCircleWallCollisions,
  stepProjectileMove,
  TANK_RADIUS,
} from '../game/physics';
import { ArenaRenderer } from '../game/renderer';
import { RoomTransport, StaticP2pRoomTransport } from '../game/staticRoomTransport';
import { RollingRtt, SequenceGapTracker } from '../utils/diagnostics';
import {
  ArenaState,
  GamePhase,
  MapSizePreset,
  SlotConfig,
  SlotType,
  TANK_PALETTES,
  TankState,
} from '../game/types';

interface TanksGameViewProps {
  onExit: () => void;
}

function createDefaultSlots(): SlotConfig[] {
  return [
    { id: 0, type: 'human', label: 'Игрок 1' },
    { id: 1, type: 'bot', label: 'Бот 2' },
    { id: 2, type: 'bot', label: 'Бот 3' },
    { id: 3, type: 'empty', label: 'Игрок 4' },
  ];
}

function createAttractArena(): ArenaState {
  return createArenaState(
    {
      slots: [
        { id: 0, type: 'bot', label: 'Бот 1' },
        { id: 1, type: 'bot', label: 'Бот 2' },
        { id: 2, type: 'bot', label: 'Бот 3' },
      ],
      targetScore: 99,
      mapSize: 'medium',
    },
    undefined,
    'playing'
  );
}

interface HudSnapshot {
  phase: GamePhase;
  roundNumber: number;
  targetScore: number;
  tanks: TankState[];
  lastRoundWinnerId: number | null;
  matchWinnerId: number | null;
}

interface NetTankTarget {
  x: number;
  y: number;
  angle: number;
}

function toBodyState(phase: GamePhase): string {
  if (phase === 'title') return 'title';
  if (phase === 'paused') return 'paused';
  if (phase === 'match_over') return 'gameover';
  return 'playing';
}

function hasAutostartParam(): boolean {
  if (typeof window === 'undefined') return false;
  if (new URLSearchParams(window.location.search).get('autostart') === '1') return true;
  const hashQuery = window.location.hash.split('?')[1];
  return Boolean(hashQuery && new URLSearchParams(hashQuery).get('autostart') === '1');
}

const PLAYER_NAME_STORAGE_KEY = 'chuits_tanks_player_name';
const DEFAULT_PLAYER_NAME = 'Командир';

function getInitialPlayerName(): string {
  if (typeof window === 'undefined') return DEFAULT_PLAYER_NAME;
  try {
    const saved = window.localStorage.getItem(PLAYER_NAME_STORAGE_KEY);
    if (saved && saved.trim()) {
      return saved.trim().slice(0, 14);
    }
  } catch {
    // Ignore storage access errors
  }
  return DEFAULT_PLAYER_NAME;
}

const WS_RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 12000];
const WS_PING_INTERVAL_MS = 2000;

export const TanksGameView: React.FC<TanksGameViewProps> = ({ onExit }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [mode, setMode] = useState<'local' | 'online'>('local');
  const [localSlots, setLocalSlots] = useState<SlotConfig[]>(createDefaultSlots);
  const [targetScore, setTargetScore] = useState<number>(5);
  const [mapSize, setMapSize] = useState<MapSizePreset>('medium');
  const [muted, setMuted] = useState<boolean>(soundEngine.isMuted());

  // Online room state
  const [playerName, setPlayerName] = useState<string>(getInitialPlayerName);
  const handlePlayerNameChange = useCallback((nextName: string) => {
    const clamped = nextName.slice(0, 14);
    setPlayerName(clamped);
    try {
      const trimmed = clamped.trim();
      if (trimmed) {
        window.localStorage.setItem(PLAYER_NAME_STORAGE_KEY, trimmed);
      } else {
        window.localStorage.removeItem(PLAYER_NAME_STORAGE_KEY);
      }
    } catch {
      // Ignore storage access errors
    }
  }, []);
  const [joinCode, setJoinCode] = useState<string>('');
  const [room, setRoom] = useState<RoomSummary | null>(null);
  const [localSlotId, setLocalSlotId] = useState<number | null>(null);
  const [netError, setNetError] = useState<string | null>(null);
  const [netConnecting, setNetConnecting] = useState<boolean>(false);
  const [hostBgWarning, setHostBgWarning] = useState<boolean>(false);
  const [diagnostics, setDiagnostics] = useState<NetworkDiagnostics>(createEmptyDiagnostics);

  const initialAutostart = useRef<boolean>(hasAutostartParam()).current;

  const arenaRef = useRef<ArenaState>(
    initialAutostart
      ? createArenaState(
          { slots: createDefaultSlots(), targetScore: 5, mapSize: 'medium' },
          undefined,
          'playing'
        )
      : createAttractArena()
  );
  const appPhaseRef = useRef<GamePhase>(initialAutostart ? 'playing' : 'title');
  const isOnlineActiveRef = useRef<boolean>(false);
  const localSlotIdRef = useRef<number | null>(null);
  const roomRef = useRef<RoomSummary | null>(null);
  roomRef.current = room;
  const roundOverHoldRef = useRef<number>(0);

  // Smooth online interpolation & low-latency input state
  const netTargetsRef = useRef<Map<number, NetTankTarget>>(new Map());
  const netLastHudSyncRef = useRef<number>(0);
  const netHudKeyRef = useRef<string>('');
  const lastSentInputKeyRef = useRef<string>('');
  const lastSnapshotSeqRef = useRef<number>(-1);
  const lastSnapshotTsRef = useRef<number>(0);
  const clientMazeRoundRef = useRef<number>(-1);
  const lastSyncRequestMsRef = useRef<number>(0);

  // Diagnostics & WS reconnection state
  const sessionIdRef = useRef<string | null>(null);
  const activeWsUrlRef = useRef<string | null>(null);
  const wsManualCloseRef = useRef<boolean>(false);
  const wsReconnectAttemptRef = useRef<number>(0);
  const wsReconnectTotalRef = useRef<number>(0);
  const wsReconnectTimerRef = useRef<number | null>(null);
  const wsPingTimerRef = useRef<number | null>(null);
  const rttTrackerRef = useRef<RollingRtt>(new RollingRtt(20));
  const seqTrackerRef = useRef<SequenceGapTracker>(new SequenceGapTracker());

  const rendererRef = useRef<ArenaRenderer>(new ArenaRenderer());
  const inputTrackerRef = useRef<InputTracker>(new InputTracker());
  const transportRef = useRef<RoomTransport | null>(null);
  const connectingPromiseRef = useRef<Promise<RoomTransport> | null>(null);
  const unmountedRef = useRef<boolean>(false);

  const [hud, setHud] = useState<HudSnapshot>(() => ({
    phase: initialAutostart ? 'playing' : 'title',
    roundNumber: 1,
    targetScore: 5,
    tanks: arenaRef.current.tanks.map((t) => ({ ...t })),
    lastRoundWinnerId: null,
    matchWinnerId: null,
  }));

  const syncHudFromArena = useCallback((arena: ArenaState, phaseOverride?: GamePhase) => {
    const phase = phaseOverride ?? arena.phase;
    document.body.dataset.state = toBodyState(phase);
    setHud({
      phase,
      roundNumber: arena.roundNumber,
      targetScore: arena.targetScore,
      tanks: arena.tanks.map((t) => ({ ...t })),
      lastRoundWinnerId: arena.lastRoundWinnerId,
      matchWinnerId: arena.matchWinnerId,
    });
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    const prevTitle = document.title;
    document.title = 'Танки в лабиринте — chuits hub';
    document.body.dataset.state = toBodyState(appPhaseRef.current);

    return () => {
      unmountedRef.current = true;
      wsManualCloseRef.current = true;
      if (wsReconnectTimerRef.current !== null) {
        window.clearTimeout(wsReconnectTimerRef.current);
        wsReconnectTimerRef.current = null;
      }
      if (wsPingTimerRef.current !== null) {
        window.clearInterval(wsPingTimerRef.current);
        wsPingTimerRef.current = null;
      }
      transportRef.current?.close();
      transportRef.current = null;
      connectingPromiseRef.current = null;
      delete document.body.dataset.state;
      document.title = prevTitle;
    };
  }, []);

  // Poll real network diagnostics once per second while in an online room or match
  useEffect(() => {
    if (!room) {
      setDiagnostics(createEmptyDiagnostics());
      return;
    }
    let active = true;
    const update = async () => {
      if (!active || unmountedRef.current) return;
      const t = transportRef.current;
      if (t?.getDiagnostics) {
        const d = await t.getDiagnostics();
        if (!active || unmountedRef.current) return;
        d.skippedFrames = seqTrackerRef.current.getSkipped();
        if (d.packetLossPct === null) {
          d.packetLossPct = seqTrackerRef.current.getLossPct();
        }
        setDiagnostics(d);
      }
    };
    void update();
    const id = window.setInterval(() => {
      void update();
    }, 1000);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [room]);

  const applyNetSnapshot = useCallback(
    (snap: NetArenaSnapshot) => {
      const prevArena = arenaRef.current;
      const wasTitle = appPhaseRef.current === 'title';

      const roundChanged =
        wasTitle ||
        prevArena.roundNumber !== snap.roundNumber ||
        (prevArena.phase !== 'playing' && snap.phase === 'playing');

      // Ignore stale / out-of-order snapshots within the same round by both seq & ts
      if (snap.seq !== undefined && !roundChanged) {
        const res = seqTrackerRef.current.record(snap.seq, snap.ts, lastSnapshotTsRef.current || undefined);
        if (!res.accept) return;
      } else if (snap.seq !== undefined && roundChanged) {
        seqTrackerRef.current.reset();
        seqTrackerRef.current.record(snap.seq, snap.ts);
      }

      if (snap.seq !== undefined) {
        lastSnapshotSeqRef.current = roundChanged
          ? snap.seq
          : Math.max(lastSnapshotSeqRef.current, snap.seq);
      }
      if (typeof snap.ts === 'number' && Number.isFinite(snap.ts)) {
        lastSnapshotTsRef.current = roundChanged ? snap.ts : Math.max(lastSnapshotTsRef.current, snap.ts);
      }

      if (snap.maze) {
        clientMazeRoundRef.current = snap.roundNumber;
      } else if (snap.roundNumber !== clientMazeRoundRef.current) {
        const nowMs = performance.now();
        if (
          nowMs - lastSyncRequestMsRef.current >= 500 &&
          transportRef.current?.isOpen()
        ) {
          lastSyncRequestMsRef.current = nowMs;
          transportRef.current.send({ type: 'request_sync' });
        }
      }

      if (roundChanged) {
        rendererRef.current.resetEffects();
        inputTrackerRef.current.clearRoundTransition();
        lastSentInputKeyRef.current = '';
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
      }

      const maze = snap.maze ?? prevArena.maze;

      const nextTanks: TankState[] = snap.tanks.map((st) => {
        netTargetsRef.current.set(st.id, { x: st.x, y: st.y, angle: st.angle });
        const existing = !roundChanged ? prevArena.tanks.find((t) => t.id === st.id) : undefined;
        if (
          existing &&
          existing.alive &&
          st.alive &&
          Math.hypot(st.x - existing.x, st.y - existing.y) < 70
        ) {
          return {
            ...st,
            x: existing.x,
            y: existing.y,
            angle: existing.angle,
          };
        }
        return { ...st };
      });

      const prevProjMap = new Map(prevArena.projectiles.map((p) => [p.id, p]));
      const nextProjectiles = snap.projectiles.map((p) => {
        if (p.trail && p.trail.length > 0) return p;
        const prev = !roundChanged ? prevProjMap.get(p.id) : undefined;
        const trail = prev ? prev.trail.slice(-9) : [];
        trail.push({ x: p.x, y: p.y });
        return { ...p, trail };
      });

      const nextScorchMarks =
        snap.scorchMarks !== undefined
          ? snap.scorchMarks
          : roundChanged
          ? []
          : prevArena.scorchMarks;

      arenaRef.current = {
        phase: snap.phase,
        roundNumber: snap.roundNumber,
        targetScore: snap.targetScore,
        mapSize: snap.mapSize,
        maze,
        tanks: nextTanks,
        projectiles: nextProjectiles,
        powerups: snap.powerups,
        scorchMarks: nextScorchMarks,
        nextEntityId: prevArena.nextEntityId,
        roundTime: snap.roundTime,
        powerupSpawnTimer: 0,
        roundEndTimer: -1,
        lastRoundWinnerId: snap.lastRoundWinnerId,
        matchWinnerId: snap.matchWinnerId,
        hitstopTimer: 0,
        events: snap.events,
      };
      appPhaseRef.current = snap.phase;

      if (snap.events && snap.events.length > 0) {
        rendererRef.current.ingestEvents(snap.events);
        soundEngine.playEvents(snap.events);
      }

      const hudKey = `${snap.phase}|${snap.roundNumber}|${snap.tanks
        .map(
          (t) =>
            `${t.id}:${t.alive ? 1 : 0}:${t.score}:${t.ammo}:${t.weapon}:${t.weaponAmmo}:${Math.ceil(t.shieldTimer * 2)}`
        )
        .join(',')}`;
      const now = performance.now();
      if (hudKey !== netHudKeyRef.current || now - netLastHudSyncRef.current >= 100) {
        netHudKeyRef.current = hudKey;
        netLastHudSyncRef.current = now;
        syncHudFromArena(arenaRef.current, snap.phase);
      }
    },
    [syncHudFromArena]
  );

  const handleServerMessage = useCallback(
    (msg: ServerMessage) => {
      if (unmountedRef.current) return;

      if (msg.type === 'error') {
        setNetError(msg.message);
        return;
      }

      if (msg.type === 'pong') {
        if (typeof msg.clientTs === 'number' && Number.isFinite(msg.clientTs)) {
          rttTrackerRef.current.add(Date.now() - msg.clientTs);
        }
        return;
      }

      if (msg.type === 'room_joined') {
        lastSnapshotSeqRef.current = -1;
        lastSnapshotTsRef.current = 0;
        clientMazeRoundRef.current = -1;
        seqTrackerRef.current.reset();
        if (msg.sessionId) {
          sessionIdRef.current = msg.sessionId;
        }
        setNetError(null);
        setRoom(msg.room);
        setLocalSlotId(msg.playerSlotId);
        localSlotIdRef.current = msg.playerSlotId;
        return;
      }

      if (msg.type === 'room_updated') {
        setRoom(msg.room);
        if (!msg.room.inGame && isOnlineActiveRef.current) {
          isOnlineActiveRef.current = false;
          lastSnapshotSeqRef.current = -1;
          clientMazeRoundRef.current = -1;
          netTargetsRef.current.clear();
          appPhaseRef.current = 'title';
          arenaRef.current = createAttractArena();
          syncHudFromArena(arenaRef.current, 'title');
        }
        return;
      }

      if (msg.type === 'arena_snapshot') {
        isOnlineActiveRef.current = true;
        applyNetSnapshot(msg.state);
      }
    },
    [applyNetSnapshot, syncHudFromArena]
  );

  const handleTransportDisconnect = useCallback(() => {
    if (unmountedRef.current) return;
    setNetConnecting(false);
    setHostBgWarning(false);
    inputTrackerRef.current.clearAll();
    const hadSession = isOnlineActiveRef.current || roomRef.current !== null;
    isOnlineActiveRef.current = false;
    lastSnapshotSeqRef.current = -1;
    lastSnapshotTsRef.current = 0;
    clientMazeRoundRef.current = -1;
    sessionIdRef.current = null;
    netTargetsRef.current.clear();
    seqTrackerRef.current.reset();
    rttTrackerRef.current.reset();
    setRoom(null);
    setLocalSlotId(null);
    localSlotIdRef.current = null;
    if (appPhaseRef.current !== 'title') {
      appPhaseRef.current = 'title';
      arenaRef.current = createAttractArena();
      syncHudFromArena(arenaRef.current, 'title');
    }
    if (hadSession) {
      setNetError('Соединение с комнатой прервано');
    }
  }, [syncHudFromArena]);

  const createStaticTransport = useCallback((): RoomTransport => {
    activeWsUrlRef.current = null;
    const t = new StaticP2pRoomTransport({
      onMessage: handleServerMessage,
      onClose: handleTransportDisconnect,
      onConnectingChange: (connecting) => {
        if (!unmountedRef.current) setNetConnecting(connecting);
      },
      onBackgroundWarning: (hidden) => {
        if (!unmountedRef.current) setHostBgWarning(hidden);
      },
    });
    transportRef.current = t;
    return t;
  }, [handleServerMessage, handleTransportDisconnect]);

  const openWsConnection = useCallback(
    (wsUrl: string, isReconnect: boolean): Promise<RoomTransport | null> => {
      return new Promise<RoomTransport | null>((resolve) => {
        let settled = false;
        let opened = false;

        const finishFail = () => {
          if (settled) return;
          settled = true;
          resolve(null);
        };

        let ws: WebSocket;
        try {
          ws = new WebSocket(wsUrl);
        } catch {
          finishFail();
          return;
        }

        const connectTimer = window.setTimeout(() => {
          if (!opened) {
            try {
              ws.close();
            } catch {
              // Ignore
            }
            finishFail();
          }
        }, 4000);

        ws.onopen = () => {
          window.clearTimeout(connectTimer);
          if (unmountedRef.current) {
            ws.close();
            finishFail();
            return;
          }
          opened = true;
          settled = true;
          activeWsUrlRef.current = wsUrl;
          wsManualCloseRef.current = false;
          if (isReconnect) {
            wsReconnectTotalRef.current += 1;
          }
          wsReconnectAttemptRef.current = 0;

          if (wsPingTimerRef.current !== null) {
            window.clearInterval(wsPingTimerRef.current);
          }
          const sendPing = () => {
            if (ws.readyState === WebSocket.OPEN) {
              try {
                ws.send(JSON.stringify({ type: 'ping', clientTs: Date.now() }));
              } catch {
                // Ignore
              }
            }
          };
          sendPing();
          wsPingTimerRef.current = window.setInterval(sendPing, WS_PING_INTERVAL_MS);

          const wrapper: RoomTransport = {
            isOpen: () => ws.readyState === WebSocket.OPEN,
            send: (payload) => {
              if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify(payload));
              }
            },
            close: () => {
              wsManualCloseRef.current = true;
              if (wsPingTimerRef.current !== null) {
                window.clearInterval(wsPingTimerRef.current);
                wsPingTimerRef.current = null;
              }
              if (wsReconnectTimerRef.current !== null) {
                window.clearTimeout(wsReconnectTimerRef.current);
                wsReconnectTimerRef.current = null;
              }
              ws.onclose = null;
              ws.onerror = null;
              ws.onmessage = null;
              if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
                ws.close();
              }
            },
            getDiagnostics: async () => {
              const d = createEmptyDiagnostics();
              d.transport = 'WebSocket';
              d.connectionType = 'Relay';
              d.rttMs = rttTrackerRef.current.getLast();
              d.avgRttMs = rttTrackerRef.current.getAverage();
              d.bufferedAmountBytes = ws.bufferedAmount;
              d.reconnectCount = wsReconnectTotalRef.current;
              d.skippedFrames = seqTrackerRef.current.getSkipped();
              d.packetLossPct = seqTrackerRef.current.getLossPct();
              return d;
            },
          };

          transportRef.current = wrapper;

          if (isReconnect && roomRef.current && sessionIdRef.current) {
            wrapper.send({
              type: 'rejoin_room',
              code: roomRef.current.code,
              sessionId: sessionIdRef.current,
              playerName,
            });
          }

          resolve(wrapper);
        };

        ws.onerror = () => {
          window.clearTimeout(connectTimer);
          if (!opened) finishFail();
        };

        ws.onclose = () => {
          window.clearTimeout(connectTimer);
          if (wsPingTimerRef.current !== null) {
            window.clearInterval(wsPingTimerRef.current);
            wsPingTimerRef.current = null;
          }
          if (!opened) {
            finishFail();
            return;
          }
          transportRef.current = null;
          inputTrackerRef.current.clearAll();

          // Attempt bounded exponential-backoff reconnect when we have an active sessionId
          if (
            !unmountedRef.current &&
            !wsManualCloseRef.current &&
            roomRef.current &&
            sessionIdRef.current &&
            wsReconnectAttemptRef.current < WS_RECONNECT_BACKOFF_MS.length
          ) {
            const delay = WS_RECONNECT_BACKOFF_MS[wsReconnectAttemptRef.current];
            wsReconnectAttemptRef.current += 1;
            setNetConnecting(true);
            setNetError('Переподключение к серверу...');
            wsReconnectTimerRef.current = window.setTimeout(() => {
              wsReconnectTimerRef.current = null;
              if (unmountedRef.current || wsManualCloseRef.current) return;
              void openWsConnection(wsUrl, true).then((next) => {
                if (unmountedRef.current) return;
                if (next) {
                  setNetConnecting(false);
                  setNetError(null);
                } else {
                  setNetConnecting(false);
                  handleTransportDisconnect();
                }
              });
            }, delay);
            return;
          }

          handleTransportDisconnect();
        };

        ws.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data as string) as ServerMessage;
            handleServerMessage(msg);
          } catch {
            // Ignore malformed JSON
          }
        };
      });
    },
    [handleServerMessage, handleTransportDisconnect, playerName]
  );

  const ensureTransport = useCallback((): Promise<RoomTransport> => {
    if (transportRef.current && transportRef.current.isOpen()) {
      return Promise.resolve(transportRef.current);
    }
    if (connectingPromiseRef.current) {
      return connectingPromiseRef.current;
    }

    setNetError(null);

    // Explicit VITE_WS_URL or local dev server only — never blindly probe /ws on GitHub Pages or custom domains
    const wsUrl = resolveGameWsUrl();
    if (!wsUrl) {
      return Promise.resolve(createStaticTransport());
    }

    setNetConnecting(true);
    const promise = openWsConnection(wsUrl, false).then((wsTransport) => {
      connectingPromiseRef.current = null;
      if (!unmountedRef.current) setNetConnecting(false);
      if (wsTransport) return wsTransport;
      return createStaticTransport();
    });

    connectingPromiseRef.current = promise;
    return promise;
  }, [createStaticTransport, openWsConnection]);

  const sendNet = useCallback(
    async (payload: ClientMessage) => {
      try {
        const transport = await ensureTransport();
        transport.send(payload);
      } catch {
        // Handled by netError
      }
    },
    [ensureTransport]
  );

  const handleStartLocal = useCallback(() => {
    const activeCount = localSlots.filter((s) => s.type !== 'empty').length;
    if (activeCount < 2) return;

    isOnlineActiveRef.current = false;
    const newArena = createArenaState(
      { slots: localSlots, targetScore, mapSize },
      undefined,
      'playing'
    );
    arenaRef.current = newArena;
    appPhaseRef.current = 'playing';
    roundOverHoldRef.current = 0;
    rendererRef.current.resetEffects();
    inputTrackerRef.current.clearRoundTransition();
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    syncHudFromArena(newArena, 'playing');
  }, [localSlots, mapSize, syncHudFromArena, targetScore]);

  const handleTogglePause = useCallback(() => {
    if (isOnlineActiveRef.current) return;
    if (appPhaseRef.current === 'playing') {
      appPhaseRef.current = 'paused';
      arenaRef.current.phase = 'paused';
      inputTrackerRef.current.clearAll();
      syncHudFromArena(arenaRef.current, 'paused');
    } else if (appPhaseRef.current === 'paused') {
      appPhaseRef.current = 'playing';
      arenaRef.current.phase = 'playing';
      inputTrackerRef.current.clearRoundTransition();
      syncHudFromArena(arenaRef.current, 'playing');
    }
  }, [syncHudFromArena]);

  const handleRestartMatch = useCallback(() => {
    if (isOnlineActiveRef.current) {
      inputTrackerRef.current.clearRoundTransition();
      void sendNet({ type: 'restart_match' });
      return;
    }
    startNextRound(arenaRef.current, undefined, true);
    appPhaseRef.current = 'playing';
    roundOverHoldRef.current = 0;
    rendererRef.current.resetEffects();
    inputTrackerRef.current.clearRoundTransition();
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    syncHudFromArena(arenaRef.current, 'playing');
  }, [sendNet, syncHudFromArena]);

  const handleRestartRound = useCallback(() => {
    if (isOnlineActiveRef.current || appPhaseRef.current === 'title') return;
    startNextRound(arenaRef.current, undefined, false);
    appPhaseRef.current = 'playing';
    roundOverHoldRef.current = 0;
    rendererRef.current.resetEffects();
    inputTrackerRef.current.clearRoundTransition();
    syncHudFromArena(arenaRef.current, 'playing');
  }, [syncHudFromArena]);

  const handleReturnTitle = useCallback(() => {
    if (isOnlineActiveRef.current) {
      isOnlineActiveRef.current = false;
      lastSnapshotSeqRef.current = -1;
      clientMazeRoundRef.current = -1;
      netTargetsRef.current.clear();
      const isHost =
        roomRef.current !== null && localSlotIdRef.current === roomRef.current.hostSlotId;
      if (isHost) {
        if (transportRef.current?.isOpen()) {
          transportRef.current.send({ type: 'return_lobby' });
        }
      } else {
        if (transportRef.current?.isOpen()) {
          transportRef.current.send({ type: 'leave_room' });
        }
        setRoom(null);
        setLocalSlotId(null);
        localSlotIdRef.current = null;
      }
    }
    appPhaseRef.current = 'title';
    arenaRef.current = createAttractArena();
    rendererRef.current.resetEffects();
    inputTrackerRef.current.clearAll();
    syncHudFromArena(arenaRef.current, 'title');
  }, [syncHudFromArena]);

  const handleExitToHub = useCallback(() => {
    transportRef.current?.close();
    transportRef.current = null;
    isOnlineActiveRef.current = false;
    inputTrackerRef.current.clearAll();
    onExit();
  }, [onExit]);

  const handleToggleMute = useCallback(() => {
    const nextMuted = soundEngine.toggleMute();
    setMuted(nextMuted);
  }, []);

  // Keyboard listeners + blur/visibility hygiene
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isInputFocused =
        target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable;

      if (isInputFocused) return;

      if (e.code === 'KeyM' && appPhaseRef.current !== 'playing') {
        handleToggleMute();
        return;
      }

      if (appPhaseRef.current === 'title') {
        if ((e.code === 'Enter' || e.code === 'Space') && mode === 'local') {
          e.preventDefault();
          handleStartLocal();
        }
        return;
      }

      if (e.code === 'Escape' || e.code === 'KeyP') {
        if (appPhaseRef.current === 'playing' || appPhaseRef.current === 'paused') {
          e.preventDefault();
          handleTogglePause();
          return;
        }
      }

      if (e.code === 'KeyR' && appPhaseRef.current === 'playing' && !isOnlineActiveRef.current) {
        const slot4Human = arenaRef.current.tanks.some((t) => t.id === 3 && !t.isBot);
        if (!slot4Human) {
          e.preventDefault();
          handleRestartRound();
          return;
        }
      }

      if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter'].includes(e.code)) {
        e.preventDefault();
      }

      if (appPhaseRef.current !== 'playing') return;

      inputTrackerRef.current.handleKeyDown(e.code);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      inputTrackerRef.current.handleKeyUp(e.code);
    };

    const onClearKeys = () => {
      inputTrackerRef.current.clearAll();
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onClearKeys);
    document.addEventListener('visibilitychange', onClearKeys);

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onClearKeys);
      document.removeEventListener('visibilitychange', onClearKeys);
    };
  }, [handleRestartRound, handleStartLocal, handleToggleMute, handleTogglePause, mode]);

  // Isolated 60fps Canvas & Simulation Loop
  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let cssWidth = container.clientWidth;
    let cssHeight = container.clientHeight;

    const updateCanvasSize = () => {
      const rect = container.getBoundingClientRect();
      cssWidth = Math.max(300, Math.floor(rect.width));
      cssHeight = Math.max(240, Math.floor(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(cssWidth * dpr);
      canvas.height = Math.floor(cssHeight * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    updateCanvasSize();
    const ro = new ResizeObserver(updateCanvasSize);
    ro.observe(container);

    let rafId = 0;
    let lastTime = performance.now();
    let hudSyncAccum = 0;
    let netKeepaliveAccum = 0;

    const frame = (now: number) => {
      const rawDt = (now - lastTime) / 1000;
      lastTime = now;
      const dt = Math.min(Math.max(rawDt, 0), 0.05);
      const timeSec = now / 1000;

      const phase = appPhaseRef.current;
      const arena = arenaRef.current;

      if (phase === 'title') {
        if (arena.phase === 'playing') {
          stepArena(arena, {}, dt);
          rendererRef.current.ingestEvents(arena.events);
        } else if (arena.phase === 'round_over' || arena.phase === 'match_over') {
          roundOverHoldRef.current += dt;
          if (roundOverHoldRef.current >= 1.4) {
            roundOverHoldRef.current = 0;
            startNextRound(arena, undefined, true);
          }
        }
        rendererRef.current.updateEffects(arena, dt);
        inputTrackerRef.current.consumeFrameEdge();
      } else if (isOnlineActiveRef.current) {
        netKeepaliveAccum += dt;
        const p1 = inputTrackerRef.current.readPlayerInput(0);
        const p2 = inputTrackerRef.current.readPlayerInput(1);
        const combined =
          arena.phase === 'playing'
            ? {
                forward: p1.forward || p2.forward,
                backward: p1.backward || p2.backward,
                left: p1.left || p2.left,
                right: p1.right || p2.right,
                fireJustPressed: p1.fireJustPressed || p2.fireJustPressed,
                fireHeld: Boolean(p1.fireHeld || p2.fireHeld),
              }
            : {
                forward: false,
                backward: false,
                left: false,
                right: false,
                fireJustPressed: false,
                fireHeld: false,
              };

        const inputKey = `${combined.forward ? 1 : 0}${combined.backward ? 1 : 0}${combined.left ? 1 : 0}${combined.right ? 1 : 0}${combined.fireHeld ? 1 : 0}`;
        if (
          combined.fireJustPressed ||
          inputKey !== lastSentInputKeyRef.current ||
          netKeepaliveAccum >= 0.045
        ) {
          netKeepaliveAccum = 0;
          lastSentInputKeyRef.current = inputKey;
          if (transportRef.current && transportRef.current.isOpen()) {
            transportRef.current.send({ type: 'input', ...combined });
          }
        }
        inputTrackerRef.current.consumeFrameEdge();

        if (arena.phase === 'playing') {
          const blend = 1 - Math.exp(-20 * dt);
          const mySlot = localSlotIdRef.current;

          for (const tank of arena.tanks) {
            if (!tank.alive) continue;
            if (tank.id === mySlot && tank.activeMissileId === null) {
              let turnDir = 0;
              if (combined.left) turnDir -= 1;
              if (combined.right) turnDir += 1;
              tank.angle = normalizeAngle(tank.angle + turnDir * TANK_TURN_SPEED * dt);

              let moveSpeed = 0;
              if (combined.forward && !combined.backward) moveSpeed = TANK_FORWARD_SPEED;
              else if (combined.backward && !combined.forward) moveSpeed = -TANK_BACKWARD_SPEED;
              if (moveSpeed !== 0) {
                const res = resolveCircleWallCollisions(
                  tank.x + Math.cos(tank.angle) * moveSpeed * dt,
                  tank.y + Math.sin(tank.angle) * moveSpeed * dt,
                  TANK_RADIUS,
                  arena.maze.walls,
                  arena.maze.width,
                  arena.maze.height
                );
                tank.x = res.x;
                tank.y = res.y;
              }
            }

            const target = netTargetsRef.current.get(tank.id);
            if (target) {
              const posBlend = tank.id === mySlot ? 1 - Math.exp(-10 * dt) : blend;
              tank.x += (target.x - tank.x) * posBlend;
              tank.y += (target.y - tank.y) * posBlend;
              const angleDiff = normalizeAngle(target.angle - tank.angle);
              tank.angle = normalizeAngle(tank.angle + angleDiff * posBlend);
            }
          }

          for (const proj of arena.projectiles) {
            stepProjectileMove(proj, dt, arena.maze.walls, arena.maze.width, arena.maze.height);
          }
        }

        rendererRef.current.updateEffects(arena, dt);
      } else {
        if (phase === 'playing') {
          if (arena.phase === 'playing') {
            const inputs: InputMap = {};
            for (const tank of arena.tanks) {
              if (!tank.isBot) {
                inputs[tank.id] = inputTrackerRef.current.readPlayerInput(tank.id);
              }
            }
            stepArena(arena, inputs, dt);
            inputTrackerRef.current.consumeFrameEdge();

            if (arena.events.length > 0) {
              rendererRef.current.ingestEvents(arena.events);
              soundEngine.playEvents(arena.events);
            }

            if (arena.phase !== 'playing') {
              appPhaseRef.current = arena.phase;
              roundOverHoldRef.current = 0;
              inputTrackerRef.current.clearRoundTransition();
              syncHudFromArena(arena, arena.phase);
            }
          }
          rendererRef.current.updateEffects(arena, dt);
        } else if (phase === 'round_over') {
          inputTrackerRef.current.consumeFrameEdge();
          roundOverHoldRef.current += dt;
          rendererRef.current.updateEffects(arena, dt);
          if (roundOverHoldRef.current >= 1.8) {
            roundOverHoldRef.current = 0;
            startNextRound(arena, undefined, false);
            appPhaseRef.current = 'playing';
            rendererRef.current.resetEffects();
            inputTrackerRef.current.clearRoundTransition();
            syncHudFromArena(arena, 'playing');
          }
        } else {
          inputTrackerRef.current.consumeFrameEdge();
        }

        hudSyncAccum += dt;
        if (hudSyncAccum >= 0.08 && (phase === 'playing' || phase === 'round_over')) {
          hudSyncAccum = 0;
          syncHudFromArena(arena, appPhaseRef.current);
        }
      }

      rendererRef.current.render(ctx, cssWidth, cssHeight, arena, timeSec, phase === 'title');

      rafId = requestAnimationFrame(frame);
    };

    rafId = requestAnimationFrame(frame);

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [syncHudFromArena]);

  const handleLocalSlotChange = (slotId: number, type: SlotType) => {
    setLocalSlots((prev) =>
      prev.map((s) =>
        s.id === slotId
          ? {
              ...s,
              type,
              label:
                type === 'bot'
                  ? `Бот ${slotId + 1}`
                  : TANK_PALETTES[slotId]?.name ?? `Игрок ${slotId + 1}`,
            }
          : s
      )
    );
  };

  return (
    <main className="fixed inset-0 z-50 w-full h-full overflow-hidden select-none bg-[#11151B]">
      <div ref={containerRef} className="w-full h-full">
        <canvas ref={canvasRef} data-testid="game-canvas" className="block w-full h-full" />
      </div>

      {hud.phase === 'title' && (
        <TitleScreen
          mode={mode}
          onModeChange={(m) => {
            setMode(m);
            setNetError(null);
          }}
          localSlots={localSlots}
          onLocalSlotChange={handleLocalSlotChange}
          targetScore={targetScore}
          onTargetScoreChange={(sc) => {
            setTargetScore(sc);
            if (room && localSlotId === room.hostSlotId) {
              void sendNet({ type: 'update_config', targetScore: sc, mapSize });
            }
          }}
          mapSize={mapSize}
          onMapSizeChange={(sz) => {
            setMapSize(sz);
            if (room && localSlotId === room.hostSlotId) {
              void sendNet({ type: 'update_config', targetScore, mapSize: sz });
            }
          }}
          onStartLocal={handleStartLocal}
          playerName={playerName}
          onPlayerNameChange={handlePlayerNameChange}
          joinCode={joinCode}
          onJoinCodeChange={setJoinCode}
          room={room}
          localSlotId={localSlotId}
          netError={netError}
          netConnecting={netConnecting}
          onCreateRoom={() =>
            void sendNet({ type: 'create_room', targetScore, mapSize, playerName })
          }
          onJoinRoom={() => void sendNet({ type: 'join_room', code: joinCode, playerName })}
          onLeaveRoom={() => {
            if (transportRef.current?.isOpen()) {
              transportRef.current.send({ type: 'leave_room' });
            }
            lastSnapshotSeqRef.current = -1;
            clientMazeRoundRef.current = -1;
            setRoom(null);
            setLocalSlotId(null);
            localSlotIdRef.current = null;
          }}
          onOnlineSlotToggle={(slotId, slotMode) =>
            void sendNet({ type: 'set_slot', slotIndex: slotId, mode: slotMode })
          }
          onStartOnline={() => void sendNet({ type: 'start_match' })}
          onExit={handleExitToHub}
        />
      )}

      {hud.phase !== 'title' && (
        <GameHud
          phase={hud.phase}
          roundNumber={hud.roundNumber}
          targetScore={hud.targetScore}
          tanks={hud.tanks}
          lastRoundWinnerId={hud.lastRoundWinnerId}
          muted={muted}
          isOnline={isOnlineActiveRef.current}
          localSlotId={localSlotId}
          onToggleMute={handleToggleMute}
          onPause={handleTogglePause}
          onRestartRound={handleRestartRound}
          onReturnTitle={handleReturnTitle}
        />
      )}

      {room && (
        <div className="fixed bottom-3 right-3 z-[60] w-[280px] sm:w-[320px] flex flex-col gap-1.5 pointer-events-auto">
          {hostBgWarning && (
            <div className="rounded-lg border border-amber-500/40 bg-zinc-950/95 px-2.5 py-1.5 text-[11px] text-amber-200">
              Вкладка хоста в фоне — возможны задержки у игроков
            </div>
          )}
          <NetworkDiagnosticsPanel diagnostics={diagnostics} compact />
        </div>
      )}

      <StatusModals
        phase={hud.phase}
        tanks={hud.tanks}
        matchWinnerId={hud.matchWinnerId}
        roundNumber={hud.roundNumber}
        isOnline={isOnlineActiveRef.current}
        isOnlineHost={room !== null && localSlotId === room.hostSlotId}
        onResume={handleTogglePause}
        onRestart={handleRestartMatch}
        onReturnTitle={handleReturnTitle}
        onExit={handleExitToHub}
      />
    </main>
  );
};
