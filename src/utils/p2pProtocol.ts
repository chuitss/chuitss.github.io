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
  | 'completed'
  | 'declined'
  | 'error'
  | 'cancelled';

export interface ReceivedFileResult {
  name: string;
  size: number;
  type: string;
  url: string;
}

export type ControlFrame =
  | { kind: 'file-start'; fileIndex: number; name: string; size: number; mime: string }
  | { kind: 'file-end'; fileIndex: number }
  | { kind: 'transfer-complete' };

export const CHUNK_SIZE_BYTES = 64 * 1024; // 64 KB chunks for smooth RTCDataChannel streaming
export const RELAY_CHUNK_SIZE_BYTES = 6 * 1024; // 6 KB binary -> ~8 KB base64 JSON for public MQTT brokers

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

export function buildConnectUrl(
  originHref: string,
  shortCode: string
): string {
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

export class IncomingFileAssembler {
  private activeFileMeta: {
    fileIndex: number;
    name: string;
    size: number;
    mime: string;
  } | null = null;
  private activeParts: Uint8Array[] = [];
  private receivedBytesTotal = 0;
  public readonly expectedTotalBytes: number;
  public readonly completedFiles: Array<{
    name: string;
    size: number;
    type: string;
    parts: Uint8Array[];
  }> = [];

  constructor(expectedTotalBytes: number) {
    this.expectedTotalBytes = expectedTotalBytes;
  }

  handleControlFrame(frame: ControlFrame): boolean {
    if (frame.kind === 'file-start') {
      this.activeFileMeta = {
        fileIndex: frame.fileIndex,
        name: frame.name,
        size: frame.size,
        mime: frame.mime || 'application/octet-stream',
      };
      this.activeParts = [];
      return false;
    }

    if (frame.kind === 'file-end') {
      if (this.activeFileMeta) {
        this.completedFiles.push({
          name: this.activeFileMeta.name,
          size: this.activeFileMeta.size,
          type: this.activeFileMeta.mime,
          parts: this.activeParts,
        });
        this.activeFileMeta = null;
        this.activeParts = [];
      }
      return false;
    }

    if (frame.kind === 'transfer-complete') {
      return true;
    }

    return false;
  }

  pushBinaryChunk(chunk: ArrayBuffer): number {
    const view = new Uint8Array(chunk);
    this.activeParts.push(view);
    this.receivedBytesTotal += view.byteLength;
    return this.receivedBytesTotal;
  }

  get bytesReceived(): number {
    return this.receivedBytesTotal;
  }
}

/**
 * Order- and duplicate-safe indexed chunk accumulator for MQTT relay transfers.
 * Stores raw indexed chunks and splits the reassembled byte stream cleanly
 * across one or more FileDescriptor boundaries (including zero-byte files).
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

  /** Returns true when stored as a new chunk; false if duplicate or out of bounds. */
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
    return this.chunks.size >= this.totalChunks;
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
        name: file.name,
        size: file.size,
        type: mime,
        parts,
      });
    }

    return result;
  }
}
