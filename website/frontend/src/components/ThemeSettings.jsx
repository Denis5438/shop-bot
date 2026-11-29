'use client';

import React, { useState, useRef, useEffect } from 'react';
import { Settings, Moon, Sun, Layers, Sparkles, RotateCcw, Check } from 'lucide-react';
import { useTheme, THEME_ACCENTS } from '../context/ThemeContext';

export default function ThemeSettings() {
  const { mode, surface, accent, setMode, setSurface, setAccent, resetTheme } = useTheme();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onDocClick = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="Настройки дизайна"
        title="Настройки дизайна"
        aria-expanded={open}
        className={`relative flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-xl border transition-all ${
          open
            ? 'bg-brand/15 border-brand/50 text-orange-100'
            : 'bg-dark-card border-dark-border text-slate-300 hover:border-brand/50 hover:text-white'
        }`}
      >
        <Settings className={`h-4 w-4 sm:h-5 sm:w-5 transition-transform duration-300 ${open ? 'rotate-45' : ''}`} />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Настройки внешнего вида"
          className="fixed sm:absolute left-3 right-3 sm:left-auto sm:right-0 top-[4.25rem] sm:top-full sm:mt-2 z-[60] sm:w-[320px] rounded-2xl bg-dark-card border border-dark-border shadow-2xl shadow-black/60 p-4 space-y-4"
        >
          {/* Заголовок */}
          <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-dark-border/80">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-brand" />
              <span className="text-xs font-bold text-white">Внешний вид сайта</span>
            </div>
            <button
              type="button"
              onClick={resetTheme}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-400 hover:text-white hover:bg-dark-surface transition-colors"
              title="Сбросить по умолчанию"
            >
              <RotateCcw className="h-3 w-3" />
              <span>Сброс</span>
            </button>
          </div>

          {/* 1. Ночной / Дневной режим */}
          <div className="space-y-1.5">
            <span className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Режим экрана
            </span>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setMode('dark')}
                className={`flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition-all ${
                  mode === 'dark'
                    ? 'bg-brand/15 border-brand/50 text-orange-100 shadow-sm'
                    : 'bg-dark-surface border-dark-border text-slate-300 hover:text-white'
                }`}
              >
                <Moon className="h-3.5 w-3.5" />
                <span>Ночной</span>
              </button>
              <button
                type="button"
                onClick={() => setMode('light')}
                className={`flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition-all ${
                  mode === 'light'
                    ? 'bg-brand/15 border-brand/50 text-orange-100 shadow-sm'
                    : 'bg-dark-surface border-dark-border text-slate-300 hover:text-white'
                }`}
              >
                <Sun className="h-3.5 w-3.5" />
                <span>Дневной</span>
              </button>
            </div>
          </div>

          {/* 2. Стиль интерфейса: Обычный / Стекло */}
          <div className="space-y-1.5">
            <span className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Стиль панелей и кнопок
            </span>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setSurface('solid')}
                className={`flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition-all ${
                  surface === 'solid'
                    ? 'bg-brand/15 border-brand/50 text-orange-100 shadow-sm'
                    : 'bg-dark-surface border-dark-border text-slate-300 hover:text-white'
                }`}
              >
                <span>Стандарт</span>
              </button>
              <button
                type="button"
                onClick={() => setSurface('glass')}
                className={`flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition-all ${
                  surface === 'glass'
                    ? 'bg-brand/15 border-brand/50 text-orange-100 shadow-sm'
                    : 'bg-dark-surface border-dark-border text-slate-300 hover:text-white'
                }`}
              >
                <Layers className="h-3.5 w-3.5" />
                <span>Стекло</span>
              </button>
            </div>
          </div>

          {/* 3. Цветовая палитра */}
          <div className="space-y-2">
            <span className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400">
              Цвет кнопок и акцентов
            </span>
            <div className="grid grid-cols-5 gap-2">
              {THEME_ACCENTS.map((item) => {
                const active = accent === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setAccent(item.id)}
                    title={item.label}
                    aria-label={item.label}
                    className={`flex flex-col items-center gap-1 rounded-xl border p-1.5 transition-all ${
                      active
                        ? 'border-brand/60 bg-brand/10'
                        : 'border-dark-border bg-dark-surface/60 hover:border-dark-borderHighlight'
                    }`}
                  >
                    <span
                      style={{ backgroundColor: item.hex }}
                      className="flex h-6 w-6 items-center justify-center rounded-full text-white shadow-sm ring-1 ring-white/20"
                    >
                      {active && <Check className="h-3.5 w-3.5 stroke-[3]" />}
                    </span>
                    <span className="text-[9px] font-medium text-slate-300 truncate max-w-full">
                      {item.label}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
