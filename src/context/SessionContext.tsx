import React, { createContext, useContext, useState, useEffect, ReactNode, useCallback, useRef } from 'react';
import { API_BASE_URL } from '../config';
import { useToast } from './ToastContext';
import { useLanguage } from './LanguageContext';

interface SessionContextType {
  status: string;
  qrBase64: string | null;
  phone: string | null;
  loading: boolean;
  actionLoading: 'start' | 'disconnect' | null;
  startSession: (explicitUserId?: string) => Promise<void>;
  cancelStartRequest: () => void;
  disconnectSession: () => Promise<void>;
  resetSession: () => Promise<void>;
  logoutSession: () => Promise<void>;
  checkStatus: () => Promise<void>;
}

const SessionContext = createContext<SessionContextType | undefined>(undefined);

const getStoredUserInfo = (): { id: string | null; email: string | null } => {
  try {
    const session = localStorage.getItem('user_session');
    if (session) {
      const user = JSON.parse(session);
      if (user?.id || user?.email) {
        return {
          id: user?.id ? String(user.id) : null,
          email: user?.email ? String(user.email) : null
        };
      }
    }
    const direct = localStorage.getItem('user_id');
    if (direct) return { id: String(direct), email: null };
  } catch {
    return { id: null, email: null };
  }
  return { id: null, email: null };
};

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<string>('disconnected');
  const [qrBase64, setQrBase64] = useState<string | null>(null);
  const [phone, setPhone] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [actionLoading, setActionLoading] = useState<'start' | 'disconnect' | null>(null);
  const [userId, setUserId] = useState<string | null>(() => getStoredUserInfo().id);

  const userIdRef = useRef<string | null>(userId);
  const actionLoadingRef = useRef<'start' | 'disconnect' | null>(actionLoading);
  const statusRef = useRef<string>(status);
  const startAbortRef = useRef<AbortController | null>(null);
  const isCheckingRef = useRef<boolean>(false);
  const abortedByGuardRef = useRef<boolean>(false);

  const toast = useToast();
  const { t } = useLanguage();

  useEffect(() => {
    userIdRef.current = userId;
  }, [userId]);

  useEffect(() => {
    actionLoadingRef.current = actionLoading;
  }, [actionLoading]);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  const syncUserId = useCallback(() => {
    const { id } = getStoredUserInfo();
    setUserId(id);
    userIdRef.current = id;
    if (!id) {
      setStatus('disconnected');
      setQrBase64(null);
      setPhone(null);
      setActionLoading(null);
      setLoading(false);
    }
    return id;
  }, []);

  const checkStatus = useCallback(async () => {
    const stored = getStoredUserInfo();
    const activeId = userIdRef.current || stored.id;
    if (!activeId || isCheckingRef.current) return;

    isCheckingRef.current = true;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);

    try {
      const res = await fetch(`${API_BASE_URL}/api/session/status`, {
        headers: {
          'x-user-id': activeId,
          ...(stored.email ? { 'x-user-email': stored.email } : {}),
          'Authorization': `Bearer ${localStorage.getItem('auth_token') || activeId}`
        },
        signal: controller.signal
      });
      if (res.ok) {
        const data = await res.json();
        // If actively starting a session and server hasn't produced QR/connection yet, don't wipe pending UI state prematurely
        if (actionLoadingRef.current === 'start' && data.status === 'disconnected' && !data.qr) {
          return;
        }

        setStatus(data.status || 'disconnected');
        if (data.phone) {
          setPhone(data.phone);
        } else if (data.status === 'disconnected') {
          setPhone(null);
        }
        if (data.qr) {
          setQrBase64(data.qr);
        } else if (data.status === 'connected' || (data.status === 'disconnected' && actionLoadingRef.current !== 'start')) {
          setQrBase64(null);
        }
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        console.warn('[SessionContext] Failed to get status', err);
      }
    } finally {
      clearTimeout(timeoutId);
      isCheckingRef.current = false;
    }
  }, []);

  useEffect(() => {
    const handleAuthEvent = () => {
      const activeId = syncUserId();
      if (activeId) {
        checkStatus();
      }
    };

    syncUserId();
    window.addEventListener('storage', handleAuthEvent);
    window.addEventListener('auth-change', handleAuthEvent);
    return () => {
      window.removeEventListener('storage', handleAuthEvent);
      window.removeEventListener('auth-change', handleAuthEvent);
    };
  }, [syncUserId, checkStatus]);

  useEffect(() => {
    const activeId = userId || getStoredUserInfo().id;
    if (activeId) {
      checkStatus();
      const interval = setInterval(checkStatus, 2500);
      return () => clearInterval(interval);
    }
  }, [userId, checkStatus]);

  /**
   * Cancels any in-flight QR start request and cleanly resets button/spinner/status to disconnected.
   */
  const cancelStartRequest = useCallback(() => {
    if (startAbortRef.current) {
      abortedByGuardRef.current = true;
      startAbortRef.current.abort();
      startAbortRef.current = null;
    }
    actionLoadingRef.current = null;
    setActionLoading(null);
    setLoading(false);
    if (statusRef.current !== 'connected' && !qrBase64) {
      setStatus('disconnected');
    }
  }, [qrBase64]);

  /**
   * POST /api/session/start
   * Triggers Baileys socket initialization with strict AbortController timeout protection.
   */
  const startSession = async (explicitUserId?: string) => {
    const stored = getStoredUserInfo();
    const targetUserId = explicitUserId || userIdRef.current || syncUserId() || stored.id;

    if (!targetUserId) {
      const errorMsg = `[Error: 400] ${t('userIdNotFoundReLogin')}`;
      toast.error(errorMsg, {
        status: 400,
        url: `${API_BASE_URL}/api/session/start`,
        message: 'No valid user ID available in localStorage or state. Re-login required.',
        actionName: 'WhatsApp QR Initialization'
      });
      return;
    }

    // Abort any previous start request
    if (startAbortRef.current) {
      abortedByGuardRef.current = true;
      startAbortRef.current.abort();
    }

    const controller = new AbortController();
    startAbortRef.current = controller;
    abortedByGuardRef.current = false;

    // Fallback 20s timeout inside SessionContext in case component unmounts or is triggered externally
    const fetchTimeout = setTimeout(() => {
      if (startAbortRef.current === controller) {
        controller.abort();
      }
    }, 20000);

    setUserId(targetUserId);
    userIdRef.current = targetUserId;
    setLoading(true);
    setActionLoading('start');
    actionLoadingRef.current = 'start';
    setQrBase64(null);
    setStatus('connecting');

    try {
      const res = await fetch(`${API_BASE_URL}/api/session/start`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-user-id': targetUserId,
          ...(stored.email ? { 'x-user-email': stored.email } : {}),
          'Authorization': `Bearer ${localStorage.getItem('auth_token') || targetUserId}`
        },
        body: JSON.stringify({ userId: targetUserId }),
        signal: controller.signal
      });

      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        const errorMsg = errorData.error || `Server Error: ${res.status}`;
        setStatus('disconnected');
        toast.error(`[Error: ${res.status}] ${errorMsg}`, {
          status: res.status,
          url: `${API_BASE_URL}/api/session/start`,
          message: errorMsg,
          rawError: errorData,
          actionName: 'WhatsApp QR Generation'
        });
        return;
      }

      const data = await res.json();
      if (data.qr) {
        setQrBase64(data.qr);
        setStatus('qr');
        toast.info(t('qrGeneratedSuccess'));
      } else if (data.status === 'connected') {
        setStatus('connected');
      } else {
        setStatus('disconnected');
        if (data.error) {
          toast.warning(data.error || t('qrGenFailedRetry'));
        }
      }
      if (data.phone) {
        setPhone(data.phone);
      }
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        setStatus('disconnected');
        // If aborted by SessionContext's own timer (not WhatsAppSession guard), notify user cleanly
        if (!abortedByGuardRef.current) {
          toast.warning(t('serverWakingUpRetry'), t('connectionTimeoutTitle'));
        }
        return;
      }

      console.error('[SessionContext] startSession error:', err);
      setStatus('disconnected');
      toast.error(
        `[${t('networkError')}] ${err.message || t('qrGenFailedRetry')}`,
        {
          status: 0,
          url: `${API_BASE_URL}/api/session/start`,
          message: err.message || 'Network connection failure',
          rawError: err,
          actionName: 'WhatsApp QR Generation'
        }
      );
    } finally {
      clearTimeout(fetchTimeout);
      if (startAbortRef.current === controller) {
        startAbortRef.current = null;
      }
      abortedByGuardRef.current = false;
      setLoading(false);
      setActionLoading(null);
      actionLoadingRef.current = null;
    }
  };

  /**
   * POST /api/session/disconnect
   * Closes user's socket, wipes their auth storage, and sets status to disconnected.
   */
  const disconnectSession = async () => {
    const stored = getStoredUserInfo();
    const targetUserId = userIdRef.current || syncUserId() || stored.id;
    if (!targetUserId) return;

    if (startAbortRef.current) {
      abortedByGuardRef.current = true;
      startAbortRef.current.abort();
      startAbortRef.current = null;
    }

    setLoading(true);
    setActionLoading('disconnect');
    actionLoadingRef.current = 'disconnect';

    try {
      const res = await fetch(`${API_BASE_URL}/api/session/disconnect`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-user-id': targetUserId,
          ...(stored.email ? { 'x-user-email': stored.email } : {}),
          'Authorization': `Bearer ${localStorage.getItem('auth_token') || targetUserId}`
        },
        body: JSON.stringify({ userId: targetUserId })
      });

      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        toast.error(`[Error: ${res.status}] ${errorData.error || t('disconnectFailedMsg')}`, {
          status: res.status,
          url: `${API_BASE_URL}/api/session/disconnect`,
          message: errorData.error || t('disconnectFailedMsg'),
          rawError: errorData,
          actionName: 'WhatsApp Session Disconnect'
        });
      } else {
        toast.info(t('sessionDisconnectedMsg'));
      }

      setStatus('disconnected');
      setQrBase64(null);
      setPhone(null);
    } catch (err: any) {
      console.error('[SessionContext] disconnectSession error:', err);
      toast.error(`[${t('networkError')}] ${err.message || t('disconnectFailedMsg')}`, {
        status: 0,
        url: `${API_BASE_URL}/api/session/disconnect`,
        message: err.message,
        rawError: err,
        actionName: 'WhatsApp Session Disconnect'
      });
    } finally {
      setLoading(false);
      setActionLoading(null);
      actionLoadingRef.current = null;
    }
  };

  const resetSession = disconnectSession;
  const logoutSession = disconnectSession;

  return (
    <SessionContext.Provider value={{
      status,
      qrBase64,
      phone,
      loading,
      actionLoading,
      startSession,
      cancelStartRequest,
      disconnectSession,
      logoutSession,
      resetSession,
      checkStatus
    }}>
      {children}
    </SessionContext.Provider>
  );
}

export function useSession() {
  const context = useContext(SessionContext);
  if (context === undefined) {
    throw new Error('useSession must be used within a SessionProvider');
  }
  return context;
}
