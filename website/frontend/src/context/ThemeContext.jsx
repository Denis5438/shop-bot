'use client';

import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';

export const THEME_ACCENTS = [
  { id: 'terracotta', label: 'Терракота', hex: '#D95B26' },
  { id: 'indigo', label: 'Индиго', hex: '#6366F1' },
  { id: 'blue', label: 'Синий', hex: '#3B82F6' },
  { id: 'emerald', label: 'Изумруд', hex: '#10B981' },
  { id: 'violet', label: 'Аметист', hex: '#8B5CF6' },
];

const DEFAULT_THEME = {
  mode: 'dark',
  surface: 'solid',
  accent: 'terracotta',
};

const COOKIE_NAME = 'tig_ui_theme';

const ThemeContext = createContext({
  ...DEFAULT_THEME,
  setMode: () => {},
  setSurface: () => {},
  setAccent: () => {},
  resetTheme: () => {},
});

const readThemeCookie = () => {
  if (typeof document === 'undefined') return DEFAULT_THEME;
  try {
    const match = document.cookie
      .split('; ')
      .find((row) => row.startsWith(`${COOKIE_NAME}=`));
    if (!match) return DEFAULT_THEME;
    const raw = decodeURIComponent(match.split('=').slice(1).join('='));
    const parsed = JSON.parse(raw);
    return {
      mode: parsed.mode === 'light' ? 'light' : 'dark',
      surface: parsed.surface === 'glass' ? 'glass' : 'solid',
      accent: THEME_ACCENTS.some((a) => a.id === parsed.accent) ? parsed.accent : 'terracotta',
    };
  } catch {
    return DEFAULT_THEME;
  }
};

const writeThemeCookie = (state) => {
  if (typeof document === 'undefined') return;
  try {
    const value = encodeURIComponent(JSON.stringify(state));
    document.cookie = `${COOKIE_NAME}=${value}; path=/; max-age=31536000; SameSite=Lax`;
  } catch {}
};

const applyThemeToDom = ({ mode, surface, accent }) => {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.setAttribute('data-theme', mode);
  root.setAttribute('data-surface', surface);
  root.setAttribute('data-accent', accent);
  if (mode === 'dark') {
    root.classList.add('dark');
  } else {
    root.classList.remove('dark');
  }
};

export function ThemeProvider({ children }) {
  const [theme, setTheme] = useState(DEFAULT_THEME);

  useEffect(() => {
    const saved = readThemeCookie();
    setTheme(saved);
    applyThemeToDom(saved);
  }, []);

  const updateTheme = useCallback((patch) => {
    setTheme((prev) => {
      const next = { ...prev, ...patch };
      applyThemeToDom(next);
      writeThemeCookie(next);
      return next;
    });
  }, []);

  const setMode = useCallback((mode) => updateTheme({ mode: mode === 'light' ? 'light' : 'dark' }), [updateTheme]);
  const setSurface = useCallback((surface) => updateTheme({ surface: surface === 'glass' ? 'glass' : 'solid' }), [updateTheme]);
  const setAccent = useCallback(
    (accent) => {
      if (THEME_ACCENTS.some((a) => a.id === accent)) {
        updateTheme({ accent });
      }
    },
    [updateTheme]
  );

  const resetTheme = useCallback(() => {
    setTheme(DEFAULT_THEME);
    applyThemeToDom(DEFAULT_THEME);
    writeThemeCookie(DEFAULT_THEME);
  }, []);

  return (
    <ThemeContext.Provider
      value={{
        ...theme,
        setMode,
        setSurface,
        setAccent,
        resetTheme,
      }}
    >
      {children}
    </ThemeContext.Provider>
  );
}

export const useTheme = () => useContext(ThemeContext);
