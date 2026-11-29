'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Send,
  Trash2,
  ImagePlus,
  RefreshCw,
  Loader2,
  Users,
  Bot,
  Globe,
  Radio,
  Sparkles,
  Flame,
  Info,
  ExternalLink,
  X,
  Megaphone,
} from 'lucide-react';
import { adminApi } from '../../lib/api';
import { useToast } from '../../context/ToastContext';

const ALLOWED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp'];
const MAX_COMPRESSED_BYTES = 580 * 1024; // <= 580KB

const TYPE_OPTIONS = [
  { id: 'broadcast', label: 'Рассылка', Icon: Radio, cls: 'bg-sky-500/15 text-sky-300 border-sky-500/30' },
  { id: 'promo', label: 'Промо', Icon: Sparkles, cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30' },
  { id: 'flash_sale', label: 'Flash Sale', Icon: Flame, cls: 'bg-rose-500/15 text-rose-300 border-rose-500/30' },
];

const CHANNEL_OPTIONS = [
  { id: 'both', label: 'Сайт + Бот', desc: 'Уведомление на сайте и рассылка в Telegram', Icon: Megaphone },
  { id: 'web', label: 'Только на сайт', desc: 'Колокольчик и лента на сайте', Icon: Globe },
  { id: 'bot', label: 'Только в Telegram-бот', desc: 'Прямые сообщения в бот', Icon: Bot },
];

const TARGET_OPTIONS = [
  { id: 'all', label: 'Все пользователи', desc: 'Всем зарегистрированным и гостям' },
  { id: 'buyers', label: 'Только покупатели', desc: 'Пользователям, имеющим завершённые заказы' },
];

function estimateDataUrlBytes(dataUrl) {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return dataUrl.length;
  const b64 = dataUrl.slice(commaIdx + 1);
  return Math.ceil((b64.length * 3) / 4);
}

async function compressImageToDataUrl(file) {
  if (!file) throw new Error('Файл не выбран');
  const mime = (file.type || '').toLowerCase();
  if (!ALLOWED_IMAGE_TYPES.includes(mime)) {
    throw new Error('Поддерживаются только PNG, JPEG или WEBP изображения');
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Не удалось прочитать изображение'));
      el.src = objectUrl;
    });

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas не поддерживается браузером');

    const maxDims = [1400, 1080, 820, 640];
    const qualities = [0.85, 0.72, 0.58, 0.45];

    for (const maxDim of maxDims) {
      const ratio = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
      const w = Math.max(1, Math.round(img.width * ratio));
      const h = Math.max(1, Math.round(img.height * ratio));
      canvas.width = w;
      canvas.height = h;
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);

      if (mime === 'image/png' && maxDim === 1400) {
        const pngUrl = canvas.toDataURL('image/png');
        if (estimateDataUrlBytes(pngUrl) <= MAX_COMPRESSED_BYTES) {
          return pngUrl;
        }
      }

      const targetMime = mime === 'image/webp' ? 'image/webp' : 'image/jpeg';
      for (const q of qualities) {
        const out = canvas.toDataURL(targetMime, q);
        if (estimateDataUrlBytes(out) <= MAX_COMPRESSED_BYTES) {
          return out;
        }
      }
    }

    throw new Error('Изображение слишком тяжёлое даже после сжатия (макс. 580KB)');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function isSafeLinkUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;

  // Запрещаем пробелы, переводы строк и опасные для разметки символы
  if (/[\s<>"']/.test(trimmed)) return false;

  // Разрешаем только относительные пути (начинающиеся с /, но не // или /\)
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
      return false;
    }
    return true;
  }

  // Разрешаем только протоколы http и https
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch (_) {
    return false;
  }
}

function formatDate(dateStr) {
  if (!dateStr) return '—';
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const INITIAL_FORM = {
  channel: 'both',
  target: 'all',
  type: 'broadcast',
  title: '',
  message: '',
  linkLabel: '',
  linkUrl: '',
};

export default function AdminBroadcasts() {
  const toast = useToast();

  const [form, setForm] = useState(INITIAL_FORM);
  const [imageDataUrl, setImageDataUrl] = useState(null);
  const [imageSizeKb, setImageSizeKb] = useState(0);
  const [compressing, setCompressing] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // Список истории
  const [notifications, setNotifications] = useState([]);
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [deletingId, setDeletingId] = useState(null);

  // Просмотр фото в модалке
  const [lightboxSrc, setLightboxSrc] = useState(null);

  const fileInputRef = useRef(null);

  const loadHistory = useCallback(async () => {
    try {
      setLoadingHistory(true);
      const res = await adminApi.getNotifications({ limit: 100 });
      const list = Array.isArray(res?.notifications)
        ? res.notifications
        : Array.isArray(res)
        ? res
        : [];
      setNotifications(list);
    } catch (err) {
      toast.error(err.message || 'Ошибка загрузки истории рассылок');
    } finally {
      setLoadingHistory(false);
    }
  }, [toast]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  const handleImageSelect = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    try {
      setCompressing(true);
      const dataUrl = await compressImageToDataUrl(file);
      const bytes = estimateDataUrlBytes(dataUrl);
      setImageDataUrl(dataUrl);
      setImageSizeKb(Math.round(bytes / 1024));
      toast.success(`Изображение готово (${Math.round(bytes / 1024)} KB)`);
    } catch (err) {
      toast.error(err.message || 'Ошибка обработки изображения');
      if (fileInputRef.current) fileInputRef.current.value = '';
    } finally {
      setCompressing(false);
    }
  };

  const handleRemoveImage = () => {
    setImageDataUrl(null);
    setImageSizeKb(0);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleSubmit = async (e) => {
    e.preventDefault();

    const titleTrimmed = form.title.trim();
    const messageTrimmed = form.message.trim();
    const linkUrlTrimmed = form.linkUrl.trim();
    const linkLabelTrimmed = form.linkLabel.trim();

    if (!messageTrimmed) {
      toast.error('Введите текст рассылки');
      return;
    }

    if (titleTrimmed.length > 140) {
      toast.error('Заголовок не должен превышать 140 символов');
      return;
    }

    if (messageTrimmed.length > 2000) {
      toast.error('Текст не должен превышать 2000 символов');
      return;
    }

    if (linkUrlTrimmed && !isSafeLinkUrl(linkUrlTrimmed)) {
      toast.error('Небезопасная ссылка. Разрешены только /относительные пути или http://, https://');
      return;
    }

    const payload = {
      channel: form.channel,
      target: form.target,
      type: form.type,
      title: titleTrimmed || undefined,
      message: messageTrimmed,
      linkLabel: linkLabelTrimmed || undefined,
      linkUrl: linkUrlTrimmed || undefined,
      imageDataUrl: imageDataUrl || undefined,
    };

    try {
      setSubmitting(true);
      const res = await adminApi.sendBroadcast(payload);
      toast.success(res?.message || 'Рассылка успешно запущена!');

      // Сброс формы
      setForm(INITIAL_FORM);
      handleRemoveImage();

      // Обновляем список
      await loadHistory();
    } catch (err) {
      toast.error(err.message || 'Ошибка запуска рассылки');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (id) => {
    if (!window.confirm('Вы действительно хотите удалить это уведомление?')) {
      return;
    }

    try {
      setDeletingId(id);
      await adminApi.deleteNotification(id);
      toast.success('Уведомление удалено');
      setNotifications((prev) => prev.filter((n) => String(n._id || n.id) !== String(id)));
    } catch (err) {
      toast.error(err.message || 'Не удалось удалить уведомление');
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Заголовок страницы */}
      <div>
        <h2 className="text-lg font-bold text-white flex items-center gap-2">
          <Megaphone className="h-5 w-5 text-brand" />
          <span>Рассылки и уведомления</span>
        </h2>
        <p className="text-xs text-slate-400">
          Создание широковещательных рассылок на сайт и в Telegram-бот, сегментация по покупателям и история отправки.
        </p>
      </div>

      {/* Форма создания рассылки */}
      <div className="rounded-2xl bg-dark-card border border-dark-border p-5 shadow-lg">
        <h3 className="text-sm font-bold text-white mb-4 flex items-center gap-2">
          <Send className="h-4 w-4 text-brand" />
          <span>Новая рассылка</span>
        </h3>

        <form onSubmit={handleSubmit} className="space-y-5">
          {/* Канал отправки */}
          <div>
            <label className="block text-xs font-semibold text-slate-300 mb-2">Канал отправки</label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              {CHANNEL_OPTIONS.map(({ id, label, desc, Icon }) => {
                const active = form.channel === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setForm((prev) => ({ ...prev, channel: id }))}
                    className={`flex flex-col text-left rounded-xl border p-3 transition-all ${
                      active
                        ? 'bg-brand/10 border-brand text-white shadow-sm'
                        : 'bg-dark-surface/60 border-dark-border text-slate-400 hover:border-slate-500 hover:text-slate-200'
                    }`}
                  >
                    <span className="flex items-center gap-2 font-bold text-xs">
                      <Icon className={`h-4 w-4 ${active ? 'text-brand' : 'text-slate-400'}`} />
                      <span>{label}</span>
                    </span>
                    <span className="text-[11px] text-slate-400 mt-1 leading-snug">{desc}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Аудитория и Тип */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Аудитория */}
            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-2">Аудитория</label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {TARGET_OPTIONS.map(({ id, label, desc }) => {
                  const active = form.target === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setForm((prev) => ({ ...prev, target: id }))}
                      className={`flex flex-col text-left rounded-xl border p-2.5 transition-all ${
                        active
                          ? 'bg-brand/10 border-brand text-white'
                          : 'bg-dark-surface/60 border-dark-border text-slate-400 hover:border-slate-500 hover:text-slate-200'
                      }`}
                    >
                      <span className="font-bold text-xs">{label}</span>
                      <span className="text-[10px] text-slate-400 mt-0.5 leading-snug">{desc}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Тип уведомления */}
            <div>
              <label className="block text-xs font-semibold text-slate-300 mb-2">Тип уведомления</label>
              <div className="grid grid-cols-3 gap-2">
                {TYPE_OPTIONS.map(({ id, label, Icon, cls }) => {
                  const active = form.type === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setForm((prev) => ({ ...prev, type: id }))}
                      className={`flex items-center justify-center gap-1.5 rounded-xl border py-2.5 px-2 text-xs font-bold transition-all ${
                        active
                          ? 'bg-brand/15 border-brand/50 text-orange-100 shadow-sm font-semibold'
                          : 'bg-dark-surface/60 border-dark-border text-slate-300 hover:border-slate-500 hover:text-white'
                      }`}
                    >
                      <Icon className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">{label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Заголовок */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-semibold text-slate-300">Заголовок (необязательно)</label>
              <span className="text-[10px] font-mono text-slate-500">{form.title.length}/140</span>
            </div>
            <input
              type="text"
              maxLength={140}
              value={form.title}
              onChange={(e) => setForm((prev) => ({ ...prev, title: e.target.value }))}
              placeholder="Например: ⚡ Грандиозная распродажа ключей Steam"
              className="w-full rounded-xl bg-dark-input border border-dark-border px-3.5 py-2.5 text-xs text-white placeholder-slate-500 focus:border-brand focus:outline-none"
            />
          </div>

          {/* Текст рассылки */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-semibold text-slate-300">
                Текст рассылки <span className="text-rose-400">*</span>
              </label>
              <span className="text-[10px] font-mono text-slate-500">{form.message.length}/2000</span>
            </div>
            <textarea
              rows={4}
              maxLength={2000}
              required
              value={form.message}
              onChange={(e) => setForm((prev) => ({ ...prev, message: e.target.value }))}
              placeholder="Введите текст сообщения для пользователей сайта и подписчиков Telegram-бота..."
              className="w-full rounded-xl bg-dark-input border border-dark-border p-3.5 text-xs text-white placeholder-slate-500 focus:border-brand focus:outline-none"
            />
          </div>

          {/* Кнопка-ссылка (необязательно) */}
          <div className="rounded-xl border border-dark-border/80 bg-dark-surface/30 p-3.5 space-y-3">
            <span className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
              <ExternalLink className="h-3.5 w-3.5 text-brand" />
              <span>Кнопка-ссылка (необязательно)</span>
            </span>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">Текст кнопки</label>
                <input
                  type="text"
                  value={form.linkLabel}
                  onChange={(e) => setForm((prev) => ({ ...prev, linkLabel: e.target.value }))}
                  placeholder="Например: Перейти в каталог"
                  className="w-full rounded-xl bg-dark-input border border-dark-border px-3 py-2 text-xs text-white placeholder-slate-500 focus:border-brand focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-[11px] text-slate-400 mb-1">URL ( /относительный или https:// )</label>
                <input
                  type="text"
                  value={form.linkUrl}
                  onChange={(e) => setForm((prev) => ({ ...prev, linkUrl: e.target.value }))}
                  placeholder="Например: /topup или https://t.me/channel"
                  className="w-full rounded-xl bg-dark-input border border-dark-border px-3 py-2 text-xs text-white placeholder-slate-500 focus:border-brand focus:outline-none font-mono"
                />
              </div>
            </div>
          </div>

          {/* Прикрепление изображения (сжатие на canvas до <= 580KB) */}
          <div className="space-y-2.5">
            <label className="block text-xs font-semibold text-slate-300">
              Изображение баннера (PNG, JPEG, WEBP — автосжатие на canvas ≤ 580KB)
            </label>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={handleImageSelect}
              className="hidden"
            />

            {!imageDataUrl ? (
              <button
                type="button"
                disabled={compressing}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-2 rounded-xl bg-dark-surface border border-dashed border-dark-border px-4 py-2.5 text-xs font-semibold text-slate-300 hover:border-brand/60 hover:text-white transition-all disabled:opacity-50"
              >
                {compressing ? (
                  <Loader2 className="h-4 w-4 animate-spin text-brand" />
                ) : (
                  <ImagePlus className="h-4 w-4 text-brand" />
                )}
                <span>{compressing ? 'Сжатие изображения...' : 'Выбрать и сжать изображение'}</span>
              </button>
            ) : (
              <div className="flex flex-wrap items-center gap-4 rounded-xl border border-dark-border bg-dark-surface/40 p-3">
                <img
                  src={imageDataUrl}
                  alt="Предпросмотр"
                  onClick={() => setLightboxSrc(imageDataUrl)}
                  className="h-20 w-36 rounded-lg border border-dark-border object-cover cursor-zoom-in"
                />
                <div className="space-y-1">
                  <div className="text-xs font-semibold text-emerald-400">
                    ✓ Изображение готово к рассылке
                  </div>
                  <div className="text-[11px] text-slate-400 font-mono">
                    Размер: {imageSizeKb} KB (порог: ≤ 580KB)
                  </div>
                  <button
                    type="button"
                    onClick={handleRemoveImage}
                    className="inline-flex items-center gap-1 text-[11px] text-rose-400 hover:underline pt-1"
                  >
                    <X className="h-3 w-3" />
                    <span>Удалить изображение</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Кнопка отправки */}
          <div className="pt-2 flex justify-end">
            <button
              type="submit"
              disabled={submitting || compressing}
              className="inline-flex items-center gap-2 rounded-xl bg-brand px-6 py-2.5 text-xs font-bold text-white hover:bg-brand-hover disabled:opacity-50 btn-primary-glow transition-all"
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Send className="h-4 w-4" />
              )}
              <span>{submitting ? 'Запуск рассылки...' : 'Запустить рассылку'}</span>
            </button>
          </div>
        </form>
      </div>

      {/* История рассылок */}
      <div className="rounded-2xl bg-dark-card border border-dark-border p-5 shadow-lg space-y-4">
        <div className="flex items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <Radio className="h-4 w-4 text-brand" />
              <span>История рассылок</span>
              <span className="rounded-full bg-dark-surface px-2 py-0.5 text-xs text-slate-400 font-mono">
                {notifications.length}
              </span>
            </h3>
            <p className="text-[11px] text-slate-400">
              Статусы доставки в Telegram, статистика прочтений на сайте и удаление
            </p>
          </div>
          <button
            type="button"
            disabled={loadingHistory}
            onClick={loadHistory}
            title="Обновить историю"
            className="rounded-xl border border-dark-border bg-dark-surface p-2 text-slate-300 hover:text-white hover:border-slate-500 disabled:opacity-50 transition-colors"
          >
            <RefreshCw className={`h-4 w-4 ${loadingHistory ? 'animate-spin text-brand' : ''}`} />
          </button>
        </div>

        {loadingHistory ? (
          <div className="py-12 flex justify-center">
            <Loader2 className="h-6 w-6 animate-spin text-brand" />
          </div>
        ) : notifications.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-dark-border p-8 text-center text-xs text-slate-400">
            История рассылок пуста. Создайте первую рассылку выше.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-dark-border text-[11px] font-semibold text-slate-400">
                  <th className="pb-3 pr-4">Дата</th>
                  <th className="pb-3 pr-4">Канал / Аудитория</th>
                  <th className="pb-3 pr-4">Тип</th>
                  <th className="pb-3 pr-4">Содержание</th>
                  <th className="pb-3 pr-4">Статистика</th>
                  <th className="pb-3 text-right">Действия</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-dark-border/60">
                {notifications.map((item) => {
                  const id = String(item._id || item.id);
                  const isDeleting = deletingId === id;
                  const typeCfg =
                    TYPE_OPTIONS.find((t) => t.id === item.type) || {
                      label: item.type === 'system' ? 'Система' : item.type || 'Рассылка',
                      cls: 'bg-slate-500/15 text-slate-300 border-slate-500/30',
                    };
                  const hasImg = item.hasImage || Boolean(item.imageUrl);
                  const imgUrl = item.imageUrl || (hasImg ? `/api/v1/notifications/${id}/image` : null);

                  return (
                    <tr key={id} className="hover:bg-dark-surface/40 transition-colors">
                      {/* Дата */}
                      <td className="py-3.5 pr-4 whitespace-nowrap font-mono text-[11px] text-slate-400">
                        {formatDate(item.createdAt)}
                      </td>

                      {/* Канал и Аудитория */}
                      <td className="py-3.5 pr-4 whitespace-nowrap">
                        <div className="flex flex-col gap-1 items-start">
                          <span className="inline-flex items-center gap-1 rounded-md bg-dark-surface border border-dark-border px-2 py-0.5 text-[10px] font-bold text-slate-200">
                            {item.channel === 'bot' ? (
                              <>
                                <Bot className="h-3 w-3 text-sky-400" />
                                <span>Бот</span>
                              </>
                            ) : item.channel === 'web' ? (
                              <>
                                <Globe className="h-3 w-3 text-emerald-400" />
                                <span>Сайт</span>
                              </>
                            ) : (
                              <>
                                <Megaphone className="h-3 w-3 text-brand" />
                                <span>Сайт + Бот</span>
                              </>
                            )}
                          </span>
                          <span className="text-[10px] text-slate-400 flex items-center gap-1">
                            <Users className="h-2.5 w-2.5 text-slate-500" />
                            <span>{item.target === 'buyers' ? 'Покупатели' : 'Все'}</span>
                          </span>
                        </div>
                      </td>

                      {/* Тип */}
                      <td className="py-3.5 pr-4 whitespace-nowrap">
                        <span className={`inline-block rounded-lg border px-2 py-0.5 text-[10px] font-bold ${typeCfg.cls}`}>
                          {typeCfg.label}
                        </span>
                      </td>

                      {/* Содержание */}
                      <td className="py-3.5 pr-4 min-w-[220px] max-w-[340px]">
                        <div className="space-y-1">
                          {item.title && (
                            <div className="font-bold text-white truncate text-xs">{item.title}</div>
                          )}
                          <div className="text-slate-300 text-[11px] line-clamp-2 leading-relaxed">
                            {item.message}
                          </div>
                          <div className="flex items-center gap-2 pt-0.5">
                            {imgUrl && (
                              <button
                                type="button"
                                onClick={() => setLightboxSrc(imgUrl)}
                                className="inline-flex items-center gap-1 text-[10px] text-brand hover:underline font-semibold"
                              >
                                <span>🖼 Картинка</span>
                              </button>
                            )}
                            {(() => {
                              const safeUrl = isSafeLinkUrl(item.linkUrl) ? item.linkUrl.trim() : null;
                              if (!safeUrl) return null;
                              return (
                                <a
                                  href={safeUrl}
                                  target={safeUrl.startsWith('/') ? undefined : '_blank'}
                                  rel={safeUrl.startsWith('/') ? undefined : 'noopener noreferrer'}
                                  className="inline-flex items-center gap-0.5 text-[10px] text-sky-400 hover:underline"
                                >
                                  <span>🔗 {item.linkLabel || 'Ссылка'}</span>
                                </a>
                              );
                            })()}
                          </div>
                        </div>
                      </td>

                      {/* Статистика */}
                      <td className="py-3.5 pr-4 whitespace-nowrap">
                        <div className="space-y-1 font-mono text-[11px]">
                          {item.channel !== 'bot' && (
                            <div className="text-slate-300">
                              👁 Прочтений: <b className="text-white">{item.readCount ?? item.readBy?.length ?? 0}</b>
                            </div>
                          )}
                          {item.channel !== 'web' && item.stats && (
                            <div className="text-[10px] text-slate-400">
                              Бот: <span className="text-emerald-400 font-bold">{item.stats.sent ?? 0}</span> отпр.
                              {item.stats.failed > 0 && (
                                <span className="text-rose-400 ml-1">/ {item.stats.failed} сбоев</span>
                              )}
                            </div>
                          )}
                        </div>
                      </td>

                      {/* Действия */}
                      <td className="py-3.5 text-right whitespace-nowrap">
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => handleDelete(id)}
                          title="Удалить уведомление"
                          className="rounded-xl border border-dark-border bg-dark-surface p-2 text-rose-400 hover:bg-rose-500/10 hover:border-rose-500/40 disabled:opacity-50 transition-colors"
                        >
                          {isDeleting ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <Trash2 className="h-4 w-4" />
                          )}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Модалка просмотра фото */}
      {lightboxSrc && (
        <div
          className="fixed inset-0 z-[120] flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm"
          onClick={() => setLightboxSrc(null)}
        >
          <button
            type="button"
            onClick={() => setLightboxSrc(null)}
            className="absolute top-4 right-4 rounded-full bg-dark-card border border-dark-border p-2 text-white hover:bg-dark-surface"
            aria-label="Закрыть фото"
          >
            <X className="h-5 w-5" />
          </button>
          <img
            src={lightboxSrc}
            alt="Увеличенное изображение"
            className="max-h-[88vh] max-w-[92vw] rounded-2xl object-contain shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  );
}
