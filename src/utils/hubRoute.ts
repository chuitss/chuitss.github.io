export type HubTab = 'games' | 'p2p' | 'qr';
type BuiltInGameId = 'tanks-in-maze' | 'pong';

export interface RouteState {
  tab: HubTab;
  builtInGame: BuiltInGameId | null;
}

export function resolveHubRoute(hash: string, search: string): RouteState {
  const rawHash = hash.replace(/^#/, '').split('?')[0].toLowerCase();
  if (rawHash === 'game/pong') {
    return { tab: 'games', builtInGame: 'pong' };
  }
  if (rawHash === 'game/tanks-in-maze') {
    return { tab: 'games', builtInGame: 'tanks-in-maze' };
  }
  if (rawHash === 'qr') {
    return { tab: 'qr', builtInGame: null };
  }
  if (rawHash === 'p2p' || (!rawHash && new URLSearchParams(search).has('connect'))) {
    return { tab: 'p2p', builtInGame: null };
  }
  return { tab: 'games', builtInGame: null };
}
