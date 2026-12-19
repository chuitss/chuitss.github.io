import type { DataConnection, Peer } from 'peerjs';
import { loadRtcConfiguration } from '../config/network';

export interface PongOnlineOptions {
  onStatus(status: 'waiting' | 'connected' | 'disconnected', detail?: string): void;
  onMessage(message: unknown): void;
  signal?: AbortSignal;
}

export interface PongConnection {
  code: string;
  send(message: object): void;
  close(): void;
}

const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const HOST = 'chuits-pong-v1-';
const LABEL = 'chuits-pong/1';
const TIMEOUT = 15_000;
const BUSY = 'В комнате уже есть два игрока.';
const LOST = 'Связь с соперником прервалась. Создайте новую комнату.';
const UNREACHABLE = 'Не удалось соединиться. Проверьте код и сеть у обоих игроков.';
const STOPPED = 'Подключение отменено.';
const COLLISION = 'Код комнаты уже занят.';

function makeCode() {
  const values = crypto.getRandomValues(new Uint8Array(6));
  return Array.from(values, b => LETTERS[b % LETTERS.length]).join('');
}

// No backend runs on Pages: PeerJS registers only the room ID on its signaling
// service; input and game state travel over the two browsers' RTCDataChannel.
type MakePeer = (id: string) => Promise<Peer>;
const browserPeer: MakePeer = async id => {
  const [{ Peer, util }, config] = await Promise.all([import('peerjs'), loadRtcConfiguration()]);
  const servers = config.iceServers || [];
  const hasTurn = (s: RTCIceServer) => [s.urls].flat().some(url => /^turns?:/i.test(url));
  // Preserve the library's own public relay fallback if the site has no TURN.
  if (!servers.some(hasTurn)) config.iceServers = [...servers, ...util.defaultConfig.iceServers.filter(hasTurn)];
  return new Peer(id, { config, debug: 0 });
};

export function openPongTransport(
  host: boolean, code: string, options: PongOnlineOptions,
  makePeer: MakePeer = browserPeer, timeout = TIMEOUT,
): Promise<PongConnection> {
  const { signal, onStatus, onMessage } = options;
  return new Promise((resolve, reject) => {
    let peer: Peer | undefined, opponent: DataConnection | undefined;
    let ended = false, admitted = false, settled = false;
    const pending = new Map<DataConnection, ReturnType<typeof setTimeout>>();
    const startup = setTimeout(() => stop(UNREACHABLE), timeout);
    const cancel = () => stop(STOPPED, false);
    // State and direction packets are complete snapshots, not events. Once the
    // transport is backed up, queue only the newest one for this direction.
    let latest: object | undefined, retry: ReturnType<typeof setTimeout> | undefined;
    function write(conn: DataConnection, message: object) {
      try { conn.send({ kind: 'game', value: message }); }
      catch { stop(LOST); }
    }
    function flushLatest() {
      if (!latest || !opponent?.open || ended) return;
      const link = opponent;
      if (link.dataChannel.bufferedAmount > 0 ||
          ('bufferSize' in link && typeof link.bufferSize === 'number' && link.bufferSize > 0)) {
        // Poll only while stalled; keyup must drain even if the guest stops rendering.
        retry ??= setTimeout(() => { retry = undefined; flushLatest(); }, 16);
        return;
      }
      clearTimeout(retry); retry = undefined;
      const current = latest; latest = undefined;
      write(link, current);
    }
    const session: PongConnection = {
      code, close: cancel,
      send(message) {
        if (ended || !admitted || !opponent?.open) return;
        if ('t' in message && message.t === (host ? 'state' : 'input')) {
          latest = message; flushLatest();
        } else write(opponent, message);
      },
    };
    function ready() {
      if (!settled) { settled = true; clearTimeout(startup); resolve(session); }
    }
    function forget(conn: DataConnection) {
      clearTimeout(pending.get(conn));
      pending.delete(conn);
    }
    function stop(detail: string, notify = true) {
      if (ended) return;
      ended = true;
      clearTimeout(retry); latest = undefined;
      signal?.removeEventListener('abort', cancel);
      clearTimeout(startup);
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
      peer?.destroy();
      if (!settled) reject(new Error(detail));
      if (notify && settled) onStatus('disconnected', detail);
    }
    function watch(conn: DataConnection) {
      if (ended || conn.label !== LABEL || (!host && opponent && conn !== opponent)) {
        conn.close(); return;
      }
      pending.set(conn, setTimeout(() => {
        forget(conn);
        if (!host) stop(UNREACHABLE);
        else conn.close();
      }, timeout));
      conn.on('open', () => {
        if (!ended && !host) conn.send({ kind: 'join' });
      });
      conn.on('data', (raw: unknown) => {
        if (ended || !raw || typeof raw !== 'object' || !('kind' in raw)) return;
        if (host && raw.kind === 'join' && pending.has(conn)) {
          forget(conn);
          if (opponent) {
            conn.send({ kind: 'full' });
            conn.close({ flush: true });
            return;
          }
          opponent = conn;
          admitted = true;
          conn.send({ kind: 'accepted' });
          onStatus('connected');
        } else if (!host && !admitted && raw.kind === 'accepted' && conn === opponent) {
          forget(conn); admitted = true; ready(); onStatus('connected');
        } else if (!host && !admitted && raw.kind === 'full') {
          stop(BUSY);
        } else if (admitted && opponent === conn && raw.kind === 'game' && 'value' in raw) {
          onMessage(raw.value);
        }
      });
      const lost = () => {
        forget(conn);
        if (!ended && conn === opponent) stop(admitted ? LOST : UNREACHABLE);
      };
      conn.on('close', lost);
      conn.on('error', lost);
    }
    if (signal?.aborted) { cancel(); return; }
    signal?.addEventListener('abort', cancel, { once: true });
    const id = host ? HOST + code : 'chuits-pong-guest-' + crypto.randomUUID();
    makePeer(id).then(p => {
      if (ended) { p.destroy(); return; }
      peer = p;
      p.on('connection', conn => { if (host) watch(conn); else conn.close(); });
      p.on('error', err => {
        if (!p.destroyed && ((admitted && (err.type === 'network' || err.type === 'disconnected')) ||
          (host && (err.type === 'peer-unavailable' || err.type === 'webrtc')))) return;
        stop(err.type === 'unavailable-id' && host ? COLLISION :
          err.type === 'peer-unavailable' ? 'Комната не найдена. Проверьте код у ведущего.' : UNREACHABLE);
      });
      p.on('disconnected', () => { if (!admitted) stop(UNREACHABLE); });
      p.on('close', () => stop(LOST));
      p.on('open', () => {
        if (ended || settled) return;
        if (host) { ready(); onStatus('waiting'); return; }
        try {
          opponent = p.connect(HOST + code, { label: LABEL, reliable: true, serialization: 'json' });
          watch(opponent);
        } catch { stop(UNREACHABLE); }
      });
    }).catch(() => stop(UNREACHABLE));
  });
}

export async function createPongRoom(options: PongOnlineOptions): Promise<PongConnection> {
  for (let attempt = 0; ; attempt++) {
    try { return await openPongTransport(true, makeCode(), options); }
    catch (e) { if (attempt >= 2 || options.signal?.aborted || !(e instanceof Error) || e.message !== COLLISION) throw e; }
  }
}

export function joinPongRoom(raw: string, options: PongOnlineOptions): Promise<PongConnection> {
  const code = raw.trim().toUpperCase();
  if (!/^[A-HJ-NP-Z2-9]{6}$/.test(code)) return Promise.reject(new Error('Введите код комнаты из шести символов.'));
  return openPongTransport(false, code, options);
}
