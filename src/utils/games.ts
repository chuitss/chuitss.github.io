export interface GameItem {
  id: string;
  title: string;
  url: string;
  genre: string;
  description: string;
  openMode: 'embed' | 'tab';
  isBuiltIn?: boolean;
  createdAt: number;
}

// Добавляйте свои игры сюда прямо в коде, чтобы они сразу отображались у всех посетителей:
// {
//   id: 'my-game',
//   title: 'Название игры',
//   url: 'https://username.github.io/my-game/',
//   genre: 'Аркада',
//   description: 'Краткое описание',
//   openMode: 'embed',
//   createdAt: 1760000000000,
// }
export const DEFAULT_GAMES: GameItem[] = [
  {
    id: 'astromine',
    title: 'AstroMine',
    url: '/astromine/',
    genre: 'Приключения',
    description: 'Исследуйте пещеры, прокладывайте тоннели и вывозите руду. Можно одному или командой до четырёх шахтёров.',
    openMode: 'tab',
    createdAt: 1765622400000,
  },
  {
    id: 'tanks-in-maze',
    title: 'Танки в лабиринте',
    url: 'https://tanki-v-labirinte.ai.studio/',
    genre: 'Аркада',
    description: 'Танковая арена с рикошетами в лабиринте.',
    openMode: 'tab',
    createdAt: 1765929600000,
  },
  {
    id: 'pong',
    title: 'Pong',
    url: './#game/pong',
    genre: 'Аркада',
    description: 'Классический пинг-понг на двоих: на одной клавиатуре или онлайн по коду комнаты.',
    openMode: 'embed',
    isBuiltIn: true,
    createdAt: 1797638400000,
  },
];

export function normalizeGameUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('/')
  ) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

export function isValidGameUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('./') || trimmed.startsWith('/')) {
    return trimmed.length > 2 && !trimmed.includes(' ');
  }
  const normalized = normalizeGameUrl(trimmed);
  try {
    const parsed = new URL(normalized);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname.includes('.')
    );
  } catch {
    return false;
  }
}

export function validateGameInput(input: {
  title: string;
  url: string;
}): { valid: boolean; errors: { title?: string; url?: string } } {
  const errors: { title?: string; url?: string } = {};
  if (!input.title.trim()) {
    errors.title = 'Введите название игры';
  } else if (input.title.trim().length > 60) {
    errors.title = 'Название не должно превышать 60 символов';
  }

  if (!input.url.trim()) {
    errors.url = 'Укажите URL-адрес игры';
  } else if (!isValidGameUrl(input.url)) {
    errors.url = 'Введите корректный URL (например, https://example.com/game)';
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
  };
}

export function filterGames(
  games: GameItem[],
  query: string,
  genre: string
): GameItem[] {
  const q = query.trim().toLowerCase();
  return games.filter((g) => {
    const matchesGenre = !genre || genre === 'Все' || g.genre === genre;
    const matchesQuery =
      !q ||
      g.title.toLowerCase().includes(q) ||
      g.description.toLowerCase().includes(q) ||
      g.genre.toLowerCase().includes(q) ||
      g.url.toLowerCase().includes(q);
    return matchesGenre && matchesQuery;
  });
}

export function extractDomainLabel(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('./#game/') || trimmed.startsWith('#game/')) {
    return 'Встроенная';
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return 'На этом сайте';
  if (trimmed.startsWith('./') || trimmed.startsWith('/')) {
    return 'Локальный файл';
  }
  try {
    const u = new URL(normalizeGameUrl(trimmed));
    return u.hostname.replace(/^www\./, '');
  } catch {
    return trimmed;
  }
}

export function parseGamesImport(
  jsonText: string
): { ok: true; games: GameItem[] } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(jsonText);
    if (!Array.isArray(parsed)) {
      return { ok: false, error: 'Файл должен содержать JSON-массив игр' };
    }
    const validGames: GameItem[] = [];
    for (const item of parsed) {
      if (
        item &&
        typeof item === 'object' &&
        typeof item.title === 'string' &&
        typeof item.url === 'string' &&
        isValidGameUrl(item.url)
      ) {
        validGames.push({
          id:
            typeof item.id === 'string' && item.id.trim()
              ? item.id
              : `game-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          title: item.title.trim().slice(0, 60),
          url: normalizeGameUrl(item.url),
          genre:
            typeof item.genre === 'string' && item.genre.trim()
              ? item.genre.trim().slice(0, 24)
              : 'Веб-игра',
          description:
            typeof item.description === 'string'
              ? item.description.trim().slice(0, 180)
              : '',
          openMode: item.openMode === 'tab' ? 'tab' : 'embed',
          createdAt:
            typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
        });
      }
    }
    if (validGames.length === 0) {
      return { ok: false, error: 'Не найдено ни одной корректной записи игры' };
    }
    return { ok: true, games: validGames };
  } catch {
    return { ok: false, error: 'Некорректный JSON-файл' };
  }
}
