import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  Check,
  Copy,
  Download,
  File as FileIcon,
  Laptop,
  Link2,
  QrCode,
  RefreshCw,
  Send,
  Smartphone,
  Trash2,
  UploadCloud,
  Wifi,
  X,
} from 'lucide-react';
import {
  BrokerStatus,
  mergePeerList,
  P2PSignalingClient,
} from '../services/p2pSignaling';
import { DirectChannelMessage, PeerDirectClient } from '../services/peerDirect';
import {
  buildConnectUrl,
  CHUNK_SIZE_BYTES,
  ControlFrame,
  detectDevicePlatform,
  FileDescriptor,
  formatBytes,
  formatSpeed,
  generateShortCode,
  IncomingFileAssembler,
  PeerDevice,
  ReceivedFileResult,
  sanitizeRoomCode,
  sanitizeShortCode,
  sliceBufferIntoChunks,
  TransferStatus,
} from '../utils/p2pProtocol';

interface PendingIncomingRequest {
  transferId: string;
  fromId: string;
  fromName: string;
  files: FileDescriptor[];
  totalSize: number;
  transport: 'room' | 'direct';
}

interface TransferRecord {
  id: string;
  direction: 'send' | 'receive';
  peerName: string;
  files: FileDescriptor[];
  totalSize: number;
  bytesTransferred: number;
  speedBps: number;
  status: TransferStatus;
  routeLabel?: string;
  errorMessage?: string;
  receivedFiles?: ReceivedFileResult[];
}

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
  ],
};

function getInitialDeviceId(): string {
  const key = 'chuits_p2p_tab_id';
  const existing = sessionStorage.getItem(key);
  if (existing) return existing;
  const created = `dev-${Math.random().toString(36).slice(2, 8)}-${Date.now().toString(36).slice(-4)}`;
  sessionStorage.setItem(key, created);
  return created;
}

function getInitialShortCode(): string {
  const key = 'chuits_p2p_short_code';
  const existing = sessionStorage.getItem(key);
  if (existing && /^\d{4}$/.test(existing)) return existing;
  const created = generateShortCode();
  sessionStorage.setItem(key, created);
  return created;
}

function getInitialDeviceName(platform: string): string {
  const saved = localStorage.getItem('nexus_p2p_device_name');
  if (saved && saved.trim()) return saved;
  const suffix = Math.random().toString(36).slice(2, 6).toUpperCase();
  return `${platform} · ${suffix}`;
}

function getInitialRoomCode(): string {
  const params = new URLSearchParams(window.location.search);
  const fromQuery = params.get('room');
  if (fromQuery) return sanitizeRoomCode(fromQuery);
  return sanitizeRoomCode(localStorage.getItem('nexus_p2p_room') || 'home-lan');
}

function getInitialConnectTarget(): string {
  const params = new URLSearchParams(window.location.search);
  return sanitizeShortCode(params.get('connect') || '');
}

export const P2PTransferSection: React.FC = () => {
  const platform = useMemo(() => detectDevicePlatform(), []);
  const deviceId = useMemo(() => getInitialDeviceId(), []);
  const initialConnectTarget = useMemo(() => getInitialConnectTarget(), []);

  const [shortCode, setShortCode] = useState<string>(() => getInitialShortCode());
  const [peerDirectReady, setPeerDirectReady] = useState(false);
  const [connectCodeInput, setConnectCodeInput] = useState(initialConnectTarget);
  const [connectFeedback, setConnectFeedback] = useState<{
    type: 'info' | 'error' | 'success';
    text: string;
  } | null>(null);
  const [showQrBox, setShowQrBox] = useState(false);
  const [connectQrSvg, setConnectQrSvg] = useState('');

  const [deviceName, setDeviceName] = useState<string>(() =>
    getInitialDeviceName(platform)
  );
  const [roomInput, setRoomInput] = useState<string>(() => getInitialRoomCode());
  const [activeRoom, setActiveRoom] = useState<string>(() => getInitialRoomCode());
  const [brokerStatus, setBrokerStatus] = useState<BrokerStatus>('connecting');
  const [roomPeers, setRoomPeers] = useState<PeerDevice[]>([]);
  const [directPeers, setDirectPeers] = useState<PeerDevice[]>([]);
  const [selectedPeerId, setSelectedPeerId] = useState<string | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  const [incomingRequest, setIncomingRequest] =
    useState<PendingIncomingRequest | null>(null);
  const [transfers, setTransfers] = useState<TransferRecord[]>([]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const signalingRef = useRef<P2PSignalingClient | null>(null);
  const directClientRef = useRef<PeerDirectClient | null>(null);
  const autoConnectDoneRef = useRef(false);

  const shortCodeRef = useRef(shortCode);
  shortCodeRef.current = shortCode;

  const peers = useMemo(() => {
    const map = new Map<string, PeerDevice>();
    for (const p of roomPeers) {
      if (p.id !== deviceId) map.set(p.id, p);
    }
    for (const dp of directPeers) {
      if (dp.id !== deviceId) map.set(dp.id, dp);
    }
    return Array.from(map.values());
  }, [roomPeers, directPeers, deviceId]);

  const peersRef = useRef<PeerDevice[]>([]);
  peersRef.current = peers;

  // Refs for active transfers
  const pcMapRef = useRef<Map<string, RTCPeerConnection>>(new Map());
  const dcMapRef = useRef<Map<string, RTCDataChannel>>(new Map());
  const pendingSendFilesRef = useRef<Map<string, File[]>>(new Map());
  const transferPeerSourceRef = useRef<Map<string, 'local-tab' | 'network'>>(new Map());
  const assemblersRef = useRef<Map<string, IncomingFileAssembler>>(new Map());
  const iceBufferRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  const transferSpeedRef = useRef<Map<string, { lastTs: number; lastBytes: number }>>(
    new Map()
  );

  const updateTransfer = useCallback(
    (id: string, updater: (prev: TransferRecord) => TransferRecord) => {
      setTransfers((prev) => prev.map((t) => (t.id === id ? updater(t) : t)));
    },
    []
  );

  const cleanupPeerConnection = useCallback((transferId: string) => {
    const dc = dcMapRef.current.get(transferId);
    if (dc) {
      try {
        dc.close();
      } catch {
        // Ignore
      }
      dcMapRef.current.delete(transferId);
    }
    const pc = pcMapRef.current.get(transferId);
    if (pc) {
      try {
        pc.close();
      } catch {
        // Ignore
      }
      pcMapRef.current.delete(transferId);
    }
    iceBufferRef.current.delete(transferId);
    assemblersRef.current.delete(transferId);
  }, []);

  const detectRouteLabel = useCallback(async (pc: RTCPeerConnection): Promise<string> => {
    try {
      const stats = await pc.getStats();
      let selectedPairId: string | null = null;
      stats.forEach((report) => {
        if (report.type === 'transport' && report.selectedCandidatePairId) {
          selectedPairId = report.selectedCandidatePairId;
        }
      });
      let localCandidateId: string | undefined;
      stats.forEach((report) => {
        if (
          report.type === 'candidate-pair' &&
          (report.id === selectedPairId || report.nominated || report.state === 'succeeded')
        ) {
          const candPair = report as RTCStats & { localCandidateId?: string };
          if (candPair.localCandidateId) {
            localCandidateId = candPair.localCandidateId;
          }
        }
      });
      if (localCandidateId) {
        const localCand = stats.get(localCandidateId) as
          | { candidateType?: string }
          | undefined;
        if (localCand?.candidateType === 'host') {
          return 'Локальная сеть (LAN P2P)';
        }
        if (localCand?.candidateType === 'relay') {
          return 'Релейный канал';
        }
      }
    } catch {
      // Ignore stats failure
    }
    return 'Прямой P2P-канал';
  }, []);

  const streamFilesViaDirectClient = useCallback(
    async (transferId: string, toDeviceId: string, files: File[]) => {
      const client = directClientRef.current;
      if (!client || !client.hasDirectConnection(toDeviceId)) {
        updateTransfer(transferId, (t) => ({
          ...t,
          status: 'error',
          errorMessage: 'Прямое подключение потеряно',
        }));
        return;
      }

      updateTransfer(transferId, (t) => ({
        ...t,
        status: 'transferring',
        routeLabel: 'Прямой канал (1-шаговое подключение)',
      }));

      let totalSent = 0;
      const startTs = Date.now();
      try {
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const startFrame: ControlFrame = {
            kind: 'file-start',
            fileIndex: i,
            name: file.name,
            size: file.size,
            mime: file.type || 'application/octet-stream',
          };
          client.sendMessage(toDeviceId, {
            kind: 'direct-control-frame',
            transferId,
            frame: JSON.stringify(startFrame),
          });

          const buffer = await file.arrayBuffer();
          const chunks = sliceBufferIntoChunks(buffer, CHUNK_SIZE_BYTES);
          for (const chunk of chunks) {
            let guard = 0;
            while (client.getBufferedAmount(toDeviceId) > 512 * 1024 && guard < 120) {
              await new Promise((r) => window.setTimeout(r, 25));
              guard++;
            }
            const ok = client.sendBinary(toDeviceId, transferId, chunk);
            if (!ok) {
              throw new Error('Соединение закрыто во время передачи');
            }
            totalSent += chunk.byteLength;
            const dt = Math.max(0.05, (Date.now() - startTs) / 1000);
            updateTransfer(transferId, (t) => ({
              ...t,
              bytesTransferred: totalSent,
              speedBps: totalSent / dt,
            }));
          }

          client.sendMessage(toDeviceId, {
            kind: 'direct-control-frame',
            transferId,
            frame: JSON.stringify({ kind: 'file-end', fileIndex: i } satisfies ControlFrame),
          });
        }

        client.sendMessage(toDeviceId, {
          kind: 'direct-control-frame',
          transferId,
          frame: JSON.stringify({ kind: 'transfer-complete' } satisfies ControlFrame),
        });

        updateTransfer(transferId, (t) => ({
          ...t,
          status: 'completed',
          bytesTransferred: t.totalSize,
        }));
        pendingSendFilesRef.current.delete(transferId);
      } catch (err) {
        updateTransfer(transferId, (t) => ({
          ...t,
          status: 'error',
          errorMessage: err instanceof Error ? err.message : 'Ошибка передачи',
        }));
      }
    },
    [updateTransfer]
  );

  const streamFilesOverChannel = useCallback(
    async (transferId: string, dc: RTCDataChannel, files: File[], pc: RTCPeerConnection) => {
      const route = await detectRouteLabel(pc);
      updateTransfer(transferId, (t) => ({
        ...t,
        status: 'transferring',
        routeLabel: route,
      }));

      let totalSent = 0;
      const startTs = Date.now();
      transferSpeedRef.current.set(transferId, { lastTs: startTs, lastBytes: 0 });
      dc.bufferedAmountLowThreshold = 256 * 1024;

      const waitBufferDrain = () =>
        new Promise<void>((resolve) => {
          if (dc.bufferedAmount <= 512 * 1024 || dc.readyState !== 'open') {
            resolve();
            return;
          }
          const onLow = () => {
            dc.removeEventListener('bufferedamountlow', onLow);
            resolve();
          };
          dc.addEventListener('bufferedamountlow', onLow);
        });

      try {
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const startFrame: ControlFrame = {
            kind: 'file-start',
            fileIndex: i,
            name: file.name,
            size: file.size,
            mime: file.type || 'application/octet-stream',
          };
          dc.send(JSON.stringify(startFrame));

          const buffer = await file.arrayBuffer();
          const chunks = sliceBufferIntoChunks(buffer, CHUNK_SIZE_BYTES);
          for (const chunk of chunks) {
            if (dc.readyState !== 'open') {
              throw new Error('Канал передачи закрыт');
            }
            if (dc.bufferedAmount > 512 * 1024) {
              await waitBufferDrain();
            }
            dc.send(chunk);
            totalSent += chunk.byteLength;

            const dt = Math.max(0.05, (Date.now() - startTs) / 1000);
            updateTransfer(transferId, (t) => ({
              ...t,
              bytesTransferred: totalSent,
              speedBps: totalSent / dt,
            }));
          }

          dc.send(JSON.stringify({ kind: 'file-end', fileIndex: i } satisfies ControlFrame));
        }

        dc.send(JSON.stringify({ kind: 'transfer-complete' } satisfies ControlFrame));
        updateTransfer(transferId, (t) => ({
          ...t,
          status: 'completed',
          bytesTransferred: t.totalSize,
        }));
        pendingSendFilesRef.current.delete(transferId);
      } catch (err) {
        updateTransfer(transferId, (t) => ({
          ...t,
          status: 'error',
          errorMessage: err instanceof Error ? err.message : 'Ошибка передачи',
        }));
      }
    },
    [detectRouteLabel, updateTransfer]
  );

  const setupReceiverDataChannel = useCallback(
    (transferId: string, dc: RTCDataChannel, pc: RTCPeerConnection, totalSize: number) => {
      dc.binaryType = 'arraybuffer';
      const assembler = new IncomingFileAssembler(totalSize);
      assemblersRef.current.set(transferId, assembler);
      const startTs = Date.now();

      dc.onopen = async () => {
        const route = await detectRouteLabel(pc);
        updateTransfer(transferId, (t) => ({
          ...t,
          status: 'transferring',
          routeLabel: route,
        }));
      };

      dc.onmessage = (ev) => {
        if (typeof ev.data === 'string') {
          try {
            const frame = JSON.parse(ev.data) as ControlFrame;
            const allDone = assembler.handleControlFrame(frame);
            if (allDone) {
              const results: ReceivedFileResult[] = assembler.completedFiles.map((f) => ({
                name: f.name,
                size: f.size,
                type: f.type,
                url: URL.createObjectURL(new Blob(f.parts as BlobPart[], { type: f.type })),
              }));
              updateTransfer(transferId, (t) => ({
                ...t,
                status: 'completed',
                bytesTransferred: t.totalSize,
                receivedFiles: results,
              }));
              window.setTimeout(() => cleanupPeerConnection(transferId), 1000);
            }
          } catch {
            // Ignore
          }
          return;
        }

        if (ev.data instanceof ArrayBuffer) {
          const received = assembler.pushBinaryChunk(ev.data);
          const dt = Math.max(0.05, (Date.now() - startTs) / 1000);
          updateTransfer(transferId, (t) => ({
            ...t,
            bytesTransferred: received,
            speedBps: received / dt,
          }));
        }
      };

      dc.onerror = () => {
        updateTransfer(transferId, (t) => ({
          ...t,
          status: 'error',
          errorMessage: 'Соединение прервано',
        }));
      };
    },
    [cleanupPeerConnection, detectRouteLabel, updateTransfer]
  );

  const streamFilesViaBroadcast = useCallback(
    async (transferId: string, toId: string, files: File[]) => {
      updateTransfer(transferId, (t) => ({
        ...t,
        status: 'transferring',
        routeLabel: 'Локальный канал (браузер)',
      }));

      let totalSent = 0;
      const startTs = Date.now();
      try {
        for (let i = 0; i < files.length; i++) {
          const file = files[i];
          const startFrame: ControlFrame = {
            kind: 'file-start',
            fileIndex: i,
            name: file.name,
            size: file.size,
            mime: file.type || 'application/octet-stream',
          };
          signalingRef.current?.sendLocalOnly({
            type: 'bc-frame',
            transferId,
            fromId: deviceId,
            toId,
            frame: JSON.stringify(startFrame),
          });

          const buffer = await file.arrayBuffer();
          const chunks = sliceBufferIntoChunks(buffer, CHUNK_SIZE_BYTES);
          for (const chunk of chunks) {
            signalingRef.current?.sendLocalOnly({
              type: 'bc-chunk',
              transferId,
              fromId: deviceId,
              toId,
              data: chunk,
            });
            totalSent += chunk.byteLength;
            const dt = Math.max(0.05, (Date.now() - startTs) / 1000);
            updateTransfer(transferId, (t) => ({
              ...t,
              bytesTransferred: totalSent,
              speedBps: totalSent / dt,
            }));
          }

          signalingRef.current?.sendLocalOnly({
            type: 'bc-frame',
            transferId,
            fromId: deviceId,
            toId,
            frame: JSON.stringify({ kind: 'file-end', fileIndex: i } satisfies ControlFrame),
          });
        }

        signalingRef.current?.sendLocalOnly({
          type: 'bc-frame',
          transferId,
          fromId: deviceId,
          toId,
          frame: JSON.stringify({ kind: 'transfer-complete' } satisfies ControlFrame),
        });

        updateTransfer(transferId, (t) => ({
          ...t,
          status: 'completed',
          bytesTransferred: t.totalSize,
        }));
        pendingSendFilesRef.current.delete(transferId);
      } catch (err) {
        updateTransfer(transferId, (t) => ({
          ...t,
          status: 'error',
          errorMessage: err instanceof Error ? err.message : 'Ошибка локальной передачи',
        }));
      }
    },
    [deviceId, updateTransfer]
  );

  const startSenderWebRTC = useCallback(
    async (transferId: string, toId: string) => {
      if (pcMapRef.current.has(transferId)) return;
      const files = pendingSendFilesRef.current.get(transferId);
      if (!files || files.length === 0) return;

      const pc = new RTCPeerConnection(RTC_CONFIG);
      pcMapRef.current.set(transferId, pc);

      const peerSource = transferPeerSourceRef.current.get(transferId) || 'network';
      let opened = false;

      const fallbackTimer = window.setTimeout(() => {
        if (opened) return;
        if (peerSource === 'local-tab') {
          cleanupPeerConnection(transferId);
          streamFilesViaBroadcast(transferId, toId, files);
        }
      }, 2000);

      const networkTimeout = window.setTimeout(() => {
        if (opened || peerSource === 'local-tab') return;
        cleanupPeerConnection(transferId);
        updateTransfer(transferId, (t) =>
          t.status === 'completed'
            ? t
            : {
                ...t,
                status: 'error',
                errorMessage:
                  'Таймаут P2P-канала. Попробуйте подключиться в 1 шаг по 4-значному коду или QR.',
              }
        );
      }, 14000);

      pc.onicecandidate = (e) => {
        if (e.candidate) {
          signalingRef.current?.send({
            type: 'rtc-ice',
            transferId,
            fromId: deviceId,
            toId,
            candidate: e.candidate.toJSON(),
          });
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'failed' && !opened) {
          window.clearTimeout(fallbackTimer);
          window.clearTimeout(networkTimeout);
          if (peerSource === 'local-tab') {
            cleanupPeerConnection(transferId);
            streamFilesViaBroadcast(transferId, toId, files);
          } else {
            updateTransfer(transferId, (t) =>
              t.status === 'completed'
                ? t
                : { ...t, status: 'error', errorMessage: 'Не удалось установить прямое соединение' }
            );
          }
        }
      };

      const dc = pc.createDataChannel('files', { ordered: true });
      dc.binaryType = 'arraybuffer';
      dcMapRef.current.set(transferId, dc);

      dc.onopen = () => {
        opened = true;
        window.clearTimeout(fallbackTimer);
        window.clearTimeout(networkTimeout);
        streamFilesOverChannel(transferId, dc, files, pc);
      };

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      signalingRef.current?.send({
        type: 'rtc-offer',
        transferId,
        fromId: deviceId,
        toId,
        sdp: offer,
      });
    },
    [
      cleanupPeerConnection,
      deviceId,
      streamFilesOverChannel,
      streamFilesViaBroadcast,
      updateTransfer,
    ]
  );

  // Initialize PeerJS 1-step direct connection client
  useEffect(() => {
    const direct = new PeerDirectClient({
      initialCode: shortCode,
      deviceId,
      deviceName,
      platform,
      onReady: (assignedCode) => {
        sessionStorage.setItem('chuits_p2p_short_code', assignedCode);
        setShortCode(assignedCode);
        signalingRef.current?.updateShortCode(assignedCode);
        if (initialConnectTarget && !autoConnectDoneRef.current) {
          autoConnectDoneRef.current = true;
          if (initialConnectTarget !== assignedCode) {
            setConnectFeedback({
              type: 'info',
              text: `Подключение к устройству ${initialConnectTarget}...`,
            });
            direct.connectToCode(initialConnectTarget);
          }
        }
      },
      onStatusChange: (ready) => setPeerDirectReady(ready),
      onPeerConnected: (peer) => {
        setDirectPeers((prev) =>
          mergePeerList(prev, {
            id: peer.id,
            name: peer.name,
            platform: peer.platform,
            shortCode: peer.shortCode,
            source: 'network',
          })
        );
        setSelectedPeerId((curr) => curr || peer.id);
        setConnectFeedback({
          type: 'success',
          text: `Устройство «${peer.name}» подключено напрямую`,
        });
      },
      onPeerDisconnected: (remoteId) => {
        setDirectPeers((prev) => prev.filter((p) => p.id !== remoteId));
      },
      onError: (message) => {
        setConnectFeedback({ type: 'error', text: message });
      },
      onMessage: (fromDeviceId, msg: DirectChannelMessage) => {
        if (msg.kind === 'direct-transfer-request') {
          setIncomingRequest({
            transferId: msg.transferId,
            fromId: fromDeviceId,
            fromName: msg.fromName,
            files: msg.files,
            totalSize: msg.totalSize,
            transport: 'direct',
          });
          return;
        }

        if (msg.kind === 'direct-transfer-decline') {
          updateTransfer(msg.transferId, (t) => ({ ...t, status: 'declined' }));
          pendingSendFilesRef.current.delete(msg.transferId);
          return;
        }

        if (msg.kind === 'direct-transfer-cancel') {
          setIncomingRequest((curr) =>
            curr?.transferId === msg.transferId ? null : curr
          );
          updateTransfer(msg.transferId, (t) => ({ ...t, status: 'cancelled' }));
          assemblersRef.current.delete(msg.transferId);
          return;
        }

        if (msg.kind === 'direct-transfer-accept') {
          const files = pendingSendFilesRef.current.get(msg.transferId);
          if (files) {
            streamFilesViaDirectClient(msg.transferId, fromDeviceId, files);
          }
          return;
        }

        if (msg.kind === 'direct-control-frame') {
          let assembler = assemblersRef.current.get(msg.transferId);
          if (!assembler) {
            assembler = new IncomingFileAssembler(0);
            assemblersRef.current.set(msg.transferId, assembler);
          }
          try {
            const frame = JSON.parse(msg.frame) as ControlFrame;
            const allDone = assembler.handleControlFrame(frame);
            if (allDone) {
              const results: ReceivedFileResult[] = assembler.completedFiles.map((f) => ({
                name: f.name,
                size: f.size,
                type: f.type,
                url: URL.createObjectURL(new Blob(f.parts as BlobPart[], { type: f.type })),
              }));
              updateTransfer(msg.transferId, (t) => ({
                ...t,
                status: 'completed',
                bytesTransferred: t.totalSize,
                routeLabel: 'Прямой канал (1-шаговое подключение)',
                receivedFiles: results,
              }));
              assemblersRef.current.delete(msg.transferId);
            }
          } catch {
            // Ignore
          }
        }
      },
      onBinary: (_fromDeviceId, transferId, data) => {
        const assembler = assemblersRef.current.get(transferId);
        if (assembler) {
          const bytes = assembler.pushBinaryChunk(data);
          updateTransfer(transferId, (t) => ({
            ...t,
            status: 'transferring',
            routeLabel: 'Прямой канал (1-шаговое подключение)',
            bytesTransferred: bytes,
          }));
        }
      },
    });

    directClientRef.current = direct;

    const handleWake = () => {
      if (document.visibilityState !== 'hidden') {
        direct.ensureConnected();
      }
    };
    document.addEventListener('visibilitychange', handleWake);
    window.addEventListener('online', handleWake);

    return () => {
      document.removeEventListener('visibilitychange', handleWake);
      window.removeEventListener('online', handleWake);
      direct.destroy();
      directClientRef.current = null;
    };
  }, [deviceId, initialConnectTarget, platform, streamFilesViaDirectClient, updateTransfer]);

  // Generate QR SVG for 1-step direct connection
  const connectUrl = useMemo(
    () => buildConnectUrl(window.location.href, shortCode, activeRoom),
    [shortCode, activeRoom]
  );

  useEffect(() => {
    if (!showQrBox) return;
    QRCode.toString(connectUrl, {
      type: 'svg',
      margin: 2,
      color: { dark: '#090A0F', light: '#FFFFFF' },
    })
      .then((svg) => setConnectQrSvg(svg))
      .catch(() => {});
  }, [connectUrl, showQrBox]);

  // Initialize room discovery signaling client
  useEffect(() => {
    setRoomPeers([]);
    setSelectedPeerId(null);

    const client = new P2PSignalingClient({
      roomCode: activeRoom,
      deviceId,
      deviceName,
      platform,
      shortCode: shortCodeRef.current,
      onStatusChange: (status) => setBrokerStatus(status),
      onSignal: async (msg, source) => {
        if (msg.type === 'presence') {
          setRoomPeers((prev) =>
            mergePeerList(prev, {
              id: msg.fromId,
              name: msg.name,
              platform: msg.platform,
              shortCode: msg.shortCode,
              source,
            })
          );
          if (initialConnectTarget && msg.shortCode === initialConnectTarget) {
            setSelectedPeerId((curr) => curr || msg.fromId);
          }
          return;
        }

        if (msg.type === 'leave') {
          setRoomPeers((prev) => prev.filter((p) => p.id !== msg.fromId));
          return;
        }

        if ('toId' in msg && msg.toId !== deviceId) return;

        if (msg.type === 'transfer-request') {
          setIncomingRequest({
            transferId: msg.transferId,
            fromId: msg.fromId,
            fromName: msg.fromName,
            files: msg.files,
            totalSize: msg.totalSize,
            transport: 'room',
          });
          return;
        }

        if (msg.type === 'transfer-decline') {
          updateTransfer(msg.transferId, (t) => ({
            ...t,
            status: 'declined',
          }));
          pendingSendFilesRef.current.delete(msg.transferId);
          return;
        }

        if (msg.type === 'transfer-cancel') {
          setIncomingRequest((curr) =>
            curr?.transferId === msg.transferId ? null : curr
          );
          updateTransfer(msg.transferId, (t) => ({
            ...t,
            status: 'cancelled',
          }));
          cleanupPeerConnection(msg.transferId);
          return;
        }

        if (msg.type === 'transfer-accept') {
          updateTransfer(msg.transferId, (t) => ({
            ...t,
            status: 'connecting',
          }));
          await startSenderWebRTC(msg.transferId, msg.fromId);
          return;
        }

        if (msg.type === 'rtc-offer') {
          const pc = pcMapRef.current.get(msg.transferId);
          if (!pc || pc.signalingState !== 'stable') return;
          await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
          const buffered = iceBufferRef.current.get(msg.transferId) || [];
          for (const cand of buffered) {
            await pc.addIceCandidate(new RTCIceCandidate(cand));
          }
          iceBufferRef.current.delete(msg.transferId);

          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          signalingRef.current?.send({
            type: 'rtc-answer',
            transferId: msg.transferId,
            fromId: deviceId,
            toId: msg.fromId,
            sdp: answer,
          });
          return;
        }

        if (msg.type === 'rtc-answer') {
          const pc = pcMapRef.current.get(msg.transferId);
          if (!pc || pc.signalingState !== 'have-local-offer') return;
          await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
          const buffered = iceBufferRef.current.get(msg.transferId) || [];
          for (const cand of buffered) {
            await pc.addIceCandidate(new RTCIceCandidate(cand));
          }
          iceBufferRef.current.delete(msg.transferId);
          return;
        }

        if (msg.type === 'rtc-ice') {
          const pc = pcMapRef.current.get(msg.transferId);
          if (pc && pc.remoteDescription) {
            await pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
          } else {
            const existing = iceBufferRef.current.get(msg.transferId) || [];
            existing.push(msg.candidate);
            iceBufferRef.current.set(msg.transferId, existing);
          }
          return;
        }

        if (msg.type === 'bc-frame') {
          let assembler = assemblersRef.current.get(msg.transferId);
          if (!assembler) {
            assembler = new IncomingFileAssembler(0);
            assemblersRef.current.set(msg.transferId, assembler);
          }
          updateTransfer(msg.transferId, (t) =>
            t.status === 'connecting'
              ? { ...t, status: 'transferring', routeLabel: 'Локальный канал (браузер)' }
              : t
          );
          try {
            const frame = JSON.parse(msg.frame) as ControlFrame;
            const allDone = assembler.handleControlFrame(frame);
            if (allDone) {
              const results: ReceivedFileResult[] = assembler.completedFiles.map((f) => ({
                name: f.name,
                size: f.size,
                type: f.type,
                url: URL.createObjectURL(new Blob(f.parts as BlobPart[], { type: f.type })),
              }));
              updateTransfer(msg.transferId, (t) => ({
                ...t,
                status: 'completed',
                bytesTransferred: t.totalSize,
                routeLabel: 'Локальный канал (браузер)',
                receivedFiles: results,
              }));
              cleanupPeerConnection(msg.transferId);
            }
          } catch {
            // Ignore
          }
          return;
        }

        if (msg.type === 'bc-chunk') {
          const assembler = assemblersRef.current.get(msg.transferId);
          if (assembler) {
            const bytes = assembler.pushBinaryChunk(msg.data);
            updateTransfer(msg.transferId, (t) => ({
              ...t,
              status: 'transferring',
              bytesTransferred: bytes,
            }));
          }
        }
      },
    });

    signalingRef.current = client;

    const pruneTimer = window.setInterval(() => {
      const cutoff = Date.now() - 9000;
      setRoomPeers((prev) => prev.filter((p) => p.lastSeen >= cutoff));
    }, 3000);

    const handleUnload = () => client.destroy();
    window.addEventListener('beforeunload', handleUnload);
    window.addEventListener('pagehide', handleUnload);

    return () => {
      window.removeEventListener('beforeunload', handleUnload);
      window.removeEventListener('pagehide', handleUnload);
      window.clearInterval(pruneTimer);
      client.destroy();
      signalingRef.current = null;
    };
  }, [
    activeRoom,
    cleanupPeerConnection,
    deviceId,
    initialConnectTarget,
    platform,
    startSenderWebRTC,
    updateTransfer,
  ]);

  // Keep device name synced
  useEffect(() => {
    const cleanName = deviceName.trim() || `${platform} · Устройство`;
    localStorage.setItem('nexus_p2p_device_name', deviceName);
    signalingRef.current?.updateDeviceName(cleanName);
    directClientRef.current?.updateName(cleanName);
  }, [deviceName, platform]);

  const handleApplyRoom = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = sanitizeRoomCode(roomInput);
    setRoomInput(cleaned);
    localStorage.setItem('nexus_p2p_room', cleaned);
    setActiveRoom(cleaned);
  };

  const handleConnectByCode = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = sanitizeShortCode(connectCodeInput);
    if (clean.length < 4) {
      setConnectFeedback({
        type: 'error',
        text: 'Введите 4-значный код второго устройства',
      });
      return;
    }
    const matchingRoomPeer = peers.find((p) => p.shortCode === clean);
    if (matchingRoomPeer) {
      setSelectedPeerId(matchingRoomPeer.id);
    }
    setConnectFeedback({
      type: 'info',
      text: `Подключение к устройству ${clean}...`,
    });
    directClientRef.current?.connectToCode(clean);
  };

  const handleCopyConnectLink = async () => {
    try {
      await navigator.clipboard.writeText(connectUrl);
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 2000);
    } catch {
      // Ignore
    }
  };

  const handleFilesAdded = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const added = Array.from(fileList);
    setSelectedFiles((prev) => [...prev, ...added]);
  };

  const handleSendTransferRequest = () => {
    if (!selectedPeerId || selectedFiles.length === 0) return;
    const targetPeer = peers.find((p) => p.id === selectedPeerId);
    if (!targetPeer) return;

    const transferId = `tr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const descriptors: FileDescriptor[] = selectedFiles.map((f) => ({
      name: f.name,
      size: f.size,
      type: f.type || 'application/octet-stream',
    }));
    const totalSize = descriptors.reduce((sum, f) => sum + f.size, 0);

    pendingSendFilesRef.current.set(transferId, selectedFiles);
    transferPeerSourceRef.current.set(transferId, targetPeer.source);

    setTransfers((prev) => [
      {
        id: transferId,
        direction: 'send',
        peerName: targetPeer.name,
        files: descriptors,
        totalSize,
        bytesTransferred: 0,
        speedBps: 0,
        status: 'awaiting-confirmation',
      },
      ...prev,
    ]);

    const directOpen = directClientRef.current?.hasDirectConnection(targetPeer.id);
    if (directOpen) {
      directClientRef.current?.sendMessage(targetPeer.id, {
        kind: 'direct-transfer-request',
        transferId,
        fromId: deviceId,
        fromName: deviceName.trim() || platform,
        files: descriptors,
        totalSize,
      });
    } else {
      signalingRef.current?.send({
        type: 'transfer-request',
        transferId,
        fromId: deviceId,
        fromName: deviceName.trim() || platform,
        toId: targetPeer.id,
        files: descriptors,
        totalSize,
      });
    }

    setSelectedFiles([]);
  };

  const handleAcceptIncoming = () => {
    if (!incomingRequest) return;
    const req = incomingRequest;
    setIncomingRequest(null);

    setTransfers((prev) => [
      {
        id: req.transferId,
        direction: 'receive',
        peerName: req.fromName,
        files: req.files,
        totalSize: req.totalSize,
        bytesTransferred: 0,
        speedBps: 0,
        status: 'connecting',
      },
      ...prev,
    ]);

    if (req.transport === 'direct') {
      assemblersRef.current.set(req.transferId, new IncomingFileAssembler(req.totalSize));
      directClientRef.current?.sendMessage(req.fromId, {
        kind: 'direct-transfer-accept',
        transferId: req.transferId,
      });
      return;
    }

    const pc = new RTCPeerConnection(RTC_CONFIG);
    pcMapRef.current.set(req.transferId, pc);

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        signalingRef.current?.send({
          type: 'rtc-ice',
          transferId: req.transferId,
          fromId: deviceId,
          toId: req.fromId,
          candidate: e.candidate.toJSON(),
        });
      }
    };

    pc.ondatachannel = (ev) => {
      dcMapRef.current.set(req.transferId, ev.channel);
      setupReceiverDataChannel(req.transferId, ev.channel, pc, req.totalSize);
    };

    signalingRef.current?.send({
      type: 'transfer-accept',
      transferId: req.transferId,
      fromId: deviceId,
      toId: req.fromId,
    });
  };

  const handleDeclineIncoming = () => {
    if (!incomingRequest) return;
    const req = incomingRequest;
    setIncomingRequest(null);
    if (req.transport === 'direct') {
      directClientRef.current?.sendMessage(req.fromId, {
        kind: 'direct-transfer-decline',
        transferId: req.transferId,
      });
    } else {
      signalingRef.current?.send({
        type: 'transfer-decline',
        transferId: req.transferId,
        fromId: deviceId,
        toId: req.fromId,
      });
    }
  };

  const networkConnected = brokerStatus === 'connected' || peerDirectReady;
  const totalSelectedBytes = selectedFiles.reduce((sum, f) => sum + f.size, 0);

  return (
    <section aria-labelledby="p2p-heading" className="space-y-6">
      <div className="flex flex-col gap-4 border-b border-white/[0.08] pb-6 md:flex-row md:items-end md:justify-between">
        <div className="space-y-1.5">
          <h1
            id="p2p-heading"
            className="text-2xl font-semibold text-[#F8FAFC] sm:text-3xl"
            style={{ textWrap: 'balance' }}
          >
            Передача файлов P2P
          </h1>
          <p className="max-w-2xl text-sm text-[#94A3B8]">
            Выберите устройство в комнате или подключитесь напрямую в 1 шаг по 4-значному коду или QR.
          </p>
        </div>

        <div className="flex items-center gap-2 text-xs text-[#94A3B8]">
          <Wifi
            className={`h-4 w-4 ${
              networkConnected
                ? 'text-emerald-400'
                : brokerStatus === 'connecting'
                ? 'text-amber-400'
                : 'text-[#64748B]'
            }`}
            aria-hidden="true"
          />
          <span>
            {networkConnected
              ? 'Подключено к сети'
              : brokerStatus === 'connecting'
              ? 'Подключение к сети...'
              : 'Локальный режим (вкладки)'}
          </span>
        </div>
      </div>

      {/* Incoming Transfer Confirmation Alert */}
      {incomingRequest && (
        <div
          role="alertdialog"
          aria-labelledby="incoming-title"
          aria-describedby="incoming-desc"
          className="rounded-xl border border-[#4F7DF3]/50 bg-[#161B28] p-5"
        >
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1">
              <p id="incoming-title" className="text-base font-semibold text-[#F8FAFC]">
                Входящий запрос передачи от «{incomingRequest.fromName}»
              </p>
              <p id="incoming-desc" className="text-sm text-[#CBD5E1] tabular-nums">
                Файлов: {incomingRequest.files.length} · Общий размер:{' '}
                {formatBytes(incomingRequest.totalSize)}
              </p>
              <p className="text-xs text-[#94A3B8]">
                {incomingRequest.files.map((f) => f.name).join(', ')}
              </p>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              <button
                type="button"
                onClick={handleDeclineIncoming}
                className="inline-flex items-center gap-1.5 rounded-lg border border-white/[0.12] bg-[#090A0F] px-4 py-2 text-xs font-medium text-[#E2E8F0] transition-colors hover:bg-white/[0.08] whitespace-nowrap shrink-0"
              >
                <X className="h-3.5 w-3.5" />
                Отклонить
              </button>
              <button
                type="button"
                onClick={handleAcceptIncoming}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 whitespace-nowrap shrink-0"
              >
                <Check className="h-3.5 w-3.5" />
                Принять файлы
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Identity, Room & 1-Step Direct Pairing */}
      <div className="grid grid-cols-1 gap-4 rounded-xl border border-white/[0.08] bg-[#12151C] p-5 lg:grid-cols-12">
        <div className="lg:col-span-4">
          <label
            htmlFor="p2p-device-name"
            className="mb-1.5 block text-xs font-medium text-[#94A3B8]"
          >
            Имя этого устройства ({platform})
          </label>
          <input
            id="p2p-device-name"
            type="text"
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
            maxLength={32}
            className="w-full rounded-lg border border-white/[0.1] bg-[#090A0F] px-3.5 py-2 text-sm text-[#F8FAFC] focus:border-[#4F7DF3] focus:outline-none"
          />
        </div>

        <form onSubmit={handleApplyRoom} className="flex items-end gap-2 lg:col-span-4">
          <div className="flex-1">
            <label
              htmlFor="p2p-room-code"
              className="mb-1.5 block text-xs font-medium text-[#94A3B8]"
            >
              Комната (для автопоиска)
            </label>
            <input
              id="p2p-room-code"
              type="text"
              value={roomInput}
              onChange={(e) => setRoomInput(e.target.value)}
              className="w-full rounded-lg border border-white/[0.1] bg-[#090A0F] px-3.5 py-2 font-mono text-sm text-[#F8FAFC] focus:border-[#4F7DF3] focus:outline-none"
            />
          </div>
          <button
            type="submit"
            className="rounded-lg border border-white/[0.1] bg-[#090A0F] px-3.5 py-2 text-sm font-medium text-[#E2E8F0] transition-colors hover:bg-white/[0.06] whitespace-nowrap shrink-0"
          >
            Войти
          </button>
        </form>

        {/* 1-Step Direct Connect by 4-digit code or QR */}
        <form onSubmit={handleConnectByCode} className="flex items-end gap-2 lg:col-span-4">
          <div className="flex-1">
            <label
              htmlFor="p2p-direct-code"
              className="mb-1.5 block text-xs font-medium text-[#94A3B8]"
            >
              Быстрое подключение (код: <span className="font-mono text-[#F8FAFC]">{shortCode}</span>)
            </label>
            <input
              id="p2p-direct-code"
              type="text"
              inputMode="numeric"
              value={connectCodeInput}
              onChange={(e) => setConnectCodeInput(sanitizeShortCode(e.target.value))}
              placeholder="Код устройства (4 цифры)"
              className="w-full rounded-lg border border-white/[0.1] bg-[#090A0F] px-3.5 py-2 font-mono text-sm text-[#F8FAFC] placeholder:font-sans placeholder:text-[#64748B] focus:border-[#4F7DF3] focus:outline-none"
            />
          </div>
          <button
            type="submit"
            disabled={!peerDirectReady || connectCodeInput.length < 4}
            className="rounded-lg bg-[#4F7DF3] px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#3D6AE0] disabled:opacity-40 whitespace-nowrap shrink-0"
          >
            Подключить
          </button>
        </form>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.06] pt-3 lg:col-span-12">
          <div className="flex flex-wrap items-center gap-3 text-xs text-[#94A3B8]">
            <span>
              Код этого устройства: <strong className="font-mono text-sm text-[#F8FAFC]">{shortCode}</strong>
            </span>
            <button
              type="button"
              onClick={() => setShowQrBox((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.1] bg-[#090A0F] px-2.5 py-1.5 text-xs font-medium text-[#E2E8F0] transition-colors hover:bg-white/[0.06]"
            >
              <QrCode className="h-3.5 w-3.5" />
              {showQrBox ? 'Скрыть QR' : 'QR для телефона'}
            </button>
            <button
              type="button"
              onClick={handleCopyConnectLink}
              className="inline-flex items-center gap-1.5 rounded-md border border-white/[0.1] bg-[#090A0F] px-2.5 py-1.5 text-xs font-medium text-[#E2E8F0] transition-colors hover:bg-white/[0.06]"
            >
              {copiedLink ? (
                <>
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                  Ссылка скопирована
                </>
              ) : (
                <>
                  <Link2 className="h-3.5 w-3.5" />
                  Ссылка подключения
                </>
              )}
            </button>
          </div>

          {connectFeedback && (
            <p
              role="status"
              className={`text-xs ${
                connectFeedback.type === 'error'
                  ? 'text-rose-400'
                  : connectFeedback.type === 'success'
                  ? 'text-emerald-400'
                  : 'text-[#94A3B8]'
              }`}
            >
              {connectFeedback.text}
            </p>
          )}
        </div>

        {showQrBox && connectQrSvg && (
          <div className="flex flex-col items-center gap-3 rounded-lg border border-white/[0.08] bg-[#090A0F] p-4 sm:flex-row lg:col-span-12">
            <div
              className="h-32 w-32 shrink-0 overflow-hidden rounded-lg bg-white p-1"
              dangerouslySetInnerHTML={{ __html: connectQrSvg }}
            />
            <div className="space-y-1 text-center sm:text-left">
              <p className="text-sm font-medium text-[#F8FAFC]">
                Отсканируйте камерой телефона
              </p>
              <p className="text-xs text-[#94A3B8]">
                Телефон сразу откроет страницу и подключится к этому устройству автоматически без ввода кодов.
              </p>
            </div>
          </div>
        )}
      </div>

      {/* Main 2-column Workspace: Device List + File Dropzone */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: Devices */}
        <div className="rounded-xl border border-white/[0.08] bg-[#12151C] p-5 lg:col-span-5">
          <div className="mb-4 flex items-center justify-between">
            <div>
              <h2 className="text-base font-semibold text-[#F8FAFC]">
                Доступные устройства
              </h2>
              <p className="text-xs text-[#94A3B8] tabular-nums">
                Комната: <span className="font-mono text-[#E2E8F0]">{activeRoom}</span> · Найдено: {peers.length}
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                signalingRef.current?.ensureConnected();
                signalingRef.current?.broadcastWhoIsHere();
                signalingRef.current?.broadcastPresence();
                directClientRef.current?.ensureConnected();
              }}
              aria-label="Обновить список устройств"
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-white/[0.08] text-[#94A3B8] transition-colors hover:bg-white/[0.06] hover:text-white"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
          </div>

          {peers.length === 0 ? (
            <div className="rounded-lg border border-dashed border-white/[0.1] bg-[#090A0F]/60 px-4 py-10 text-center">
              <p className="text-sm font-medium text-[#CBD5E1]">
                Устройства пока не обнаружены
              </p>
              <p className="mt-1.5 text-xs leading-relaxed text-[#64748B]">
                Откройте сайт на втором устройстве или введите его 4-значный код выше (или отсканируйте QR-код).
              </p>
            </div>
          ) : (
            <div className="space-y-2" role="listbox" aria-label="Выберите устройство для отправки">
              {peers.map((peer) => {
                const isSelected = selectedPeerId === peer.id;
                const isMobile = /iOS|Android/i.test(peer.platform);
                const isDirect = directClientRef.current?.hasDirectConnection(peer.id);
                return (
                  <button
                    key={peer.id}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onClick={() => setSelectedPeerId(peer.id)}
                    className={`flex w-full items-center justify-between rounded-lg border px-3.5 py-3 text-left transition-colors ${
                      isSelected
                        ? 'border-[#4F7DF3] bg-[#4F7DF3]/10'
                        : 'border-white/[0.08] bg-[#090A0F] hover:border-white/[0.18]'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      {isMobile ? (
                        <Smartphone className="h-4 w-4 shrink-0 text-[#94A3B8]" aria-hidden="true" />
                      ) : (
                        <Laptop className="h-4 w-4 shrink-0 text-[#94A3B8]" aria-hidden="true" />
                      )}
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium text-[#F8FAFC]">
                          {peer.name}
                        </p>
                        <p className="text-xs text-[#94A3B8]">
                          {peer.platform}
                          {peer.shortCode ? ` · #${peer.shortCode}` : ''} ·{' '}
                          {isDirect
                            ? 'Прямое подключение'
                            : peer.source === 'local-tab'
                            ? 'Этот браузер'
                            : 'Сеть / Wi-Fi'}
                        </p>
                      </div>
                    </div>
                    <span className="ml-2 text-xs font-medium text-[#4F7DF3] shrink-0">
                      {isSelected ? 'Выбрано' : 'Выбрать'}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Right: File Picker & Send Action */}
        <div className="flex flex-col justify-between rounded-xl border border-white/[0.08] bg-[#12151C] p-5 lg:col-span-7">
          <div>
            <h2 className="mb-3 text-base font-semibold text-[#F8FAFC]">
              Файлы к отправке
            </h2>

            <input
              ref={fileInputRef}
              type="file"
              multiple
              onChange={(e) => {
                handleFilesAdded(e.target.files);
                e.target.value = '';
              }}
              className="hidden"
              aria-label="Выбрать файлы для P2P передачи"
            />

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                handleFilesAdded(e.dataTransfer.files);
              }}
              className={`flex flex-col items-center justify-center rounded-lg border border-dashed px-4 py-8 text-center transition-colors ${
                isDragging
                  ? 'border-[#4F7DF3] bg-[#4F7DF3]/10'
                  : 'border-white/[0.14] bg-[#090A0F]/60'
              }`}
            >
              <UploadCloud className="mb-2.5 h-7 w-7 text-[#64748B]" aria-hidden="true" />
              <p className="text-sm text-[#E2E8F0]">
                Перетащите файлы сюда или выберите с устройства
              </p>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="mt-3 rounded-lg border border-white/[0.12] bg-[#12151C] px-4 py-2 text-xs font-medium text-[#F8FAFC] transition-colors hover:bg-white/[0.06]"
              >
                Выбрать файлы
              </button>
            </div>

            {selectedFiles.length > 0 && (
              <ul className="mt-4 max-h-48 space-y-2 overflow-y-auto pr-1">
                {selectedFiles.map((file, idx) => (
                  <li
                    key={`${file.name}-${idx}`}
                    className="flex items-center justify-between rounded-lg border border-white/[0.06] bg-[#090A0F] px-3 py-2 text-sm"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <FileIcon className="h-4 w-4 shrink-0 text-[#64748B]" aria-hidden="true" />
                      <span className="truncate text-[#E2E8F0]">{file.name}</span>
                      <span className="shrink-0 font-mono text-xs text-[#64748B]">
                        {formatBytes(file.size)}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedFiles((prev) => prev.filter((_, i) => i !== idx))
                      }
                      aria-label={`Убрать файл '${file.name}'`}
                      className="ml-2 inline-flex h-7 w-7 items-center justify-center rounded text-[#64748B] hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-white/[0.06] pt-4">
            <p className="text-xs text-[#94A3B8] tabular-nums">
              {selectedFiles.length > 0
                ? `Выбрано файлов: ${selectedFiles.length} · ${formatBytes(totalSelectedBytes)}`
                : 'Сначала выберите файлы и получателя слева'}
            </p>
            <button
              type="button"
              disabled={!selectedPeerId || selectedFiles.length === 0}
              onClick={handleSendTransferRequest}
              className="inline-flex items-center gap-2 rounded-lg bg-[#4F7DF3] px-5 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-[#3D6AE0] disabled:cursor-not-allowed disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <Send className="h-3.5 w-3.5" />
              Отправить запрос
            </button>
          </div>
        </div>
      </div>

      {/* Transfers History & Progress */}
      {transfers.length > 0 && (
        <div className="space-y-3 rounded-xl border border-white/[0.08] bg-[#12151C] p-5">
          <h2 className="text-base font-semibold text-[#F8FAFC]">
            Активные и завершённые передачи
          </h2>
          <div className="space-y-3">
            {transfers.map((tr) => {
              const pct =
                tr.totalSize > 0
                  ? Math.min(100, Math.round((tr.bytesTransferred / tr.totalSize) * 100))
                  : 0;
              return (
                <div
                  key={tr.id}
                  className="rounded-lg border border-white/[0.08] bg-[#090A0F] p-4"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-sm font-medium text-[#F8FAFC]">
                        {tr.direction === 'send' ? 'Отправка → ' : 'Приём ← '}
                        {tr.peerName}
                      </p>
                      <p className="text-xs text-[#94A3B8] tabular-nums">
                        {tr.files.map((f) => f.name).join(', ')} · {formatBytes(tr.totalSize)}
                        {tr.routeLabel ? ` · ${tr.routeLabel}` : ''}
                      </p>
                    </div>

                    <div className="text-right text-xs tabular-nums">
                      {tr.status === 'awaiting-confirmation' && (
                        <span className="text-amber-400">Ожидание подтверждения...</span>
                      )}
                      {tr.status === 'connecting' && (
                        <span className="text-[#4F7DF3]">Установка P2P-канала...</span>
                      )}
                      {tr.status === 'transferring' && (
                        <span className="font-mono text-[#E2E8F0]">
                          {pct}% · {formatSpeed(tr.speedBps)}
                        </span>
                      )}
                      {tr.status === 'completed' && (
                        <span className="text-emerald-400">Завершено (100%)</span>
                      )}
                      {tr.status === 'declined' && (
                        <span className="text-rose-400">Отклонено получателем</span>
                      )}
                      {tr.status === 'cancelled' && (
                        <span className="text-[#94A3B8]">Отменено</span>
                      )}
                      {tr.status === 'error' && (
                        <span className="text-rose-400">{tr.errorMessage || 'Ошибка'}</span>
                      )}
                    </div>
                  </div>

                  {(tr.status === 'transferring' || tr.status === 'completed') && (
                    <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.08]">
                      <div
                        className={`h-full transition-all ${
                          tr.status === 'completed' ? 'bg-emerald-500' : 'bg-[#4F7DF3]'
                        }`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  )}

                  {tr.status === 'awaiting-confirmation' && tr.direction === 'send' && (
                    <div className="mt-3 flex justify-end">
                      <button
                        type="button"
                        onClick={() => {
                          const targetPeer = peersRef.current.find(
                            (p) => p.name === tr.peerName
                          );
                          if (targetPeer) {
                            if (directClientRef.current?.hasDirectConnection(targetPeer.id)) {
                              directClientRef.current.sendMessage(targetPeer.id, {
                                kind: 'direct-transfer-cancel',
                                transferId: tr.id,
                              });
                            } else {
                              signalingRef.current?.send({
                                type: 'transfer-cancel',
                                transferId: tr.id,
                                fromId: deviceId,
                                toId: targetPeer.id,
                              });
                            }
                          }
                          updateTransfer(tr.id, (prev) => ({
                            ...prev,
                            status: 'cancelled',
                          }));
                        }}
                        className="text-xs text-[#94A3B8] hover:text-white"
                      >
                        Отменить запрос
                      </button>
                    </div>
                  )}

                  {tr.receivedFiles && tr.receivedFiles.length > 0 && (
                    <div className="mt-3 flex flex-wrap gap-2 border-t border-white/[0.06] pt-3">
                      {tr.receivedFiles.map((rf, idx) => (
                        <a
                          key={`${rf.name}-${idx}`}
                          href={rf.url}
                          download={rf.name}
                          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600/20 px-3 py-1.5 text-xs font-medium text-emerald-300 transition-colors hover:bg-emerald-600/30"
                        >
                          <Download className="h-3.5 w-3.5" />
                          Скачать {rf.name} ({formatBytes(rf.size)})
                        </a>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
};
