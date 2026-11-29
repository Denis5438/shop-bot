'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import {
  Bell,
  X,
  CheckCheck,
  ExternalLink,
  Loader2,
  BellOff,
  Sparkles,
  Info,
  Flame,
  Radio,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { notificationsApi } from '../lib/api';

const TYPE_CONFIG = {
  broadcast: {
    label: 'Рассылка',
    Icon: Radio,
    cls: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  },
  promo: {
    label: 'Акция',
    Icon: Sparkles,
    cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  },
  flash_sale: {
    label: 'Flash Sale',
    Icon: Flame,
    cls: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  },
  system: {
    label: 'Система',
    Icon: Info,
    cls: 'bg-purple-500/15 text-purple-300 border-purple-500/30',
  },
};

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

function formatNotificationTime(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const isToday = d.toDateString() === now.toDateString();
  const pad = (n) => String(n).padStart(2, '0');
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (isToday) return `Сегодня, ${time}`;
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)} в ${time}`;
}

export default function NotificationBell() {
  const { isAuthenticated } = useAuth();

  const [open, setOpen] = useState(false);
  const [items, setItems] = useState([]);
  const [serverUnreadCount, setServerUnreadCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);

  // Для гостей: хранение прочтений строго в памяти React
  const [guestReadIds, setGuestReadIds] = useState(() => new Set());
  const [guestAllRead, setGuestAllRead] = useState(false);

  // Модальный просмотр фото
  const [previewImage, setPreviewImage] = useState(null);

  const isFetchingRef = useRef(false);
  const bellRef = useRef(null);

  // Закрытие при клике снаружи
  useEffect(() => {
    if (!open) return;
    const handleClickOutside = (e) => {
      if (bellRef.current && !bellRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('touchstart', handleClickOutside, { passive: true });
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('touchstart', handleClickOutside);
    };
  }, [open]);

  const fetchNotifications = useCallback(async (isSilent = true) => {
    if (isFetchingRef.current) return;
    try {
      isFetchingRef.current = true;
      if (!isSilent) setLoading(true);

      const res = await notificationsApi.list();
      const list = Array.isArray(res?.notifications)
        ? res.notifications
        : Array.isArray(res)
        ? res
        : [];
      const unread =
        typeof res?.unreadCount === 'number'
          ? res.unreadCount
          : list.filter((n) => !n.isRead).length;

      setItems(list);
      setServerUnreadCount(unread);
    } catch (_) {
      // Игнорируем фоновые ошибки сети, чтобы не вызывать бесконечных циклов
    } finally {
      isFetchingRef.current = false;
      if (!isSilent) setLoading(false);
    }
  }, []);

  // Опрос каждые 45 секунд и при монтировании
  useEffect(() => {
    fetchNotifications(true);
    const interval = setInterval(() => {
      fetchNotifications(true);
    }, 45000);

    return () => clearInterval(interval);
  }, [fetchNotifications, isAuthenticated]);

  // Загрузка при открытии попапа
  useEffect(() => {
    if (open) {
      fetchNotifications(false);
    }
  }, [open, fetchNotifications]);

  // Сброс гостевого локального состояния при авторизации
  useEffect(() => {
    if (isAuthenticated) {
      setGuestReadIds(new Set());
      setGuestAllRead(false);
    }
  }, [isAuthenticated]);

  // Проверка статуса прочтения элемента
  const isItemRead = useCallback(
    (item) => {
      if (isAuthenticated) {
        return Boolean(item.isRead);
      }
      const id = String(item._id || item.id);
      return guestAllRead || guestReadIds.has(id);
    },
    [isAuthenticated, guestAllRead, guestReadIds]
  );

  // Вычисление количества непрочитанных
  const effectiveUnreadCount = isAuthenticated
    ? serverUnreadCount
    : guestAllRead
    ? 0
    : items.filter((item) => !isItemRead(item)).length;

  // Отметить всё прочитанным
  const handleMarkAllRead = async () => {
    if (markingAll) return;
    try {
      setMarkingAll(true);
      if (isAuthenticated) {
        await notificationsApi.markAllRead();
        setServerUnreadCount(0);
        setItems((prev) => prev.map((n) => ({ ...n, isRead: true })));
      } else {
        // Для гостей сбрасываем в памяти
        setGuestAllRead(true);
      }
    } catch (_) {
      // Защита от сбоев
    } finally {
      setMarkingAll(false);
    }
  };

  // Клик по конкретному уведомлению
  const handleItemClick = async (item) => {
    const id = String(item._id || item.id);
    if (isItemRead(item)) return;

    if (isAuthenticated) {
      try {
        await notificationsApi.markRead(id);
        setItems((prev) =>
          prev.map((n) => (String(n._id || n.id) === id ? { ...n, isRead: true } : n))
        );
        setServerUnreadCount((prev) => Math.max(0, prev - 1));
      } catch (_) {}
    } else {
      // Для гостей добавляем ID в Set в памяти
      setGuestReadIds((prev) => {
        const next = new Set(prev);
        next.add(id);
        return next;
      });
    }
  };

  return (
    <>
      <div ref={bellRef} className="relative">
        {/* Компактная кнопка колокольчика в шапке */}
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          aria-label="Уведомления"
          className="relative flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-xl bg-dark-card border border-dark-border text-slate-200 hover:border-brand/50 hover:text-white transition-all"
        >
          {open ? (
            <X className="h-4.5 w-4.5 sm:h-5 sm:w-5" />
          ) : (
            <Bell className="h-4.5 w-4.5 sm:h-5 sm:w-5" />
          )}
          {!open && effectiveUnreadCount > 0 && (
            <span className="absolute -top-1.5 -right-1.5 flex min-w-[20px] h-5 items-center justify-center rounded-full bg-rose-500 px-1 text-[11px] font-bold text-white shadow-md tabular-nums ring-2 ring-dark-bg">
              {effectiveUnreadCount > 9 ? '9+' : effectiveUnreadCount}
            </span>
          )}
        </button>

        {/* Всплывающее окно уведомлений */}
        {open && (
          <div className="fixed sm:absolute left-3 right-3 sm:left-auto sm:right-0 top-[4.25rem] sm:top-full sm:mt-2 sm:w-[390px] max-h-[min(75dvh,520px)] z-50 flex flex-col overflow-hidden rounded-3xl bg-dark-card border border-dark-border shadow-2xl shadow-black/80">
            {/* Шапка окна */}
          <div className="flex items-center justify-between gap-2 bg-dark-surface/90 border-b border-dark-border px-4 py-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-brand/20 text-brand">
                <Bell className="h-4 w-4" />
              </span>
              <div className="min-w-0">
                <div className="text-sm font-bold text-white truncate">Уведомления</div>
                <div className="text-[11px] text-slate-400 truncate">
                  {effectiveUnreadCount > 0
                    ? `${effectiveUnreadCount} непрочитанных`
                    : 'Все прочитано'}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {effectiveUnreadCount > 0 && (
                <button
                  type="button"
                  disabled={markingAll}
                  onClick={handleMarkAllRead}
                  title="Прочитать все"
                  className="inline-flex items-center gap-1 rounded-xl bg-dark-card border border-dark-border px-2.5 py-1.5 text-[11px] font-semibold text-slate-300 hover:border-brand/50 hover:text-white transition-colors disabled:opacity-50"
                >
                  {markingAll ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-brand" />
                  ) : (
                    <CheckCheck className="h-3.5 w-3.5 text-brand" />
                  )}
                  <span>Прочитать все</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="rounded-xl p-1.5 text-slate-400 hover:bg-white/5 hover:text-white"
                aria-label="Закрыть уведомления"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {/* Тело ленты уведомлений */}
          <div className="flex-1 overflow-y-auto p-3.5 space-y-2.5">
            {loading && items.length === 0 ? (
              <div className="flex h-48 items-center justify-center">
                <Loader2 className="h-6 w-6 animate-spin text-brand" />
              </div>
            ) : items.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-dark-border p-6 text-center space-y-2.5 my-4">
                <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full bg-dark-surface text-slate-500">
                  <BellOff className="h-5 w-5" />
                </div>
                <div className="text-xs font-semibold text-slate-300">Нет новых уведомлений</div>
                <p className="text-[11px] text-slate-500 leading-relaxed max-w-[240px] mx-auto">
                  Здесь будут появляться новости сервиса, акции, персональные предложения и важные оповещения.
                </p>
              </div>
            ) : (
              items.map((item) => {
                const id = String(item._id || item.id);
                const read = isItemRead(item);
                const typeCfg = TYPE_CONFIG[item.type] || TYPE_CONFIG.broadcast;
                const TypeIcon = typeCfg.Icon;
                const safeUrl = isSafeLinkUrl(item.linkUrl) ? item.linkUrl.trim() : null;
                const imageUrl =
                  item.imageUrl || (item.hasImage ? `/api/v1/notifications/${id}/image` : null);

                return (
                  <div
                    key={id}
                    onClick={() => handleItemClick(item)}
                    className={`group relative rounded-2xl border p-3 transition-all ${
                      read
                        ? 'bg-dark-surface/40 border-dark-border/60 hover:border-dark-border'
                        : 'bg-brand/5 border-brand/35 shadow-sm shadow-brand/10 hover:border-brand/60 cursor-pointer'
                    }`}
                  >
                    {/* Индикатор непрочитанного */}
                    {!read && (
                      <span className="absolute top-3 right-3 h-2 w-2 rounded-full bg-brand ring-2 ring-dark-bg" />
                    )}

                    {/* Мета-строка: тип и дата */}
                    <div className="flex items-center justify-between gap-2 mb-1.5 pr-4">
                      <span
                        className={`inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[10px] font-bold ${typeCfg.cls}`}
                      >
                        <TypeIcon className="h-3 w-3" />
                        <span>{typeCfg.label}</span>
                      </span>
                      <span className="text-[10px] text-slate-400 font-mono">
                        {formatNotificationTime(item.createdAt)}
                      </span>
                    </div>

                    {/* Заголовок */}
                    {item.title && (
                      <h4
                        className={`text-xs font-bold mb-1 ${
                          read ? 'text-slate-200' : 'text-white'
                        }`}
                      >
                        {item.title}
                      </h4>
                    )}

                    {/* Текст уведомления */}
                    <p className="text-xs text-slate-300 whitespace-pre-wrap leading-relaxed break-words">
                      {item.message}
                    </p>

                    {/* Картинка (если hasImage / imageUrl) */}
                    {imageUrl && (
                      <div className="mt-2.5 overflow-hidden rounded-xl border border-dark-border bg-dark-bg/60">
                        <img
                          src={imageUrl}
                          alt={item.title || 'Изображение уведомления'}
                          loading="lazy"
                          onClick={(e) => {
                            e.stopPropagation();
                            setPreviewImage(imageUrl);
                          }}
                          className="max-h-44 w-full object-cover transition-transform hover:scale-102 cursor-zoom-in"
                        />
                      </div>
                    )}

                    {/* Кнопка-ссылка (безопасная проверка linkUrl) */}
                    {safeUrl && (
                      <div className="mt-2.5 pt-1 border-t border-dark-border/40">
                        {safeUrl.startsWith('/') ? (
                          <Link
                            href={safeUrl}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleItemClick(item);
                              setOpen(false);
                            }}
                            className="inline-flex items-center gap-1.5 rounded-xl bg-dark-surface border border-dark-border px-2.5 py-1.5 text-[11px] font-semibold text-slate-200 hover:border-brand/60 hover:text-white transition-colors"
                          >
                            <span>{item.linkLabel || 'Перейти'}</span>
                            <ExternalLink className="h-3 w-3 text-brand" />
                          </Link>
                        ) : (
                          <a
                            href={safeUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleItemClick(item);
                            }}
                            className="inline-flex items-center gap-1.5 rounded-xl bg-dark-surface border border-dark-border px-2.5 py-1.5 text-[11px] font-semibold text-slate-200 hover:border-brand/60 hover:text-white transition-colors"
                          >
                            <span>{item.linkLabel || 'Подробнее'}</span>
                            <ExternalLink className="h-3 w-3 text-brand" />
                          </a>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
      </div>

      {/* Модальное увеличение фото */}
      {previewImage &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="fixed inset-0 z-[120] flex items-center justify-center bg-black/85 p-4 backdrop-blur-sm"
            onClick={() => setPreviewImage(null)}
          >
            <button
              type="button"
              onClick={() => setPreviewImage(null)}
              className="absolute top-4 right-4 rounded-full bg-dark-card border border-dark-border p-2 text-white hover:bg-dark-surface"
              aria-label="Закрыть фото"
            >
              <X className="h-5 w-5" />
            </button>
            <img
              src={previewImage}
              alt="Увеличенное изображение"
              className="max-h-[88vh] max-w-[92vw] rounded-2xl object-contain shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            />
          </div>,
          document.body
        )}
    </>
  );
}
