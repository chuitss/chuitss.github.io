import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { GameItem, normalizeGameUrl, validateGameInput } from '../utils/games';

interface GameModalProps {
  open: boolean;
  editingGame: GameItem | null;
  onClose: () => void;
  onSave: (data: Omit<GameItem, 'id' | 'createdAt'>, existingId?: string) => void;
}

const SUGGESTED_GENRES = ['Аркада', 'Экшен', 'Головоломка', 'Стратегия', 'Платформер', 'Веб-игра'];

export const GameModal: React.FC<GameModalProps> = ({
  open,
  editingGame,
  onClose,
  onSave,
}) => {
  const [title, setTitle] = useState('');
  const [url, setUrl] = useState('');
  const [genre, setGenre] = useState('Аркада');
  const [description, setDescription] = useState('');
  const [openMode, setOpenMode] = useState<'embed' | 'tab'>('embed');
  const [errors, setErrors] = useState<{ title?: string; url?: string }>({});

  useEffect(() => {
    if (!open) return;
    if (editingGame) {
      setTitle(editingGame.title);
      setUrl(editingGame.url);
      setGenre(editingGame.genre);
      setDescription(editingGame.description);
      setOpenMode(editingGame.openMode);
    } else {
      setTitle('');
      setUrl('');
      setGenre('Аркада');
      setDescription('');
      setOpenMode('embed');
    }
    setErrors({});
  }, [open, editingGame]);

  if (!open) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const result = validateGameInput({ title, url });
    if (!result.valid) {
      setErrors(result.errors);
      return;
    }

    onSave(
      {
        title: title.trim(),
        url: normalizeGameUrl(url),
        genre: genre.trim() || 'Веб-игра',
        description: description.trim(),
        openMode,
      },
      editingGame?.id
    );
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="game-modal-title"
    >
      <div className="w-full max-w-lg rounded-xl border border-white/[0.1] bg-[#12151C] p-6">
        <div className="mb-5 flex items-center justify-between">
          <h2 id="game-modal-title" className="text-lg font-semibold text-[#F8FAFC]">
            {editingGame ? 'Редактировать игру' : 'Добавить веб-игру'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Закрыть окно"
            className="flex h-9 w-9 items-center justify-center rounded-lg text-[#94A3B8] transition-colors hover:bg-white/[0.06] hover:text-white focus-visible:outline-2 focus-visible:outline-[#4F7DF3]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4" noValidate>
          <div>
            <label htmlFor="game-title" className="mb-1.5 block text-sm font-medium text-[#E2E8F0]">
              Название игры
            </label>
            <input
              id="game-title"
              type="text"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                if (errors.title) setErrors((prev) => ({ ...prev, title: undefined }));
              }}
              placeholder="Например, Космический шутер"
              className="w-full rounded-lg border border-white/[0.1] bg-[#090A0F] px-3.5 py-2.5 text-sm text-[#F8FAFC] placeholder:text-[#64748B] focus:border-[#4F7DF3] focus:outline-none"
            />
            {errors.title && (
              <p className="mt-1.5 text-xs text-rose-400" role="alert">
                {errors.title}
              </p>
            )}
          </div>

          <div>
            <label htmlFor="game-url" className="mb-1.5 block text-sm font-medium text-[#E2E8F0]">
              URL-адрес игры
            </label>
            <input
              id="game-url"
              type="url"
              value={url}
              onChange={(e) => {
                setUrl(e.target.value);
                if (errors.url) setErrors((prev) => ({ ...prev, url: undefined }));
              }}
              placeholder="https://username.github.io/my-game/"
              className="w-full rounded-lg border border-white/[0.1] bg-[#090A0F] px-3.5 py-2.5 font-mono text-sm text-[#F8FAFC] placeholder:text-[#64748B] focus:border-[#4F7DF3] focus:outline-none"
            />
            {errors.url && (
              <p className="mt-1.5 text-xs text-rose-400" role="alert">
                {errors.url}
              </p>
            )}
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="game-genre" className="mb-1.5 block text-sm font-medium text-[#E2E8F0]">
                Жанр
              </label>
              <input
                id="game-genre"
                list="genre-suggestions"
                value={genre}
                onChange={(e) => setGenre(e.target.value)}
                className="w-full rounded-lg border border-white/[0.1] bg-[#090A0F] px-3.5 py-2.5 text-sm text-[#F8FAFC] focus:border-[#4F7DF3] focus:outline-none"
              />
              <datalist id="genre-suggestions">
                {SUGGESTED_GENRES.map((g) => (
                  <option key={g} value={g} />
                ))}
              </datalist>
            </div>

            <div>
              <label htmlFor="game-open-mode" className="mb-1.5 block text-sm font-medium text-[#E2E8F0]">
                Способ запуска
              </label>
              <select
                id="game-open-mode"
                value={openMode}
                onChange={(e) => setOpenMode(e.target.value === 'tab' ? 'tab' : 'embed')}
                className="w-full rounded-lg border border-white/[0.1] bg-[#090A0F] px-3.5 py-2.5 text-sm text-[#F8FAFC] focus:border-[#4F7DF3] focus:outline-none"
              >
                <option value="embed">Встроенный плеер (iframe)</option>
                <option value="tab">Открывать в новой вкладке</option>
              </select>
            </div>
          </div>

          <div>
            <label htmlFor="game-desc" className="mb-1.5 block text-sm font-medium text-[#E2E8F0]">
              Краткое описание (необязательно)
            </label>
            <textarea
              id="game-desc"
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Управление, особенности или заметки..."
              className="w-full resize-none rounded-lg border border-white/[0.1] bg-[#090A0F] px-3.5 py-2.5 text-sm text-[#F8FAFC] placeholder:text-[#64748B] focus:border-[#4F7DF3] focus:outline-none"
            />
          </div>

          <div className="flex items-center justify-end gap-3 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-white/[0.1] px-4 py-2 text-sm font-medium text-[#CBD5E1] transition-colors hover:bg-white/[0.05] whitespace-nowrap shrink-0"
            >
              Отмена
            </button>
            <button
              type="submit"
              className="rounded-lg bg-[#4F7DF3] px-5 py-2 text-sm font-semibold text-white transition-colors hover:bg-[#3D6AE0] whitespace-nowrap shrink-0"
            >
              {editingGame ? 'Сохранить' : 'Добавить игру'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
