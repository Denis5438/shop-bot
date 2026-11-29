'use client';

import React, { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { Send, ArrowRight, ShieldCheck, CheckCircle2, AlertCircle, Loader2 } from 'lucide-react';
import { authApi } from '../../../lib/api';
import { useAuth } from '../../../context/AuthContext';
import { useToast } from '../../../context/ToastContext';

export default function SignInPage() {
  const router = useRouter();
  const { setAuthenticatedUser, isAuthenticated } = useAuth();
  const toast = useToast();

  const [activeTab, setActiveTab] = useState('login');
  const [sessionToken, setSessionToken] = useState(null);
  const [botUsername, setBotUsername] = useState('testantiscam1bot');
  const [deepLink, setDeepLink] = useState(null);
  const [code, setCode] = useState('');
  const [isRequestingSession, setIsRequestingSession] = useState(false);
  const [isVerifying, setIsVerifying] = useState(false);
  const [errorMessage, setErrorMessage] = useState(null);
  const [successMessage, setSuccessMessage] = useState(null);
  const [pollStatus, setPollStatus] = useState('idle');

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [rememberMe, setRememberMe] = useState(true);

  const pollIntervalRef = useRef(null);

  useEffect(() => {
    if (isAuthenticated) {
      router.push('/');
    }
  }, [isAuthenticated, router]);

  useEffect(() => {
    return () => {
      if (pollIntervalRef.current) {
        clearInterval(pollIntervalRef.current);
      }
    };
  }, []);

  const handleGetTelegramCode = async () => {
    try {
      setIsRequestingSession(true);
      setErrorMessage(null);

      const data = await authApi.getSession();
      if (!data.success || !data.sessionToken) {
        throw new Error(data.message || 'Не удалось создать сессию');
      }

      setSessionToken(data.sessionToken);
      if (data.botUsername) setBotUsername(data.botUsername);
      setDeepLink(data.deepLink);

      try {
        window.open(data.deepLink, '_blank', 'noopener,noreferrer');
      } catch (_) {}

      startPolling(data.sessionToken);
    } catch (err) {
      const msg = err.message || 'Ошибка подключения к боту';
      setErrorMessage(msg);
      toast.error(msg);
    } finally {
      setIsRequestingSession(false);
    }
  };

  const startPolling = (token) => {
    if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);

    setPollStatus('polling');
    pollIntervalRef.current = setInterval(async () => {
      try {
        const res = await authApi.checkStatus(token);
        if (res.authenticated && res.user) {
          clearInterval(pollIntervalRef.current);
          setPollStatus('authenticated');
          setSuccessMessage('Вход подтверждён в Telegram!');
          toast.success('Вход подтверждён в Telegram!');
          setAuthenticatedUser(res.user);

          setTimeout(() => {
            router.push('/');
          }, 800);
        }
      } catch (_) {}
    }, 2500);
  };

  const handleVerifyCode = async (e) => {
    e.preventDefault();
    if (!sessionToken) {
      setErrorMessage('Сначала нажмите "Получить код в Telegram"');
      return;
    }

    const clean = code.replace(/\s+/g, '').trim();
    if (clean.length !== 6 || !/^\d{6}$/.test(clean)) {
      setErrorMessage('Код должен состоять ровно из 6 цифр');
      return;
    }

    try {
      setIsVerifying(true);
      setErrorMessage(null);

      const res = await authApi.verifyCode(sessionToken, clean);
      if (res.success && res.user) {
        if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
        setAuthenticatedUser(res.user);
        setSuccessMessage('Успешный вход!');
        toast.success('Добро пожаловать!');

        setTimeout(() => {
          router.push('/');
        }, 700);
      }
    } catch (err) {
      const msg = err.message || 'Неверный код или превышен лимит попыток';
      setErrorMessage(msg);
      toast.error(msg);
    } finally {
      setIsVerifying(false);
    }
  };

  const handleCodeChange = (e) => {
    let raw = e.target.value.replace(/\D/g, '').slice(0, 6);
    if (raw.length > 3) {
      raw = `${raw.slice(0, 3)} ${raw.slice(3)}`;
    }
    setCode(raw);
  };

  return (
    <div className="flex min-h-[82dvh] items-center justify-center px-3 sm:px-4 py-8 sm:py-12">
      <div className="w-full max-w-md space-y-6">
        <div className="text-center space-y-3">
          <h1 className="text-2xl font-bold text-white tracking-tight">
            Войдите, чтобы открыть свои заказы.
          </h1>

          <div className="inline-flex rounded-full bg-dark-card border border-dark-border p-1 text-xs font-semibold">
            <button
              type="button"
              onClick={() => setActiveTab('login')}
              className={`rounded-full px-5 py-1.5 transition-all ${
                activeTab === 'login'
                  ? 'bg-dark-surface text-white shadow-sm'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              Вход
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('register')}
              className={`rounded-full px-5 py-1.5 transition-all ${
                activeTab === 'register'
                  ? 'bg-dark-surface text-white shadow-sm'
                  : 'text-slate-400 hover:text-white'
              }`}
            >
              Регистрация
            </button>
          </div>
        </div>

        <div className="rounded-2xl bg-dark-card border border-dark-border p-5 sm:p-6 shadow-2xl space-y-6">
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 font-bold text-white text-base">
                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[#2AABEE] text-white text-xs">
                  <Send className="h-3.5 w-3.5 fill-current" />
                </span>
                <span>Telegram</span>
              </div>
              <span className="text-[11px] font-medium text-slate-400">вход по коду</span>
            </div>

            <div className="space-y-2">
              <div className="text-xs text-slate-300">
                <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-brand text-white text-[10px] font-bold mr-1.5">
                  1
                </span>
                Откройте @{botUsername} — бот пришлёт 6 цифр.
              </div>

              {deepLink ? (
                <a
                  href={deepLink}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-brand font-bold text-xs text-white shadow-lg shadow-brand/25 hover:bg-brand-hover transition-all"
                >
                  <Send className="h-3.5 w-3.5 fill-current" />
                  <span>Открыть @{botUsername} в Telegram</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </a>
              ) : (
                <button
                  type="button"
                  onClick={handleGetTelegramCode}
                  disabled={isRequestingSession}
                  className="flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-brand font-bold text-xs text-white shadow-lg shadow-brand/25 hover:bg-brand-hover transition-all disabled:opacity-50"
                >
                  {isRequestingSession ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <>
                      <span>Получить код в Telegram</span>
                      <ArrowRight className="h-3.5 w-3.5" />
                    </>
                  )}
                </button>
              )}
            </div>

            <form onSubmit={handleVerifyCode} className="space-y-2">
              <div className="text-xs text-slate-300">
                <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-brand text-white text-[10px] font-bold mr-1.5">
                  2
                </span>
                Введи код из сообщения
              </div>

              <div className="flex gap-2 min-w-0">
                <input
                  type="text"
                  value={code}
                  onChange={handleCodeChange}
                  placeholder="123 456"
                  disabled={!sessionToken || isVerifying}
                  className="flex-1 min-w-0 rounded-xl bg-dark-input border border-dark-border px-3 sm:px-4 py-2.5 text-center font-mono text-base font-bold text-white tracking-widest placeholder-slate-600 focus:border-brand focus:outline-none disabled:opacity-40"
                />
                <button
                  type="submit"
                  disabled={!sessionToken || code.replace(/\s+/g, '').length !== 6 || isVerifying}
                  className="flex h-11 shrink-0 items-center justify-center rounded-xl bg-brand px-4 sm:px-6 text-xs font-bold text-white shadow-md shadow-brand/20 hover:bg-brand-hover disabled:opacity-40 transition-all"
                >
                  {isVerifying ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Войти'}
                </button>
              </div>

              <p className="text-[11px] text-slate-500 pt-1">
                Код живёт 5 минут. Можно также отправить команду <code className="text-brand font-mono font-bold">/code</code> прямо в боте.
              </p>

              {pollStatus === 'polling' && (
                <div className="flex items-center gap-2 rounded-lg bg-dark-surface p-2 text-[11px] text-slate-300 border border-dark-border">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-brand" />
                  <span>Ожидаем подтверждения в боте (или введите код выше)...</span>
                </div>
              )}
            </form>
          </div>

          {errorMessage && (
            <div className="flex items-center gap-2 rounded-xl bg-rose-500/10 border border-rose-500/30 p-3 text-xs text-rose-400">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}

          {successMessage && (
            <div className="flex items-center gap-2 rounded-xl bg-emerald-500/10 border border-emerald-500/30 p-3 text-xs text-emerald-400">
              <CheckCircle2 className="h-4 w-4 shrink-0" />
              <span>{successMessage}</span>
            </div>
          )}

          <div className="relative flex items-center justify-center">
            <div className="absolute inset-0 flex items-center">
              <div className="w-full border-t border-dark-border" />
            </div>
            <span className="relative bg-dark-card px-3 text-[11px] uppercase tracking-wider text-slate-500">
              или по почте
            </span>
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              toast.info('Авторизация по почте доступна после привязки email в Telegram боте.');
            }}
            className="space-y-3"
          >
            <div>
              <label className="block text-[11px] uppercase font-semibold text-slate-400 mb-1">
                Почта
              </label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@mail.ru"
                className="w-full rounded-xl bg-dark-input border border-dark-border px-3.5 py-2.5 text-xs text-white placeholder-slate-600 focus:border-brand focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-[11px] uppercase font-semibold text-slate-400 mb-1">
                Пароль
              </label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full rounded-xl bg-dark-input border border-dark-border px-3.5 py-2.5 text-xs text-white placeholder-slate-600 focus:border-brand focus:outline-none"
              />
            </div>

            <div className="flex items-center justify-between text-xs pt-1">
              <label className="flex items-center gap-2 text-slate-400 cursor-pointer">
                <input
                  type="checkbox"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.target.checked)}
                  className="rounded border-dark-border bg-dark-input text-brand focus:ring-0"
                />
                <span>Запомнить</span>
              </label>

              <button
                type="button"
                onClick={() => toast.info('Для восстановления доступа используйте вход через Telegram бот.')}
                className="text-slate-400 hover:text-white transition-colors"
              >
                Забыл пароль?
              </button>
            </div>

            <button
              type="submit"
              className="flex h-11 w-full items-center justify-center rounded-xl bg-brand font-bold text-xs text-white shadow-md shadow-brand/20 hover:bg-brand-hover transition-all"
            >
              Войти
            </button>
          </form>
        </div>

        <div className="flex items-center justify-center gap-2 text-xs text-slate-500">
          <ShieldCheck className="h-4 w-4 text-emerald-400" />
          <span>Защищено Cloudflare WAF и сквозным 256-bit шифрованием</span>
        </div>
      </div>
    </div>
  );
}
