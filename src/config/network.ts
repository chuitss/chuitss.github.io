// Centralized network configuration for static GitHub Pages (including custom domains),
// optional external WebSocket game server, and optional TURN servers.

export const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  { urls: 'stun:global.stun.twilio.com:3478' },
];

export interface NetworkDiagnostics {
  transport: 'WebSocket' | 'WebRTC' | 'PeerJS' | 'MQTT' | 'BroadcastChannel' | 'None';
  connectionType: 'Direct' | 'Relay' | 'Local' | 'N/A';
  rttMs: number | null;
  avgRttMs: number | null;
  packetLossPct: number | null;
  skippedFrames: number | null;
  sendSpeedBps: number | null;
  recvSpeedBps: number | null;
  bufferedAmountBytes: number | null;
  reconnectCount: number;
  iceState: RTCIceConnectionState | 'N/A';
  transferStatus: string | null;
  chunksSent: number | null;
  chunksAcked: number | null;
  chunksTotal: number | null;
  note?: string | null;
}

export function createEmptyDiagnostics(): NetworkDiagnostics {
  return {
    transport: 'None',
    connectionType: 'N/A',
    rttMs: null,
    avgRttMs: null,
    packetLossPct: null,
    skippedFrames: null,
    sendSpeedBps: null,
    recvSpeedBps: null,
    bufferedAmountBytes: null,
    reconnectCount: 0,
    iceState: 'N/A',
    transferStatus: null,
    chunksSent: null,
    chunksAcked: null,
    chunksTotal: null,
    note: null,
  };
}

export interface NetworkEnvInput {
  wsUrl?: string;
  turnUrls?: string;
  turnUsername?: string;
  turnCredential?: string;
  turnCredentialUrl?: string;
  hostname?: string;
  protocol?: string;
  host?: string;
}

function readViteEnv(): NetworkEnvInput {
  const env = (typeof import.meta !== 'undefined' && (import.meta as { env?: Record<string, string | undefined> }).env) || {};
  const loc = typeof window !== 'undefined' ? window.location : undefined;
  return {
    wsUrl: env.VITE_WS_URL,
    turnUrls: env.VITE_TURN_URLS,
    turnUsername: env.VITE_TURN_USERNAME,
    turnCredential: env.VITE_TURN_CREDENTIAL,
    turnCredentialUrl: env.VITE_TURN_CREDENTIAL_URL,
    hostname: loc?.hostname,
    protocol: loc?.protocol,
    host: loc?.host,
  };
}

/**
 * Validates that a configured WebSocket URL uses ws:// or wss:// and has a host.
 */
export function normalizeWsUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function isLocalDevHostname(hostname: string | undefined): boolean {
  if (!hostname) return false;
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]') return true;
  if (h.endsWith('.local')) return true;
  // AI Studio / Cloud Run preview containers run server.ts alongside Vite
  if (h.endsWith('.run.app') || h.endsWith('.ai.studio') || h.endsWith('.cloudworkstations.dev')) return true;
  // Private RFC1918 LAN IPs during local testing
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

/**
 * Resolves the game WebSocket URL without blindly probing /ws on GitHub Pages
 * or arbitrary custom domains.
 *
 * Priority:
 * 1. Explicit VITE_WS_URL (validated ws:// or wss://)
 * 2. Local dev / AI Studio preview server (${ws|wss}://${host}/ws)
 * 3. null (use static MQTT / WebRTC transport)
 */
export function resolveGameWsUrl(input?: NetworkEnvInput): string | null {
  const cfg = input ?? readViteEnv();
  const explicit = normalizeWsUrl(cfg.wsUrl);
  if (explicit) return explicit;
  if (!cfg.host || !cfg.hostname) return null;
  if (cfg.hostname.toLowerCase().endsWith('.github.io')) return null;
  if (!isLocalDevHostname(cfg.hostname)) return null;
  const wsProto = cfg.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProto}//${cfg.host}/ws`;
}

/**
 * Builds synchronous static ICE servers (STUN + optional env-configured TURN).
 */
export function buildStaticIceServers(input?: NetworkEnvInput): RTCIceServer[] {
  const cfg = input ?? readViteEnv();
  const servers: RTCIceServer[] = DEFAULT_STUN_SERVERS.map((s) => ({ ...s }));
  const rawUrls = (cfg.turnUrls || '')
    .split(',')
    .map((u) => u.trim())
    .filter((u) => /^(turns?:|stuns?:)/i.test(u));

  if (rawUrls.length > 0) {
    const turnEntry: RTCIceServer = { urls: rawUrls };
    if (cfg.turnUsername) turnEntry.username = cfg.turnUsername;
    if (cfg.turnCredential) turnEntry.credential = cfg.turnCredential;
    servers.push(turnEntry);
  }
  return servers;
}

export function getRtcConfiguration(iceServers?: RTCIceServer[]): RTCConfiguration {
  return {
    iceServers: iceServers && iceServers.length > 0 ? iceServers : buildStaticIceServers(),
    iceCandidatePoolSize: 2,
  };
}

let cachedIceServers: { servers: RTCIceServer[]; expiresAt: number } | null = null;
let inflightIceFetch: Promise<RTCIceServer[]> | null = null;
export type TurnLoadStatus = 'none' | 'configured' | 'loaded' | 'error';
let lastTurnLoadStatus: TurnLoadStatus = 'none';

function hasTurnEntry(servers: RTCIceServer[]): boolean {
  return servers.some((s) => {
    const list = Array.isArray(s.urls) ? s.urls : [s.urls];
    return list.some((u) => /^turns?:/i.test(String(u).trim()));
  });
}

export function getTurnStatus(): TurnLoadStatus {
  const cfg = readViteEnv();
  const staticHasTurn = hasTurnEntry(buildStaticIceServers(cfg));
  const hasCredUrl = Boolean(cfg.turnCredentialUrl && /^https?:\/\//i.test(cfg.turnCredentialUrl.trim()));
  if (lastTurnLoadStatus === 'loaded' || staticHasTurn) return 'loaded';
  if (lastTurnLoadStatus === 'error') return 'error';
  if (hasCredUrl) return 'configured';
  return 'none';
}

function isValidIceServer(entry: unknown): entry is RTCIceServer {
  if (!entry || typeof entry !== 'object') return false;
  const obj = entry as Record<string, unknown>;
  const urls = obj.urls;
  const isValidUrl = (u: unknown) => typeof u === 'string' && /^(turns?:|stuns?:)/i.test(u.trim());
  if (typeof urls === 'string') return isValidUrl(urls);
  if (Array.isArray(urls) && urls.length > 0 && urls.every(isValidUrl)) return true;
  return false;
}

function filterBlockedIceUrls(entry: RTCIceServer): RTCIceServer | null {
  const isAllowed = (u: string) => {
    const trimmed = u.trim();
    if (!/^(turns?:|stuns?:)/i.test(trimmed)) return false;
    // Browsers often block UDP/TCP port 53 (DNS), which stalls ICE gathering.
    if (/:53(\?|$)/.test(trimmed)) return false;
    return true;
  };
  if (typeof entry.urls === 'string') {
    return isAllowed(entry.urls) ? { ...entry, urls: entry.urls.trim() } : null;
  }
  const filtered = entry.urls.map((u) => u.trim()).filter(isAllowed);
  if (filtered.length === 0) return null;
  return { ...entry, urls: filtered };
}

/**
 * Parses TURN credential API responses in either:
 * - `{ iceServers: [...], ttlSeconds?: number }` (Cloudflare / custom endpoint)
 * - `[...]` bare RTCIceServer array (Metered Open Relay `/api/v1/turn/credentials`)
 */
export function parseIceServersResponse(json: unknown): {
  servers: RTCIceServer[];
  ttlSeconds: number;
} {
  const defaultTtl = 300;
  let rawList: unknown[] = [];
  let ttlSeconds = defaultTtl;

  if (Array.isArray(json)) {
    rawList = json;
  } else if (json && typeof json === 'object') {
    const obj = json as { iceServers?: unknown; ttlSeconds?: unknown; ttl?: unknown };
    if (Array.isArray(obj.iceServers)) {
      rawList = obj.iceServers;
    }
    const rawTtl = typeof obj.ttlSeconds === 'number' ? obj.ttlSeconds : obj.ttl;
    if (typeof rawTtl === 'number' && Number.isFinite(rawTtl) && rawTtl > 10 && rawTtl <= 3600) {
      ttlSeconds = rawTtl;
    }
  }

  const servers: RTCIceServer[] = [];
  for (const item of rawList) {
    if (!isValidIceServer(item)) continue;
    const cleaned = filterBlockedIceUrls(item);
    if (cleaned) servers.push(cleaned);
  }
  return { servers, ttlSeconds };
}

/**
 * Loads ICE servers including optional ephemeral TURN credentials fetched from
 * VITE_TURN_CREDENTIAL_URL (strict 2.5s timeout, cached 5 minutes, safe STUN fallback).
 */
export async function loadIceServers(): Promise<RTCIceServer[]> {
  const now = Date.now();
  if (cachedIceServers && now < cachedIceServers.expiresAt) {
    return cachedIceServers.servers;
  }

  const base = buildStaticIceServers();
  const cfg = readViteEnv();
  const credUrl = (cfg.turnCredentialUrl || '').trim();
  if (!credUrl || !/^https?:\/\//i.test(credUrl)) {
    return base;
  }

  if (inflightIceFetch) return inflightIceFetch;

  inflightIceFetch = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await fetch(credUrl, {
        method: 'GET',
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });
      if (!res.ok) {
        lastTurnLoadStatus = 'error';
        return base;
      }
      const json: unknown = await res.json();
      const { servers: fetched, ttlSeconds } = parseIceServersResponse(json);
      if (fetched.length === 0) {
        lastTurnLoadStatus = 'error';
        return base;
      }
      const merged = [...base, ...fetched];
      lastTurnLoadStatus = hasTurnEntry(fetched) ? 'loaded' : 'error';
      cachedIceServers = { servers: merged, expiresAt: Date.now() + ttlSeconds * 1000 };
      return merged;
    } catch {
      lastTurnLoadStatus = 'error';
      return base;
    } finally {
      clearTimeout(timer);
      inflightIceFetch = null;
    }
  })();

  return inflightIceFetch;
}

export async function loadRtcConfiguration(): Promise<RTCConfiguration> {
  const iceServers = await loadIceServers();
  return getRtcConfiguration(iceServers);
}

export function isTurnConfigured(): boolean {
  const cfg = readViteEnv();
  return Boolean((cfg.turnUrls && cfg.turnUrls.trim()) || (cfg.turnCredentialUrl && cfg.turnCredentialUrl.trim()));
}

/**
 * Hashes a LAN identifier (such as public IP) so raw IPs are never published in public MQTT topics.
 */
export async function hashLanKey(raw: string): Promise<string> {
  const input = `chuits-lan-v2:${raw.trim().toLowerCase()}`;
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const data = new TextEncoder().encode(input);
      const digest = await crypto.subtle.digest('SHA-256', data);
      const bytes = new Uint8Array(digest);
      let hex = '';
      for (let i = 0; i < 8; i++) {
        hex += bytes[i].toString(16).padStart(2, '0');
      }
      return `lan-${hex}`;
    }
  } catch {
    // Fallback to non-reversible 64-bit style FNV-1a mix below.
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `lan-${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}
