import Peer, { DataConnection } from 'peerjs';
import { FileDescriptor, FileProtocolMessage } from '../utils/p2pProtocol';
import { loadIceServers } from '../config/network';
import { extractWebRtcStats, WebRtcStatsSnapshot } from '../utils/diagnostics';

export type DirectChannelMessage =
  | {
      kind: 'direct-hello';
      deviceId: string;
      name: string;
      platform: string;
      shortCode: string;
      peerJsId?: string;
    }
  | {
      kind: 'direct-transfer-request';
      transferId: string;
      fromId: string;
      fromName: string;
      fromShortCode?: string;
      files: FileDescriptor[];
      totalSize: number;
    }
  | {
      kind: 'direct-transfer-ring';
      transferId: string;
    }
  | {
      kind: 'direct-transfer-accept';
      transferId: string;
    }
  | {
      kind: 'direct-transfer-decline';
      transferId: string;
    }
  | {
      kind: 'direct-transfer-cancel';
      transferId: string;
    }
  | {
      kind: 'direct-control-frame';
      transferId: string;
      frame: string;
    }
  | {
      kind: 'direct-file-proto';
      transferId: string;
      proto: FileProtocolMessage;
    };

const RECONNECT_BACKOFF_MS = [3000, 6000, 12000, 20000];
const MAX_AUTO_RECONNECT_ATTEMPTS = 10;
const CONNECT_TIMEOUT_MS = 10000;
const QUEUE_TTL_MS = 10000;

export class PeerDirectClient {
  private peer: Peer | null = null;
  private peerJsId = '';
  private useFallbackId = false;
  private readonly shortCode: string;
  private readonly deviceId: string;
  private deviceName: string;
  private readonly platform: string;
  private closed = false;

  private backoffStep = 0;
  private reconnectTimer: number | null = null;
  private reconnectAttempts = 0;
  private totalReconnects = 0;
  private everOpened = false;
  private iceServers: RTCIceServer[] = [];

  private connsByDeviceId = new Map<string, DataConnection>();
  private deviceIdByConn = new Map<DataConnection, string>();
  private connCleanup = new Map<DataConnection, () => void>();
  private pendingTimers = new Map<string, number>();
  private connectingPeerIds = new Set<string>();
  private queuedTargets = new Map<string, number>(); // peerJsId -> expiresAtMs

  private onReady: (shortCode: string, peerJsId: string) => void;
  private onStatusChange: (ready: boolean) => void;
  private onPeerConnected: (peer: {
    id: string;
    name: string;
    platform: string;
    shortCode: string;
    peerJsId?: string;
  }) => void;
  private onPeerDisconnected: (deviceId: string) => void;
  private onMessage: (fromDeviceId: string, msg: DirectChannelMessage) => void;
  private onBinary: (fromDeviceId: string, transferId: string, data: ArrayBuffer) => void;
  private onRawBinary?: (fromDeviceId: string, data: ArrayBuffer) => void;
  private onConnectIssue: (reason: 'unavailable' | 'timeout' | 'other') => void;

  constructor(opts: {
    shortCode: string;
    deviceId: string;
    deviceName: string;
    platform: string;
    onReady: (shortCode: string, peerJsId: string) => void;
    onStatusChange: (ready: boolean) => void;
    onPeerConnected: (peer: {
      id: string;
      name: string;
      platform: string;
      shortCode: string;
      peerJsId?: string;
    }) => void;
    onPeerDisconnected: (deviceId: string) => void;
    onMessage: (fromDeviceId: string, msg: DirectChannelMessage) => void;
    onBinary: (fromDeviceId: string, transferId: string, data: ArrayBuffer) => void;
    onRawBinary?: (fromDeviceId: string, data: ArrayBuffer) => void;
    onConnectIssue: (reason: 'unavailable' | 'timeout' | 'other') => void;
  }) {
    this.shortCode = opts.shortCode;
    this.deviceId = opts.deviceId;
    this.deviceName = opts.deviceName;
    this.platform = opts.platform;
    this.onReady = opts.onReady;
    this.onStatusChange = opts.onStatusChange;
    this.onPeerConnected = opts.onPeerConnected;
    this.onPeerDisconnected = opts.onPeerDisconnected;
    this.onMessage = opts.onMessage;
    this.onBinary = opts.onBinary;
    this.onRawBinary = opts.onRawBinary;
    this.onConnectIssue = opts.onConnectIssue;

    void this.bootstrap();
  }

  private async bootstrap(): Promise<void> {
    this.iceServers = await loadIceServers();
    if (this.closed) return;
    this.initPeer(`chuits-p2p-${this.shortCode}`);
  }

  private clearTargetPending(targetPeerJsId: string): void {
    const timer = this.pendingTimers.get(targetPeerJsId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.pendingTimers.delete(targetPeerJsId);
    }
    this.connectingPeerIds.delete(targetPeerJsId);
  }

  private isConnUsable(conn: DataConnection | undefined): boolean {
    if (!conn || !conn.open) return false;
    const dc = (conn as DataConnection & { dataChannel?: RTCDataChannel }).dataChannel;
    if (dc && dc.readyState !== 'open') return false;
    return true;
  }

  private scheduleReconnect(forceRecreate = false): void {
    if (this.closed || this.reconnectTimer !== null) return;
    if (this.reconnectAttempts >= MAX_AUTO_RECONNECT_ATTEMPTS) return;
    this.reconnectAttempts += 1;
    const delay = RECONNECT_BACKOFF_MS[Math.min(this.backoffStep, RECONNECT_BACKOFF_MS.length - 1)];
    this.backoffStep = Math.min(this.backoffStep + 1, RECONNECT_BACKOFF_MS.length - 1);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) return;
      const peer = this.peer;
      if (!forceRecreate && peer && !peer.destroyed && peer.disconnected) {
        try {
          peer.reconnect();
          return;
        } catch {
          // Fall through to recreate
        }
      }
      if (!peer || peer.destroyed || forceRecreate) {
        if (peer && !peer.destroyed) {
          try {
            peer.destroy();
          } catch {
            // Ignore
          }
        }
        this.peer = null;
        this.peerJsId = '';
        const nextId = this.useFallbackId
          ? `chuits-p2p-${this.shortCode}-${Math.random().toString(36).slice(2, 6)}`
          : `chuits-p2p-${this.shortCode}`;
        this.initPeer(nextId);
      }
    }, delay);
  }

  private drainQueuedTargets(): void {
    const now = Date.now();
    const targets = Array.from(this.queuedTargets.entries());
    this.queuedTargets.clear();
    for (const [targetId, expiresAt] of targets) {
      if (expiresAt > now) {
        this.connectToPeerId(targetId);
      }
    }
  }

  private initPeer(requestedPeerId: string): void {
    if (this.closed) return;

    try {
      const peer = new Peer(requestedPeerId, {
        config: { iceServers: this.iceServers.length > 0 ? this.iceServers : undefined },
        debug: 0,
      });
      this.peer = peer;

      peer.on('open', (assignedId) => {
        if (this.closed || this.peer !== peer) {
          try {
            peer.destroy();
          } catch {
            // Ignore
          }
          return;
        }
        if (this.reconnectTimer !== null) {
          window.clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        if (this.everOpened) {
          this.totalReconnects += 1;
        }
        this.everOpened = true;
        this.backoffStep = 0;
        this.reconnectAttempts = 0;
        this.peerJsId = assignedId;
        this.onStatusChange(true);
        this.onReady(this.shortCode, assignedId);
        this.drainQueuedTargets();
      });

      peer.on('connection', (conn) => {
        if (this.closed || this.peer !== peer) {
          try {
            conn.close();
          } catch {
            // Ignore
          }
          return;
        }
        this.attachConnection(conn);
      });

      peer.on('disconnected', () => {
        if (this.closed || this.peer !== peer) return;
        this.onStatusChange(false);
        this.scheduleReconnect(false);
      });

      peer.on('close', () => {
        if (this.closed || this.peer !== peer) return;
        this.peer = null;
        this.peerJsId = '';
        this.onStatusChange(false);
        this.scheduleReconnect(true);
      });

      peer.on('error', (err) => {
        if (this.closed || this.peer !== peer) return;

        if (err.type === 'unavailable-id') {
          // Keep the user-visible 4-digit code unchanged and register an auxiliary PeerJS ID
          this.useFallbackId = true;
          this.peer = null;
          this.peerJsId = '';
          try {
            peer.destroy();
          } catch {
            // Ignore
          }
          const auxId = `chuits-p2p-${this.shortCode}-${Math.random().toString(36).slice(2, 6)}`;
          this.initPeer(auxId);
          return;
        }

        if (err.type === 'peer-unavailable') {
          const match = typeof err.message === 'string'
            ? err.message.match(/peer\s+([a-zA-Z0-9_-]+)/)
            : null;
          if (match?.[1]) {
            this.clearTargetPending(match[1]);
          }
          this.onConnectIssue('unavailable');
          return;
        }

        if (
          err.type === 'network' ||
          err.type === 'server-error' ||
          err.type === 'socket-closed' ||
          err.type === 'socket-error' ||
          err.type === 'disconnected'
        ) {
          this.onStatusChange(false);
          this.scheduleReconnect(err.type === 'socket-closed' || err.type === 'server-error');
        }
        this.onConnectIssue('other');
      });
    } catch {
      this.onStatusChange(false);
      this.scheduleReconnect(true);
    }
  }

  public getPeerJsId(): string {
    return this.peerJsId;
  }

  private attachConnection(conn: DataConnection): void {
    const sendHello = () => {
      if (conn.peer) this.clearTargetPending(conn.peer);
      if (!this.isConnUsable(conn)) return;
      try {
        conn.send(
          JSON.stringify({
            kind: 'direct-hello',
            deviceId: this.deviceId,
            name: this.deviceName,
            platform: this.platform,
            shortCode: this.shortCode,
            peerJsId: this.peerJsId || undefined,
          } satisfies DirectChannelMessage)
        );
      } catch {
        // Ignore
      }
    };

    const handleData = (payload: unknown) => {
      const fromId = this.deviceIdByConn.get(conn);

      if (typeof payload === 'string') {
        try {
          const parsed = JSON.parse(payload) as DirectChannelMessage;
          if (parsed.kind === 'direct-hello') {
            if (conn.peer) this.clearTargetPending(conn.peer);
            this.deviceIdByConn.set(conn, parsed.deviceId);
            this.connsByDeviceId.set(parsed.deviceId, conn);
            this.onPeerConnected({
              id: parsed.deviceId,
              name: parsed.name,
              platform: parsed.platform,
              shortCode: parsed.shortCode,
              peerJsId: parsed.peerJsId || conn.peer,
            });
            return;
          }
          if (fromId) {
            this.onMessage(fromId, parsed);
          }
        } catch {
          // Ignore malformed JSON
        }
        return;
      }

      if (!fromId) return;

      if (payload instanceof ArrayBuffer) {
        this.onRawBinary?.(fromId, payload);
        return;
      }

      if (payload instanceof Uint8Array) {
        const copy = new Uint8Array(new ArrayBuffer(payload.byteLength));
        copy.set(payload);
        this.onRawBinary?.(fromId, copy.buffer);
        return;
      }

      if (payload && typeof payload === 'object') {
        const maybePacket = payload as { transferId?: string; chunk?: unknown };
        if (
          typeof maybePacket.transferId === 'string' &&
          maybePacket.chunk instanceof ArrayBuffer
        ) {
          this.onBinary(fromId, maybePacket.transferId, maybePacket.chunk);
        } else if (
          typeof maybePacket.transferId === 'string' &&
          maybePacket.chunk instanceof Uint8Array
        ) {
          const copy = new Uint8Array(new ArrayBuffer(maybePacket.chunk.byteLength));
          copy.set(maybePacket.chunk);
          this.onBinary(fromId, maybePacket.transferId, copy.buffer);
        }
      }
    };

    const handleClose = () => {
      const cleanup = this.connCleanup.get(conn);
      if (cleanup) {
        this.connCleanup.delete(conn);
        cleanup();
      }
      if (conn.peer) this.clearTargetPending(conn.peer);
      const remoteId = this.deviceIdByConn.get(conn);
      this.deviceIdByConn.delete(conn);
      if (remoteId && this.connsByDeviceId.get(remoteId) === conn) {
        this.connsByDeviceId.delete(remoteId);
        this.onPeerDisconnected(remoteId);
      }
    };

    const cleanupListeners = () => {
      conn.off('open', sendHello);
      conn.off('data', handleData);
      conn.off('close', handleClose);
      conn.off('error', handleClose);
    };
    this.connCleanup.set(conn, cleanupListeners);

    if (conn.open) {
      sendHello();
    } else {
      conn.on('open', sendHello);
    }
    conn.on('data', handleData);
    conn.on('close', handleClose);
    conn.on('error', handleClose);
  }

  public connectToCode(targetCode: string): void {
    const clean = targetCode.replace(/\D/g, '');
    if (clean.length < 4 || clean === this.shortCode) return;
    this.connectToPeerId(`chuits-p2p-${clean}`);
  }

  public connectToPeerId(targetPeerJsId: string): void {
    if (this.closed || !targetPeerJsId || targetPeerJsId === this.peerJsId) return;

    // Skip if already connected to this exact PeerJS ID
    for (const existing of this.connsByDeviceId.values()) {
      if (existing.peer === targetPeerJsId && this.isConnUsable(existing)) {
        return;
      }
    }

    // Dedup in-flight outgoing connection attempts (prevents WebRTC glare)
    if (this.connectingPeerIds.has(targetPeerJsId)) return;

    // If PeerJS signaling isn't open yet, queue briefly and nudge reconnect
    if (!this.peer || this.peer.destroyed || this.peer.disconnected || !this.peerJsId) {
      this.queuedTargets.set(targetPeerJsId, Date.now() + QUEUE_TTL_MS);
      this.ensureConnected();
      return;
    }

    this.connectingPeerIds.add(targetPeerJsId);
    let conn: DataConnection;
    try {
      conn = this.peer.connect(targetPeerJsId, { reliable: true });
    } catch {
      this.connectingPeerIds.delete(targetPeerJsId);
      return;
    }
    this.attachConnection(conn);

    const timer = window.setTimeout(() => {
      this.pendingTimers.delete(targetPeerJsId);
      this.connectingPeerIds.delete(targetPeerJsId);
      if (this.closed || this.isConnUsable(conn)) return;
      try {
        conn.close();
      } catch {
        // Ignore
      }
      this.onConnectIssue('timeout');
    }, CONNECT_TIMEOUT_MS);
    this.pendingTimers.set(targetPeerJsId, timer);
  }

  public hasDirectConnection(deviceId: string): boolean {
    return this.isConnUsable(this.connsByDeviceId.get(deviceId));
  }

  public isConnectionAlive(deviceId: string): boolean {
    return this.hasDirectConnection(deviceId);
  }

  public sendMessage(deviceId: string, msg: DirectChannelMessage): boolean {
    const conn = this.connsByDeviceId.get(deviceId);
    if (!this.isConnUsable(conn)) return false;
    try {
      conn!.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  public sendBinary(deviceId: string, transferId: string, chunk: ArrayBuffer): boolean {
    const conn = this.connsByDeviceId.get(deviceId);
    if (!this.isConnUsable(conn)) return false;
    try {
      conn!.send({ transferId, chunk });
      return true;
    } catch {
      return false;
    }
  }

  public sendRawBinary(deviceId: string, frame: ArrayBuffer): boolean {
    const conn = this.connsByDeviceId.get(deviceId);
    if (!this.isConnUsable(conn)) return false;
    try {
      conn!.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  public getDataChannel(deviceId: string): RTCDataChannel | null {
    const conn = this.connsByDeviceId.get(deviceId) as
      | (DataConnection & { dataChannel?: RTCDataChannel })
      | undefined;
    return conn?.dataChannel ?? null;
  }

  public getBufferedAmount(deviceId: string): number {
    return this.getDataChannel(deviceId)?.bufferedAmount ?? 0;
  }

  public async getConnectionStats(deviceId: string): Promise<WebRtcStatsSnapshot> {
    const conn = this.connsByDeviceId.get(deviceId) as
      | (DataConnection & { peerConnection?: RTCPeerConnection })
      | undefined;
    return extractWebRtcStats(conn?.peerConnection ?? null);
  }

  public getReconnectCount(): number {
    return this.totalReconnects;
  }

  public ensureConnected(): void {
    if (this.closed) return;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.backoffStep = 0;
    this.reconnectAttempts = 0;
    if (!this.peer || this.peer.destroyed) {
      const nextId = this.useFallbackId
        ? `chuits-p2p-${this.shortCode}-${Math.random().toString(36).slice(2, 6)}`
        : `chuits-p2p-${this.shortCode}`;
      this.initPeer(nextId);
      return;
    }
    if (this.peer.disconnected) {
      try {
        this.peer.reconnect();
      } catch {
        this.scheduleReconnect(true);
      }
    }
  }

  public updateName(newName: string): void {
    this.deviceName = newName;
    this.connsByDeviceId.forEach((conn) => {
      if (this.isConnUsable(conn)) {
        try {
          conn.send(
            JSON.stringify({
              kind: 'direct-hello',
              deviceId: this.deviceId,
              name: this.deviceName,
              platform: this.platform,
              shortCode: this.shortCode,
              peerJsId: this.peerJsId || undefined,
            } satisfies DirectChannelMessage)
          );
        } catch {
          // Ignore
        }
      }
    });
  }

  public destroy(): void {
    this.closed = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.pendingTimers.forEach((timer) => window.clearTimeout(timer));
    this.pendingTimers.clear();
    this.connectingPeerIds.clear();
    this.queuedTargets.clear();
    this.connCleanup.forEach((cleanup) => cleanup());
    this.connCleanup.clear();
    this.connsByDeviceId.forEach((c) => {
      try {
        c.close();
      } catch {
        // Ignore
      }
    });
    this.connsByDeviceId.clear();
    this.deviceIdByConn.clear();
    if (this.peer) {
      const p = this.peer;
      this.peer = null;
      try {
        p.destroy();
      } catch {
        // Ignore
      }
    }
  }
}
