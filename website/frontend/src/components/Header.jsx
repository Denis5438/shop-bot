'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { ShoppingBag, User, LogOut, Shield, Plus, Menu, X, Zap, Send } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useCart } from '../context/CartContext';
import NotificationBell from './NotificationBell';
import ThemeSettings from './ThemeSettings';

export default function Header() {
  const { user, isAuthenticated, isAdmin, isSupport, isModerator, logout } = useAuth();
  const { cart, toggleCart } = useCart();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  return (
    <header className="sticky top-0 z-40 w-full">
      <div className="pointer-events-none absolute inset-0 -z-10 bg-dark-bg/85 backdrop-blur-md border-b border-dark-border" />
      <div className="mx-auto flex h-16 max-w-[1440px] items-center justify-between px-3 sm:px-6 lg:px-8">
        {/* Логотип и навигация */}
        <div className="flex items-center gap-3 sm:gap-8 min-w-0">
          <Link href="/" className="flex items-center gap-2 sm:gap-2.5 font-bold text-base sm:text-xl text-white tracking-wide shrink-0">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand text-white shadow-sm shadow-black/20">
              <Zap className="h-5 w-5 fill-current" />
            </span>
            <span className="bg-gradient-to-r from-white via-slate-100 to-slate-400 bg-clip-text text-transparent">
              <span className="inline min-[480px]:hidden">TIG</span>
              <span className="hidden min-[480px]:inline">TIG MARKET</span>
            </span>
          </Link>

          <nav className="hidden md:flex items-center gap-5 lg:gap-6 text-sm font-medium text-slate-300">
            <Link href="/" className="hover:text-white transition-colors">
              Каталог
            </Link>
            <Link href="/topup" className="hover:text-white transition-colors">
              Пополнить баланс
            </Link>
            <Link href="/orders" className="hover:text-white transition-colors">
              Мои заказы
            </Link>
            {isSupport && !isAdmin && (
              <Link
                href="/support"
                className="flex items-center gap-1.5 rounded-lg bg-sky-500/10 border border-sky-500/25 px-2.5 py-1 text-xs font-semibold text-sky-400 hover:bg-sky-500/20 transition-colors"
              >
                <span>{isModerator ? '🛡 Модер-панель' : '🎧 Саппорт-панель'}</span>
              </Link>
            )}
            {isAdmin && (
              <Link
                href="/admin"
                className="flex items-center gap-1.5 rounded-lg bg-brand/10 border border-brand/25 px-2.5 py-1 text-xs font-semibold text-orange-200 hover:bg-brand/20 hover:text-white transition-colors"
              >
                <Shield className="h-3.5 w-3.5 text-brand" />
                <span>Админ-панель</span>
              </Link>
            )}
          </nav>
        </div>

        {/* Правая панель */}
        <div className="flex items-center gap-1.5 sm:gap-2.5 shrink-0">
          {isAuthenticated && (
            <Link
              href="/topup"
              className="hidden sm:flex items-center gap-2 rounded-xl bg-dark-card border border-dark-border px-3 py-1.5 text-xs font-semibold text-slate-200 hover:border-brand/40 transition-all"
              title="Пополнить баланс"
            >
              <span className="text-slate-400">Баланс:</span>
              <span className="text-orange-200 font-mono text-xs sm:text-sm tabular-nums whitespace-nowrap">
                {Number(user.balance || 0).toFixed(2)} USDT
              </span>
              <span className="flex h-5 w-5 items-center justify-center rounded-lg bg-brand/15 text-brand">
                <Plus className="h-3 w-3" />
              </span>
            </Link>
          )}

          {/* Колокольчик уведомлений (слева рядом с корзиной для всех) */}
          <NotificationBell />

          {/* Корзина */}
          <button
            type="button"
            onClick={toggleCart}
            className="relative flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-xl bg-dark-card border border-dark-border text-slate-200 hover:border-brand/50 hover:text-white transition-all"
            aria-label="Корзина"
          >
            <ShoppingBag className="h-4 w-4 sm:h-5 sm:w-5" />
            {cart.totalCount > 0 && (
              <span className="absolute -top-1.5 -right-1.5 flex h-5 min-w-[20px] items-center justify-center rounded-full bg-brand px-1 text-[11px] font-bold text-white shadow-md tabular-nums">
                {cart.totalCount}
              </span>
            )}
          </button>

          {isAuthenticated ? (
            <div className="flex items-center gap-1.5 sm:gap-2">
              <Link
                href="/orders"
                className="flex h-9 sm:h-10 items-center gap-1.5 rounded-xl bg-dark-card border border-dark-border px-2 sm:px-3 text-xs font-medium text-slate-200 hover:border-slate-600 transition-all"
              >
                <User className="h-4 w-4 text-brand shrink-0" />
                <span className="hidden md:inline font-mono truncate max-w-[120px]">
                  {user.username ? `@${user.username}` : user.telegramId}
                </span>
              </Link>

              <button
                type="button"
                onClick={logout}
                className="flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-xl bg-dark-card border border-dark-border text-slate-400 hover:text-rose-400 hover:border-rose-500/40 transition-all"
                title="Выйти"
              >
                <LogOut className="h-4 w-4" />
              </button>
            </div>
          ) : (
            <Link
              href="/auth/signin"
              className="flex h-9 sm:h-10 items-center gap-1.5 sm:gap-2 rounded-xl bg-brand px-2.5 sm:px-4 text-xs font-semibold text-white shadow-sm hover:bg-brand-hover transition-all whitespace-nowrap"
            >
              <Send className="h-3.5 w-3.5 fill-current shrink-0" />
              <span className="hidden sm:inline">Войти через Telegram</span>
              <span className="sm:hidden">Войти</span>
            </Link>
          )}

          <ThemeSettings />

          <button
            type="button"
            onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
            className="md:hidden flex h-9 w-9 sm:h-10 sm:w-10 shrink-0 items-center justify-center rounded-xl bg-dark-card border border-dark-border text-slate-300 hover:text-white"
            aria-label="Меню"
          >
            {mobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>
      </div>

      {mobileMenuOpen && (
        <div className="md:hidden border-b border-dark-border bg-dark-bg px-4 py-4 space-y-3">
          {isAuthenticated && (
            <div className="flex items-center justify-between rounded-xl bg-dark-card border border-dark-border px-3 py-2 text-xs">
              <span className="text-slate-400">Баланс:</span>
              <span className="font-mono font-bold text-orange-200 tabular-nums">
                {Number(user?.balance || 0).toFixed(2)} USDT
              </span>
            </div>
          )}
          <Link
            href="/"
            onClick={() => setMobileMenuOpen(false)}
            className="block text-sm font-medium text-slate-300 hover:text-white"
          >
            Каталог товаров
          </Link>
          <Link
            href="/topup"
            onClick={() => setMobileMenuOpen(false)}
            className="block text-sm font-medium text-slate-300 hover:text-white"
          >
            Пополнить баланс
          </Link>
          <Link
            href="/orders"
            onClick={() => setMobileMenuOpen(false)}
            className="block text-sm font-medium text-slate-300 hover:text-white"
          >
            Мои заказы
          </Link>
          {isSupport && !isAdmin && (
            <Link
              href="/support"
              onClick={() => setMobileMenuOpen(false)}
              className="block text-sm font-semibold text-sky-400 hover:text-sky-300"
            >
              {isModerator ? '🛡 Модер-панель' : '🎧 Саппорт-панель'}
            </Link>
          )}
          {isAdmin && (
            <Link
              href="/admin"
              onClick={() => setMobileMenuOpen(false)}
              className="block text-sm font-semibold text-orange-200 hover:text-white"
            >
              Админ-панель
            </Link>
          )}
        </div>
      )}
    </header>
  );
}
