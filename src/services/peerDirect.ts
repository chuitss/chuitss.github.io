import Peer, { DataConnection } from 'peerjs';
import { FileDescriptor, generateShortCode } from '../utils/p2pProtocol';

export type DirectChannelMessage =
  | {
      kind: 'direct-hello';
      deviceId: string;
      name: string;
      platform: string;
      shortCode: string;
    }
  | {
      kind: 'direct-transfer-request';
      transferId: string;
      fromId: string;
      fromName: string;
      files: FileDescriptor[];
      totalSize: number;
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
    };

export interface DirectBinaryPacket {
  transferId: string;
  chunk: ArrayBuffer;
}

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export class PeerDirectClient {
  private peer: Peer | null = null;
  private shortCode: string;
  private deviceId: string;
  private deviceName: string;
  private platform: string;
  private closed = false;

  private connsByDeviceId = new Map<string, DataConnection>();
  private deviceIdByConn = new Map<DataConnection, string>();
  private pendingConnectTimer: number | null = null;
  private hasActiveConnectAttempt = false;

  private onReady: (shortCode: string) => void;
  private onStatusChange: (ready: boolean) => void;
  private onPeerConnected: (peer: {
    id: string;
    name: string;
    platform: string;
    shortCode: string;
  }) => void;
  private onPeerDisconnected: (deviceId: string) => void;
  private onMessage: (fromDeviceId: string, msg: DirectChannelMessage) => void;
  private onBinary: (fromDeviceId: string, transferId: string, data: ArrayBuffer) => void;
  private onError: (message: string) => void;

  constructor(opts: {
    initialCode: string;
    deviceId: string;
    deviceName: string;
    platform: string;
    onReady: (shortCode: string) => void;
    onStatusChange: (ready: boolean) => void;
    onPeerConnected: (peer: {
      id: string;
      name: string;
      platform: string;
      shortCode: string;
    }) => void;
    onPeerDisconnected: (deviceId: string) => void;
    onMessage: (fromDeviceId: string, msg: DirectChannelMessage) => void;
    onBinary: (fromDeviceId: string, transferId: string, data: ArrayBuffer) => void;
    onError: (message: string) => void;
  }) {
    this.shortCode = opts.initialCode;
    this.deviceId = opts.deviceId;
    this.deviceName = opts.deviceName;
    this.platform = opts.platform;
    this.onReady = opts.onReady;
    this.onStatusChange = opts.onStatusChange;
    this.onPeerConnected = opts.onPeerConnected;
    this.onPeerDisconnected = opts.onPeerDisconnected;
    this.onMessage = opts.onMessage;
    this.onBinary = opts.onBinary;
    this.onError = opts.onError;

    this.initPeer(this.shortCode);
  }

  private initPeer(code: string) {
    if (this.closed) return;
    this.shortCode = code;
    const peerId = `chuits-p2p-${code}`;

    try {
      const peer = new Peer(peerId, {
        config: { iceServers: ICE_SERVERS },
        debug: 0,
      });
      this.peer = peer;

      peer.on('open', () => {
        if (this.closed) {
          peer.destroy();
          return;
        }
        this.onStatusChange(true);
        this.onReady(this.shortCode);
      });

      peer.on('connection', (conn) => {
        this.attachConnection(conn);
      });

      peer.on('disconnected', () => {
        this.onStatusChange(false);
        if (!this.closed && !peer.destroyed) {
          window.setTimeout(() => {
            if (!this.closed && !peer.destroyed) {
              try {
                peer.reconnect();
              } catch {
                // Ignore
              }
            }
          }, 1500);
        }
      });

      peer.on('error', (err) => {
        if (this.closed) return;
        if (err.type === 'unavailable-id') {
          peer.destroy();
          this.initPeer(generateShortCode());
          return;
        }
        if (this.pendingConnectTimer) {
          window.clearTimeout(this.pendingConnectTimer);
          this.pendingConnectTimer = null;
        }
        if (err.type === 'peer-unavailable') {
          this.hasActiveConnectAttempt = false;
          this.onError('Устройство с таким кодом не найдено в сети');
          return;
        }
        if (this.hasActiveConnectAttempt) {
          this.hasActiveConnectAttempt = false;
          this.onError('Не удалось подключиться к устройству');
        }
      });
    } catch {
      this.onStatusChange(false);
    }
  }

  private attachConnection(conn: DataConnection) {
    const sendHello = () => {
      try {
        conn.send(
          JSON.stringify({
            kind: 'direct-hello',
            deviceId: this.deviceId,
            name: this.deviceName,
            platform: this.platform,
            shortCode: this.shortCode,
          } satisfies DirectChannelMessage)
        );
      } catch {
        // Ignore
      }
    };

    if (conn.open) {
      sendHello();
    } else {
      conn.on('open', sendHello);
    }

    conn.on('data', (payload) => {
      const fromId = this.deviceIdByConn.get(conn);

      if (typeof payload === 'string') {
        try {
          const parsed = JSON.parse(payload) as DirectChannelMessage;
          if (parsed.kind === 'direct-hello') {
            if (this.pendingConnectTimer) {
              window.clearTimeout(this.pendingConnectTimer);
              this.pendingConnectTimer = null;
            }
            this.hasActiveConnectAttempt = false;
            this.deviceIdByConn.set(conn, parsed.deviceId);
            this.connsByDeviceId.set(parsed.deviceId, conn);
            this.onPeerConnected({
              id: parsed.deviceId,
              name: parsed.name,
              platform: parsed.platform,
              shortCode: parsed.shortCode,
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

      if (payload && typeof payload === 'object' && fromId) {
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
          const copy = new Uint8Array(maybePacket.chunk).buffer;
          this.onBinary(fromId, maybePacket.transferId, copy);
        }
      }
    });

    const handleClose = () => {
      const remoteId = this.deviceIdByConn.get(conn);
      this.deviceIdByConn.delete(conn);
      if (remoteId && this.connsByDeviceId.get(remoteId) === conn) {
        this.connsByDeviceId.delete(remoteId);
        this.onPeerDisconnected(remoteId);
      }
    };

    conn.on('close', handleClose);
    conn.on('error', handleClose);
  }

  public connectToCode(targetCode: string) {
    if (!this.peer || this.peer.destroyed) {
      this.onError('Подключение ещё инициализируется, повторите через секунду');
      return;
    }
    const clean = targetCode.replace(/\D/g, '');
    if (clean.length < 4) {
      this.onError('Введите 4-значный код устройства');
      return;
    }
    if (clean === this.shortCode) {
      this.onError('Нельзя подключиться к этому же устройству');
      return;
    }

    if (this.pendingConnectTimer) {
      window.clearTimeout(this.pendingConnectTimer);
    }
    this.hasActiveConnectAttempt = true;

    const conn = this.peer.connect(`chuits-p2p-${clean}`, { reliable: true });
    this.attachConnection(conn);

    this.pendingConnectTimer = window.setTimeout(() => {
      this.pendingConnectTimer = null;
      if (this.closed || conn.open) return;
      this.hasActiveConnectAttempt = false;
      try {
        conn.close();
      } catch {
        // Ignore
      }
      this.onError(
        'Прямое подключение по коду не ответило. Выберите устройство в списке слева, если вы в одной комнате.'
      );
    }, 8000);
  }

  public hasDirectConnection(deviceId: string): boolean {
    const conn = this.connsByDeviceId.get(deviceId);
    return Boolean(conn && conn.open);
  }

  public sendMessage(deviceId: string, msg: DirectChannelMessage): boolean {
    const conn = this.connsByDeviceId.get(deviceId);
    if (!conn || !conn.open) return false;
    try {
      conn.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  public sendBinary(deviceId: string, transferId: string, chunk: ArrayBuffer): boolean {
    const conn = this.connsByDeviceId.get(deviceId);
    if (!conn || !conn.open) return false;
    try {
      conn.send({ transferId, chunk });
      return true;
    } catch {
      return false;
    }
  }

  public getBufferedAmount(deviceId: string): number {
    const conn = this.connsByDeviceId.get(deviceId) as
      | (DataConnection & { dataChannel?: RTCDataChannel })
      | undefined;
    return conn?.dataChannel?.bufferedAmount ?? 0;
  }

  public ensureConnected() {
    if (this.peer && this.peer.disconnected && !this.peer.destroyed) {
      try {
        this.peer.reconnect();
      } catch {
        // Ignore
      }
    }
  }

  public updateName(newName: string) {
    this.deviceName = newName;
    this.connsByDeviceId.forEach((conn) => {
      if (conn.open) {
        try {
          conn.send(
            JSON.stringify({
              kind: 'direct-hello',
              deviceId: this.deviceId,
              name: this.deviceName,
              platform: this.platform,
              shortCode: this.shortCode,
            } satisfies DirectChannelMessage)
          );
        } catch {
          // Ignore
        }
      }
    });
  }

  public destroy() {
    this.closed = true;
    if (this.pendingConnectTimer) {
      window.clearTimeout(this.pendingConnectTimer);
      this.pendingConnectTimer = null;
    }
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
      try {
        this.peer.destroy();
      } catch {
        // Ignore
      }
    }
  }
}
