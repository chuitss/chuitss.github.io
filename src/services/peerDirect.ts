import Peer, { DataConnection } from 'peerjs';
import { FileDescriptor } from '../utils/p2pProtocol';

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

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

export class PeerDirectClient {
  private peer: Peer | null = null;
  private peerJsId = '';
  private shortCode: string;
  private deviceId: string;
  private deviceName: string;
  private platform: string;
  private closed = false;

  private connsByDeviceId = new Map<string, DataConnection>();
  private deviceIdByConn = new Map<DataConnection, string>();
  private pendingConnectTimer: number | null = null;

  private onReady: (shortCode: string, peerJsId: string) => void;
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
    }) => void;
    onPeerDisconnected: (deviceId: string) => void;
    onMessage: (fromDeviceId: string, msg: DirectChannelMessage) => void;
    onBinary: (fromDeviceId: string, transferId: string, data: ArrayBuffer) => void;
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
    this.onConnectIssue = opts.onConnectIssue;

    this.initPeer(`chuits-p2p-${this.shortCode}`, false);
  }

  private initPeer(requestedPeerId: string, isFallbackId: boolean) {
    if (this.closed) return;

    try {
      const peer = new Peer(requestedPeerId, {
        config: { iceServers: ICE_SERVERS },
        debug: 0,
      });
      this.peer = peer;

      peer.on('open', (assignedId) => {
        if (this.closed) {
          peer.destroy();
          return;
        }
        this.peerJsId = assignedId;
        this.onStatusChange(true);
        this.onReady(this.shortCode, assignedId);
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
        if (err.type === 'unavailable-id' && !isFallbackId) {
          // Keep the user-visible 4-digit code unchanged and register an auxiliary PeerJS ID
          peer.destroy();
          const auxId = `chuits-p2p-${this.shortCode}-${Math.random().toString(36).slice(2, 6)}`;
          this.initPeer(auxId, true);
          return;
        }
        if (this.pendingConnectTimer) {
          window.clearTimeout(this.pendingConnectTimer);
          this.pendingConnectTimer = null;
        }
        if (err.type === 'peer-unavailable') {
          this.onConnectIssue('unavailable');
        } else {
          this.onConnectIssue('other');
        }
      });
    } catch {
      this.onStatusChange(false);
    }
  }

  public getPeerJsId(): string {
    return this.peerJsId;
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
    const clean = targetCode.replace(/\D/g, '');
    if (clean.length < 4 || clean === this.shortCode) return;
    this.connectToPeerId(`chuits-p2p-${clean}`);
  }

  public connectToPeerId(targetPeerJsId: string) {
    if (!this.peer || this.peer.destroyed || !targetPeerJsId) return;
    if (targetPeerJsId === this.peerJsId) return;

    if (this.pendingConnectTimer) {
      window.clearTimeout(this.pendingConnectTimer);
    }

    const conn = this.peer.connect(targetPeerJsId, { reliable: true });
    this.attachConnection(conn);

    this.pendingConnectTimer = window.setTimeout(() => {
      this.pendingConnectTimer = null;
      if (this.closed || conn.open) return;
      try {
        conn.close();
      } catch {
        // Ignore
      }
      this.onConnectIssue('timeout');
    }, 6500);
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
