import React, { useEffect, useRef } from 'react';
import { 
  Shield, 
  LogOut, 
  CheckCircle2, 
  RefreshCw, 
  MessageCircle, 
  QrCode, 
  Smartphone,
  Info,
  Lock,
  Phone
} from 'lucide-react';
import { useSession } from '../context/SessionContext';
import { useLanguage } from '../context/LanguageContext';
import { useToast } from '../context/ToastContext';

const QR_GENERATION_TIMEOUT_MS = 20000;

export default function WhatsAppSession() {
  const { 
    status, 
    qrBase64, 
    phone,
    actionLoading, 
    startSession,
    cancelStartRequest,
    disconnectSession 
  } = useSession();
  const { t } = useLanguage();
  const toast = useToast();
  const qrTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isDisconnected = status === 'disconnected' || status === 'idle';
  const isConnected = status === 'connected';
  const isQR = status === 'qr' && !!qrBase64;
  const isConnecting = status === 'connecting';
  const isGenerating = actionLoading === 'start' || (isConnecting && !qrBase64);

  const clearQrTimeout = () => {
    if (qrTimeoutRef.current) {
      clearTimeout(qrTimeoutRef.current);
      qrTimeoutRef.current = null;
    }
  };

  // Strict 20-second timeout guard for QR code generation (prevents infinite Initializing... spinner on cold starts)
  useEffect(() => {
    if (isQR || isConnected || (!isGenerating && isDisconnected)) {
      clearQrTimeout();
      return;
    }

    if (isGenerating && !qrTimeoutRef.current) {
      qrTimeoutRef.current = setTimeout(() => {
        qrTimeoutRef.current = null;
        cancelStartRequest();
        toast.warning(t('serverWakingUpRetry'), t('connectionTimeoutTitle'));
      }, QR_GENERATION_TIMEOUT_MS);
    }

    return () => {
      clearQrTimeout();
    };
  }, [isGenerating, isQR, isConnected, isDisconnected, cancelStartRequest, toast, t]);

  const handleGenerateQR = () => {
    clearQrTimeout();
    let activeId: string | undefined;
    try {
      const raw = localStorage.getItem('user_session');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.id) activeId = String(parsed.id);
      }
      if (!activeId) {
        const direct = localStorage.getItem('user_id');
        if (direct) activeId = String(direct);
      }
    } catch {}
    startSession(activeId);
  };

  return (
    <div className="max-w-2xl mx-auto w-full">
      <div className="bg-slate-800 rounded-2xl shadow-xl border border-slate-700 overflow-hidden">
        {/* Header */}
        <div className="bg-emerald-600/10 p-6 text-center border-b border-emerald-600/20">
          <MessageCircle className="w-12 h-12 mx-auto mb-3 text-emerald-500" />
          <h2 className="text-2xl font-bold tracking-tight text-white">{t('yourSession') || 'WhatsApp Session'}</h2>
          <p className="text-emerald-400/90 mt-1.5 text-sm font-medium flex items-center justify-center gap-1.5">
            <Lock className="w-3.5 h-3.5" />
            <span>{t('sessionIsolatedDesc') || 'Your WhatsApp session is completely private and isolated to your account.'}</span>
          </p>
        </div>

        <div className="p-6 sm:p-8">
          {/* Status Card */}
          <div className="mb-6 p-5 rounded-xl flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 border border-slate-700 bg-slate-900/60">
            <div className="flex items-center gap-4">
              <div className="p-3 bg-slate-800 rounded-full border border-slate-700 shrink-0">
                {isConnected ? (
                  <CheckCircle2 className="text-emerald-500 w-8 h-8" />
                ) : isQR ? (
                  <QrCode className="text-amber-500 w-8 h-8 animate-pulse" />
                ) : isConnecting ? (
                  <RefreshCw className="text-sky-500 w-8 h-8 animate-spin" />
                ) : (
                  <Shield className="text-slate-400 w-8 h-8" />
                )}
              </div>
              <div>
                <p className="text-xs font-bold uppercase tracking-wider text-slate-400">
                  {t('connectionStatus')}
                </p>
                <div className="flex flex-wrap items-center gap-2 mt-1">
                  <span className="text-lg font-semibold text-white capitalize">
                    {isConnected ? (
                      phone ? `${t('connectedAs')} +${phone}` : t('connected')
                    ) : isQR ? (
                      t('scanQR')
                    ) : isConnecting ? (
                      t('initializing')
                    ) : (
                      t('disconnected')
                    )}
                  </span>
                  {isConnected && (
                    <span className="inline-flex items-center gap-1 text-xs px-2.5 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                      {t('online')}
                    </span>
                  )}
                  {isConnecting && (
                    <span className="inline-flex items-center gap-1 text-xs px-2.5 py-0.5 rounded-full bg-sky-500/20 text-sky-400 border border-sky-500/30">
                      <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-ping"></span>
                      {t('initializing')}
                    </span>
                  )}
                </div>
                {isConnected && phone && (
                  <p className="text-xs text-slate-400 flex items-center gap-1 mt-1">
                    <Phone className="w-3 h-3 text-emerald-400" />
                    <span>+{phone}</span>
                  </p>
                )}
              </div>
            </div>

            {/* If Connected or in QR mode, show quick Disconnect button in header card */}
            {(isConnected || isQR) && (
              <button
                id="btn-quick-disconnect-session"
                onClick={disconnectSession}
                disabled={actionLoading === 'disconnect'}
                className="self-end sm:self-auto text-xs font-medium text-slate-400 hover:text-rose-400 border border-slate-700 hover:border-rose-500/30 bg-slate-800/80 px-3 py-1.5 rounded-lg transition-colors flex items-center gap-1.5"
                title={t('disconnectMySession')}
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>{actionLoading === 'disconnect' ? t('disconnecting') : t('disconnect')}</span>
              </button>
            )}
          </div>

          {/* QR Code Presentation */}
          {isQR && qrBase64 && (
            <div className="mb-8 flex flex-col items-center animate-in fade-in zoom-in duration-200">
              <div className="p-4 bg-white border-4 border-slate-700 rounded-2xl shadow-2xl">
                <img src={qrBase64} alt="WhatsApp QR Code" className="w-60 h-60" />
              </div>
              <div className="mt-4 flex items-center gap-2 text-sm text-slate-300 bg-slate-900/60 py-2 px-4 rounded-full border border-slate-700">
                <Smartphone className="w-4 h-4 text-emerald-400" />
                <span>{t('scanQR')}</span>
              </div>
            </div>
          )}

          {/* Primary Action Buttons */}
          <div className="space-y-4">
            {/* 1. DISCONNECTED State: Display single clear button "Generate My QR Code" */}
            {(isDisconnected || (isConnecting && !qrBase64)) && (
              <div className="flex flex-col gap-3">
                <button
                  id="btn-generate-my-qr"
                  onClick={handleGenerateQR}
                  disabled={actionLoading === 'start' || actionLoading === 'disconnect'}
                  className="w-full flex items-center justify-center gap-2.5 bg-emerald-600 hover:bg-emerald-500 active:bg-emerald-700 text-white font-semibold py-4 px-6 rounded-xl transition-all shadow-lg shadow-emerald-900/20 disabled:opacity-60 text-base"
                >
                  <QrCode className={`w-5 h-5 ${actionLoading === 'start' ? 'animate-spin' : ''}`} />
                  <span>
                    {actionLoading === 'start'
                      ? t('generatingQRAndChecking')
                      : t('generateMyQR')}
                  </span>
                </button>
              </div>
            )}

            {/* 2. QR Code Active State Actions */}
            {isQR && (
              <div className="flex flex-col sm:flex-row gap-3 pt-2">
                <button
                  id="btn-regenerate-qr"
                  onClick={handleGenerateQR}
                  disabled={actionLoading === 'start' || actionLoading === 'disconnect'}
                  className="flex-1 flex items-center justify-center gap-2 bg-slate-700 hover:bg-slate-600 text-slate-200 border border-slate-600 font-semibold py-3 px-4 rounded-xl transition-colors disabled:opacity-50 text-sm"
                >
                  <RefreshCw className={`w-4 h-4 ${actionLoading === 'start' ? 'animate-spin' : ''}`} />
                  <span>
                    {actionLoading === 'start'
                      ? t('generatingQRAndChecking')
                      : t('scanNewQR')}
                  </span>
                </button>
                <button
                  id="btn-cancel-qr"
                  onClick={disconnectSession}
                  disabled={actionLoading === 'disconnect' || actionLoading === 'start'}
                  className="flex-1 flex items-center justify-center gap-2 bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/30 font-semibold py-3 px-4 rounded-xl transition-colors disabled:opacity-50 text-sm"
                >
                  <LogOut className="w-4 h-4" />
                  <span>{actionLoading === 'disconnect' ? t('disconnecting') : t('cancelAndReset')}</span>
                </button>
              </div>
            )}

            {/* 3. CONNECTED State: Display "Disconnect My Session" and switch device options */}
            {isConnected && (
              <div className="flex flex-col sm:flex-row gap-4">
                <button
                  id="btn-disconnect-my-session"
                  onClick={disconnectSession}
                  disabled={actionLoading === 'disconnect' || actionLoading === 'start'}
                  className="flex-1 flex items-center justify-center gap-2 bg-rose-500/15 hover:bg-rose-500/25 text-rose-400 border border-rose-500/30 font-semibold py-3.5 px-4 rounded-xl transition-colors disabled:opacity-50 text-base"
                >
                  <LogOut className="w-5 h-5" />
                  <span>
                    {actionLoading === 'disconnect'
                      ? t('disconnecting')
                      : t('disconnectMySession')}
                  </span>
                </button>
                <button
                  id="btn-switch-device-qr"
                  onClick={handleGenerateQR}
                  disabled={actionLoading === 'start' || actionLoading === 'disconnect'}
                  className="flex-1 flex items-center justify-center gap-2 bg-slate-700 hover:bg-slate-600 text-slate-200 border border-slate-600 font-semibold py-3.5 px-4 rounded-xl transition-colors disabled:opacity-50 text-base"
                >
                  <QrCode className="w-5 h-5 text-emerald-400" />
                  <span>{actionLoading === 'start' ? t('generatingQRAndChecking') : t('switchDeviceNewQR')}</span>
                </button>
              </div>
            )}
          </div>

          {/* Informational Guidance Footer */}
          <div className="mt-6 pt-5 border-t border-slate-700/60 flex items-start gap-2.5 text-xs text-slate-400">
            <Info className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
            <p>
              {isDisconnected
                ? t('sessionIdleDesc')
                : t('sessionIsolatedDesc')}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
