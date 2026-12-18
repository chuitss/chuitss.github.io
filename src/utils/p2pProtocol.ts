import { Sha256Hasher, sha256PartsHex } from './sha256';

export interface FileDescriptor {
  name: string;
  size: number;
  type: string;
}

export interface PeerDevice {
  id: string;
  name: string;
  platform: string;
  shortCode?: string;
  lastSeen: number;
  source: 'local-tab' | 'network';
}

export type TransferStatus =
  | 'awaiting-confirmation'
  | 'incoming-confirmation'
  | 'connecting'
  | 'transferring'
  | 'verifying'
  | 'completed'
  | 'declined'
  | 'error'
  | 'cancelled';

export interface ReceivedFileResult {
  name: string;
  size: number;
  type: string;
  url: string;
  sha256?: string;
  verified?: boolean;
}

export type ControlFrame =
  | { kind: 'file-start'; fileIndex: number; name: string; size: number; mime: string }
  | { kind: 'file-end'; fileIndex: number }
  | { kind: 'transfer-complete' };

// Unified chunk sizes per transport
export const RELAY_CHUNK_SIZE_BYTES = 8 * 1024; // 8 KiB binary (~10.7 KB base64 JSON) for public MQTT brokers
// Preserve offsets and ACK indices when a direct transfer resumes over MQTT.
export const CHUNK_SIZE_BYTES = RELAY_CHUNK_SIZE_BYTES;

// Security / sanity limits for peer-supplied metadata
export const MAX_FILE_SIZE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB per file
export const MAX_TOTAL_TRANSFER_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB per transfer
export const MAX_FILES_PER_TRANSFER = 200;
export const MAX_CHUNK_SIZE_BYTES = 256 * 1024; // 256 KiB

export interface ProtocolFileDescriptor extends FileDescriptor {
  fileIndex: number;
  chunkSize: number;
  totalChunks: number;
  sha256?: string;
}

export interface ResumeFileState {
  fileIndex: number;
  receivedCount: number;
  missing: number[];
  complete: boolean;
}

/**
 * Single unified file transfer protocol shared across WebRTC DataChannel,
 * PeerJS, BroadcastChannel, and MQTT Relay.
 */
export type FileProtocolMessage =
  | {
      type: 'transfer-start';
      transferId: string;
      files: ProtocolFileDescriptor[];
      totalSize: number;
      chunkSize: number;
      transport: 'webrtc' | 'peerjs' | 'bc' | 'relay';
    }
  | {
      type: 'file-start';
      transferId: string;
      fileIndex: number;
      name: string;
      size: number;
      mime: string;
      chunkSize: number;
      totalChunks: number;
    }
  | {
      type: 'file-chunk';
      transferId: string;
      fileIndex: number;
      chunkIndex: number;
      offset: number;
      size: number;
      totalChunks: number;
      /** Base64 payload used on JSON transports (MQTT relay). Binary transports send raw binary frames. */
      dataB64?: string;
    }
  | {
      type: 'file-ack';
      transferId: string;
      fileIndex: number;
      receivedCount: number;
      missing: number[];
      complete: boolean;
      verified?: boolean;
      sha256?: string;
    }
  | {
      type: 'file-end';
      transferId: string;
      fileIndex: number;
      size: number;
      totalChunks: number;
      sha256: string;
    }
  | {
      type: 'transfer-complete';
      transferId: string;
      totalFiles: number;
      totalBytes: number;
    }
  | {
      type: 'transfer-ack';
      transferId: string;
      ok: boolean;
      verifiedBytes: number;
      files: Array<{
        fileIndex: number;
        ok: boolean;
        size: number;
        sha256: string;
      }>;
      error?: string;
    }
  | {
      type: 'transfer-resume';
      transferId: string;
      chunkSize: number;
      fileStates: ResumeFileState[];
    }
  | {
      type: 'transfer-cancel';
      transferId: string;
      reason?: string;
    }
  | {
      type: 'transfer-error';
      transferId: string;
      fileIndex?: number;
      message: string;
      recoverable?: boolean;
    };

export function sanitizeFileName(raw: string): string {
  const cleaned = String(raw || 'file')
    .replace(/[\\/:*?"<>|\u0000-\u001F]/g, '_')
    .replace(/\.\.+/g, '.')
    .trim()
    .slice(0, 180);
  return cleaned || 'file';
}

export function computeTotalChunks(size: number, chunkSize: number): number {
  if (!Number.isFinite(size) || size <= 0) return 0;
  const safeChunk = Math.max(1024, Math.min(MAX_CHUNK_SIZE_BYTES, Math.floor(chunkSize)));
  return Math.ceil(size / safeChunk);
}

export function validateTransferMetadata(
  files: FileDescriptor[],
  expectedTotalSize?: number
): { ok: true; totalSize: number; sanitized: FileDescriptor[] } | { ok: false; error: string } {
  if (!Array.isArray(files) || files.length === 0) {
    return { ok: false, error: 'Список файлов пуст' };
  }
  if (files.length > MAX_FILES_PER_TRANSFER) {
    return { ok: false, error: `Слишком много файлов (макс. ${MAX_FILES_PER_TRANSFER})` };
  }

  let total = 0;
  const sanitized: FileDescriptor[] = [];
  for (const f of files) {
    if (!f || typeof f !== 'object') {
      return { ok: false, error: 'Некорректные метаданные файла' };
    }
    if (!Number.isFinite(f.size) || f.size < 0 || !Number.isInteger(f.size)) {
      return { ok: false, error: 'Некорректный размер файла' };
    }
    if (f.size > MAX_FILE_SIZE_BYTES) {
      return { ok: false, error: `Файл "${sanitizeFileName(f.name)}" превышает лимит ${formatBytes(MAX_FILE_SIZE_BYTES)}` };
    }
    total += f.size;
    if (total > MAX_TOTAL_TRANSFER_BYTES) {
      return { ok: false, error: `Общий размер превышает лимит ${formatBytes(MAX_TOTAL_TRANSFER_BYTES)}` };
    }
    sanitized.push({
      name: sanitizeFileName(f.name),
      size: f.size,
      type: typeof f.type === 'string' && f.type.length <= 120 ? f.type : 'application/octet-stream',
    });
  }

  if (expectedTotalSize !== undefined && (!Number.isFinite(expectedTotalSize) || expectedTotalSize !== total)) {
    return { ok: false, error: 'Несовпадение ожидаемого общего размера файлов' };
  }

  return { ok: true, totalSize: total, sanitized };
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 Б';
  const units = ['Б', 'КБ', 'МБ', 'ГБ'];
  let idx = 0;
  let value = bytes;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  const formatted = idx === 0 ? Math.round(value).toString() : value.toFixed(value >= 10 ? 1 : 2);
  return `${formatted} ${units[idx]}`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 КБ/с';
  return `${formatBytes(bytesPerSec)}/с`;
}

export function sanitizeRoomCode(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9а-яё_-]/gi, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32);
  return cleaned || 'local-room';
}

export function generateShortCode(): string {
  return String(Math.floor(1000 + Math.random() * 9000));
}

export function sanitizeShortCode(raw: string): string {
  return raw.replace(/\D/g, '').slice(0, 6);
}

export function buildConnectUrl(originHref: string, shortCode: string): string {
  const url = new URL(originHref);
  url.search = '';
  url.searchParams.set('connect', shortCode);
  url.hash = 'p2p';
  return url.toString();
}

export function detectDevicePlatform(): string {
  if (typeof navigator === 'undefined') return 'Браузер';
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/i.test(ua)) return 'iOS';
  if (/Android/i.test(ua)) return 'Android';
  if (/Mac OS X/i.test(ua)) return 'macOS';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/Linux/i.test(ua)) return 'Linux';
  return 'Веб-браузер';
}

export function sliceBufferIntoChunks(
  buffer: ArrayBuffer,
  chunkSize = CHUNK_SIZE_BYTES
): ArrayBuffer[] {
  const chunks: ArrayBuffer[] = [];
  if (buffer.byteLength === 0) return chunks;
  for (let offset = 0; offset < buffer.byteLength; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, buffer.byteLength);
    chunks.push(buffer.slice(offset, end));
  }
  return chunks;
}

/**
 * Lazily reads one slice from a File without loading the entire file into RAM.
 */
export async function readFileChunk(
  file: Blob,
  offset: number,
  size: number
): Promise<ArrayBuffer> {
  const end = Math.min(file.size, Math.max(offset, offset + size));
  return file.slice(offset, end).arrayBuffer();
}

export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

export function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

// --- Compact binary chunk framing for WebRTC / PeerJS / BroadcastChannel ---
// Header layout (14 + transferIdLen bytes):
// [0] magic 0xC7 | [1] version 0x01 | [2] transferIdLen | [3] flags (0)
// [4..5] fileIndex u16 BE | [6..9] chunkIndex u32 BE | [10..13] payloadLen u32 BE
// [14..14+idLen-1] transferId UTF-8 | [14+idLen..] payload bytes
const BINARY_MAGIC = 0xc7;
const BINARY_VERSION = 0x01;
const BINARY_HEADER_FIXED = 14;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeBinaryChunkFrame(
  transferId: string,
  fileIndex: number,
  chunkIndex: number,
  payload: ArrayBuffer | Uint8Array
): ArrayBuffer {
  const idBytes = textEncoder.encode(transferId);
  if (idBytes.byteLength > 255) {
    throw new Error('transferId too long for binary frame');
  }
  const payloadBytes = payload instanceof ArrayBuffer ? new Uint8Array(payload) : payload;
  const totalLen = BINARY_HEADER_FIXED + idBytes.byteLength + payloadBytes.byteLength;
  const out = new Uint8Array(new ArrayBuffer(totalLen));
  const view = new DataView(out.buffer);
  out[0] = BINARY_MAGIC;
  out[1] = BINARY_VERSION;
  out[2] = idBytes.byteLength;
  out[3] = 0;
  view.setUint16(4, fileIndex & 0xffff, false);
  view.setUint32(6, chunkIndex >>> 0, false);
  view.setUint32(10, payloadBytes.byteLength >>> 0, false);
  out.set(idBytes, BINARY_HEADER_FIXED);
  out.set(payloadBytes, BINARY_HEADER_FIXED + idBytes.byteLength);
  return out.buffer;
}

export interface DecodedBinaryChunkFrame {
  transferId: string;
  fileIndex: number;
  chunkIndex: number;
  payload: Uint8Array<ArrayBuffer>;
}

export function decodeBinaryChunkFrame(buffer: ArrayBuffer): DecodedBinaryChunkFrame | null {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < BINARY_HEADER_FIXED) return null;
  const bytes = new Uint8Array(buffer);
  if (bytes[0] !== BINARY_MAGIC || bytes[1] !== BINARY_VERSION) return null;
  const idLen = bytes[2];
  const headerLen = BINARY_HEADER_FIXED + idLen;
  if (buffer.byteLength < headerLen) return null;
  const view = new DataView(buffer);
  const fileIndex = view.getUint16(4, false);
  const chunkIndex = view.getUint32(6, false);
  const payloadLen = view.getUint32(10, false);
  if (headerLen + payloadLen > buffer.byteLength) return null;
  const transferId = textDecoder.decode(bytes.subarray(BINARY_HEADER_FIXED, headerLen));
  const payload = new Uint8Array(new ArrayBuffer(payloadLen));
  payload.set(bytes.subarray(headerLen, headerLen + payloadLen));
  return { transferId, fileIndex, chunkIndex, payload };
}

/**
 * Bounded backpressure waiter for RTCDataChannel.
 * Cleans up all listeners on low watermark, close, error, abort, or timeout.
 */
export function waitForBufferedAmountLow(
  dc: RTCDataChannel,
  thresholdBytes: number,
  timeoutMs = 15_000,
  isAborted?: () => boolean
): Promise<boolean> {
  if (dc.readyState !== 'open') return Promise.resolve(false);
  if (isAborted?.()) return Promise.resolve(false);
  if (dc.bufferedAmount <= thresholdBytes) return Promise.resolve(true);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const prevThreshold = dc.bufferedAmountLowThreshold;
    try {
      dc.bufferedAmountLowThreshold = thresholdBytes;
    } catch {
      // Some older browsers ignore threshold setter
    }

    const cleanup = () => {
      dc.removeEventListener('bufferedamountlow', onLow);
      dc.removeEventListener('close', onClose);
      dc.removeEventListener('error', onClose);
      clearInterval(pollTimer);
      clearTimeout(timer);
      try {
        dc.bufferedAmountLowThreshold = prevThreshold;
      } catch {
        // Ignore
      }
    };

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ok);
    };

    const onLow = () => finish(dc.readyState === 'open' && !isAborted?.());
    const onClose = () => finish(false);

    dc.addEventListener('bufferedamountlow', onLow);
    dc.addEventListener('close', onClose);
    dc.addEventListener('error', onClose);

    // Polling fallback in case bufferedamountlow event is missed by a browser
    const pollTimer = setInterval(() => {
      if (dc.readyState !== 'open' || isAborted?.()) {
        finish(false);
      } else if (dc.bufferedAmount <= thresholdBytes) {
        finish(true);
      }
    }, 40);

    const timer = setTimeout(() => {
      finish(false);
    }, timeoutMs);
  });
}

// --- Unified multi-file, order-safe, duplicate-safe, resume-capable, SHA-256 verified receiver ---
interface UnifiedFileSlot {
  fileIndex: number;
  name: string;
  size: number;
  type: string;
  chunkSize: number;
  totalChunks: number;
  firstMissing: number;
  chunks: Map<number, Uint8Array<ArrayBuffer>>;
  receivedBytes: number;
  expectedSha256: string | null;
  computedSha256: string | null;
  verified: boolean;
}

export class UnifiedFileReceiver {
  public readonly transferId: string;
  public readonly expectedTotalBytes: number;
  private readonly slots: UnifiedFileSlot[];
  private totalReceivedBytes = 0;

  constructor(transferId: string, files: ProtocolFileDescriptor[]) {
    this.transferId = transferId;
    this.slots = files.map((f, idx) => ({
      fileIndex: typeof f.fileIndex === 'number' ? f.fileIndex : idx,
      name: sanitizeFileName(f.name),
      size: Math.max(0, f.size),
      type: f.type || 'application/octet-stream',
      chunkSize: Math.max(1024, Math.min(MAX_CHUNK_SIZE_BYTES, f.chunkSize || CHUNK_SIZE_BYTES)),
      totalChunks:
        f.size <= 0
          ? 0
          : Math.max(1, f.totalChunks || computeTotalChunks(f.size, f.chunkSize || CHUNK_SIZE_BYTES)),
      firstMissing: 0,
      chunks: new Map(),
      receivedBytes: 0,
      expectedSha256: f.sha256 ?? null,
      computedSha256: null,
      verified: false,
    }));
    this.expectedTotalBytes = this.slots.reduce((sum, s) => sum + s.size, 0);
  }

  get bytesReceived(): number {
    return this.totalReceivedBytes;
  }

  get fileCount(): number {
    return this.slots.length;
  }

  get totalChunks(): number {
    return this.slots.reduce((sum, s) => sum + s.totalChunks, 0);
  }

  get receivedChunks(): number {
    return this.slots.reduce((sum, s) => sum + s.chunks.size, 0);
  }

  private getSlot(fileIndex: number): UnifiedFileSlot | undefined {
    return this.slots.find((s) => s.fileIndex === fileIndex);
  }

  /** Adds a chunk indexed by (fileIndex, chunkIndex). Duplicate/out-of-bounds chunks are rejected safely. */
  addChunk(fileIndex: number, chunkIndex: number, data: Uint8Array | ArrayBuffer): boolean {
    const slot = this.getSlot(fileIndex);
    if (!slot) return false;
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= slot.totalChunks) return false;
    if (slot.chunks.has(chunkIndex)) return false;
    const view = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
    if (slot.receivedBytes + view.byteLength > slot.size) return false;
    const copy = new Uint8Array(new ArrayBuffer(view.byteLength));
    copy.set(view);
    slot.chunks.set(chunkIndex, copy);
    while (slot.chunks.has(slot.firstMissing)) slot.firstMissing++;
    slot.receivedBytes += copy.byteLength;
    this.totalReceivedBytes += copy.byteLength;
    return true;
  }

  setExpectedFileSha256(fileIndex: number, sha256: string): void {
    const slot = this.getSlot(fileIndex);
    if (!slot) return;
    slot.expectedSha256 = sha256.toLowerCase();
  }

  getFileMissing(fileIndex: number, limit = 64): number[] {
    const slot = this.getSlot(fileIndex);
    if (!slot) return [];
    const missing: number[] = [];
    for (let i = slot.firstMissing; i < slot.totalChunks; i++) {
      if (!slot.chunks.has(i)) {
        missing.push(i);
        if (missing.length >= limit) break;
      }
    }
    return missing;
  }

  isFileComplete(fileIndex: number): boolean {
    const slot = this.getSlot(fileIndex);
    if (!slot) return false;
    if (slot.size === 0) return true;
    return slot.chunks.size === slot.totalChunks && slot.receivedBytes === slot.size;
  }

  getFileAck(fileIndex: number): {
    receivedCount: number;
    missing: number[];
    complete: boolean;
    verified: boolean;
    sha256?: string;
  } {
    const slot = this.getSlot(fileIndex);
    if (!slot) {
      return { receivedCount: 0, missing: [], complete: false, verified: false };
    }
    return {
      receivedCount: slot.chunks.size,
      missing: this.getFileMissing(fileIndex, 32),
      complete: this.isFileComplete(fileIndex),
      verified: slot.verified,
      sha256: slot.computedSha256 ?? undefined,
    };
  }

  getResumeState(): ResumeFileState[] {
    return this.slots.map((slot) => ({
      fileIndex: slot.fileIndex,
      receivedCount: slot.chunks.size,
      missing: this.getFileMissing(slot.fileIndex, 64),
      complete: this.isFileComplete(slot.fileIndex),
    }));
  }

  /** Computes and verifies exact byte size + SHA-256 hash for a single file. */
  verifyFile(fileIndex: number): { ok: boolean; sha256: string; size: number; error?: string } {
    const slot = this.getSlot(fileIndex);
    if (!slot) {
      return { ok: false, sha256: '', size: 0, error: 'Файл не найден' };
    }
    if (!this.isFileComplete(fileIndex)) {
      return {
        ok: false,
        sha256: '',
        size: slot.receivedBytes,
        error: `Не хватает чанков (${slot.chunks.size}/${slot.totalChunks})`,
      };
    }

    const hasher = new Sha256Hasher();
    let actualSize = 0;
    for (let i = 0; i < slot.totalChunks; i++) {
      const part = slot.chunks.get(i);
      if (!part) {
        return { ok: false, sha256: '', size: actualSize, error: `Отсутствует чанк #${i}` };
      }
      hasher.update(part);
      actualSize += part.byteLength;
    }

    if (actualSize !== slot.size) {
      return {
        ok: false,
        sha256: '',
        size: actualSize,
        error: `Размер не совпал: получено ${actualSize}, ожидалось ${slot.size}`,
      };
    }

    const sha256 = hasher.digestHex();
    slot.computedSha256 = sha256;

    if (slot.expectedSha256 && slot.expectedSha256 !== sha256) {
      slot.verified = false;
      return {
        ok: false,
        sha256,
        size: actualSize,
        error: 'Контрольная сумма SHA-256 не совпала',
      };
    }

    slot.verified = true;
    return { ok: true, sha256, size: actualSize };
  }

  /** Verifies all files and returns final transfer-ack payload + assembled file parts. */
  verifyAllAndBuild(): {
    ok: boolean;
    verifiedBytes: number;
    error?: string;
    fileResults: Array<{
      fileIndex: number;
      ok: boolean;
      size: number;
      sha256: string;
    }>;
    files: Array<{
      fileIndex: number;
      name: string;
      size: number;
      type: string;
      sha256: string;
      verified: boolean;
      parts: Uint8Array<ArrayBuffer>[];
    }>;
  } {
    let verifiedBytes = 0;
    const fileResults: Array<{ fileIndex: number; ok: boolean; size: number; sha256: string }> = [];
    const files: Array<{
      fileIndex: number;
      name: string;
      size: number;
      type: string;
      sha256: string;
      verified: boolean;
      parts: Uint8Array<ArrayBuffer>[];
    }> = [];

    for (const slot of this.slots) {
      const check = this.verifyFile(slot.fileIndex);
      fileResults.push({
        fileIndex: slot.fileIndex,
        ok: check.ok,
        size: check.size,
        sha256: check.sha256,
      });
      if (!check.ok) {
        return {
          ok: false,
          verifiedBytes,
          error: `${slot.name}: ${check.error || 'ошибка проверки'}`,
          fileResults,
          files: [],
        };
      }
      verifiedBytes += check.size;
      const parts: Uint8Array<ArrayBuffer>[] = [];
      for (let i = 0; i < slot.totalChunks; i++) {
        const ch = slot.chunks.get(i);
        if (ch) parts.push(ch);
      }
      files.push({
        fileIndex: slot.fileIndex,
        name: slot.name,
        size: slot.size,
        type: slot.type,
        sha256: check.sha256,
        verified: true,
        parts,
      });
    }

    if (verifiedBytes !== this.expectedTotalBytes) {
      return {
        ok: false,
        verifiedBytes,
        error: `Итоговый размер не совпал: ${verifiedBytes} !== ${this.expectedTotalBytes}`,
        fileResults,
        files: [],
      };
    }

    return { ok: true, verifiedBytes, fileResults, files };
  }
}

/**
 * Legacy-compatible assembler updated with strict expected size validation.
 */
export class IncomingFileAssembler {
  private activeFileMeta: {
    fileIndex: number;
    name: string;
    size: number;
    mime: string;
  } | null = null;
  private activeParts: Uint8Array<ArrayBuffer>[] = [];
  private activeBytes = 0;
  private receivedBytesTotal = 0;
  public readonly expectedTotalBytes: number;
  public readonly completedFiles: Array<{
    name: string;
    size: number;
    type: string;
    parts: Uint8Array<ArrayBuffer>[];
    sha256: string;
  }> = [];

  constructor(expectedTotalBytes: number) {
    this.expectedTotalBytes = Math.max(0, expectedTotalBytes);
  }

  handleControlFrame(frame: ControlFrame): boolean {
    if (frame.kind === 'file-start') {
      this.activeFileMeta = {
        fileIndex: frame.fileIndex,
        name: sanitizeFileName(frame.name),
        size: Math.max(0, frame.size),
        mime: frame.mime || 'application/octet-stream',
      };
      this.activeParts = [];
      this.activeBytes = 0;
      return false;
    }

    if (frame.kind === 'file-end') {
      if (this.activeFileMeta) {
        const sha256 = sha256PartsHex(this.activeParts);
        this.completedFiles.push({
          name: this.activeFileMeta.name,
          size: this.activeFileMeta.size,
          type: this.activeFileMeta.mime,
          parts: this.activeParts,
          sha256,
        });
        this.activeFileMeta = null;
        this.activeParts = [];
        this.activeBytes = 0;
      }
      return false;
    }

    if (frame.kind === 'transfer-complete') {
      return true;
    }

    return false;
  }

  pushBinaryChunk(chunk: ArrayBuffer): number {
    const view = new Uint8Array(new ArrayBuffer(chunk.byteLength));
    view.set(new Uint8Array(chunk));
    this.activeParts.push(view);
    this.activeBytes += view.byteLength;
    this.receivedBytesTotal += view.byteLength;
    return this.receivedBytesTotal;
  }

  get currentFileBytes(): number {
    return this.activeBytes;
  }

  get bytesReceived(): number {
    return this.receivedBytesTotal;
  }

  isVerified(): boolean {
    if (this.receivedBytesTotal !== this.expectedTotalBytes) return false;
    for (const f of this.completedFiles) {
      const actual = f.parts.reduce((s, p) => s + p.byteLength, 0);
      if (actual !== f.size) return false;
    }
    return true;
  }
}

/**
 * Order- and duplicate-safe indexed chunk accumulator (kept for compatibility & unit tests).
 */
export class IndexedChunkReceiver {
  public readonly totalChunks: number;
  public readonly files: FileDescriptor[];
  public readonly expectedTotalBytes: number;
  private chunks = new Map<number, Uint8Array<ArrayBuffer>>();
  private receivedBytesTotal = 0;

  constructor(totalChunks: number, files: FileDescriptor[]) {
    this.totalChunks = Math.max(0, Math.floor(totalChunks));
    this.files = files;
    this.expectedTotalBytes = files.reduce((sum, f) => sum + Math.max(0, f.size), 0);
  }

  addChunk(seq: number, data: Uint8Array): boolean {
    if (!Number.isInteger(seq) || seq < 0 || seq >= this.totalChunks) return false;
    if (this.chunks.has(seq)) return false;
    const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
    copy.set(data);
    this.chunks.set(seq, copy);
    this.receivedBytesTotal += copy.byteLength;
    return true;
  }

  get receivedCount(): number {
    return this.chunks.size;
  }

  get bytesReceived(): number {
    return this.receivedBytesTotal;
  }

  getMissing(upToSeq?: number): number[] {
    const limit =
      upToSeq === undefined
        ? this.totalChunks
        : Math.max(0, Math.min(this.totalChunks, Math.floor(upToSeq)));
    const missing: number[] = [];
    for (let i = 0; i < limit; i++) {
      if (!this.chunks.has(i)) missing.push(i);
    }
    return missing;
  }

  isComplete(): boolean {
    if (this.expectedTotalBytes === 0) return true;
    return this.chunks.size >= this.totalChunks && this.receivedBytesTotal === this.expectedTotalBytes;
  }

  buildFileParts(): Array<{
    name: string;
    size: number;
    type: string;
    parts: Uint8Array<ArrayBuffer>[];
  }> {
    const ordered: Uint8Array<ArrayBuffer>[] = [];
    for (let i = 0; i < this.totalChunks; i++) {
      const ch = this.chunks.get(i);
      if (ch) ordered.push(ch);
    }

    const result: Array<{
      name: string;
      size: number;
      type: string;
      parts: Uint8Array<ArrayBuffer>[];
    }> = [];

    let chunkIdx = 0;
    let chunkOffset = 0;

    for (const file of this.files) {
      const mime = file.type || 'application/octet-stream';
      let remaining = Math.max(0, file.size);
      const parts: Uint8Array<ArrayBuffer>[] = [];

      while (remaining > 0 && chunkIdx < ordered.length) {
        const cur = ordered[chunkIdx];
        const available = cur.byteLength - chunkOffset;
        const take = Math.min(remaining, available);
        parts.push(cur.slice(chunkOffset, chunkOffset + take));
        chunkOffset += take;
        remaining -= take;
        if (chunkOffset >= cur.byteLength) {
          chunkIdx++;
          chunkOffset = 0;
        }
      }

      result.push({
        name: sanitizeFileName(file.name),
        size: file.size,
        type: mime,
        parts,
      });
    }

    return result;
  }
}
