import React, { useState, useRef } from 'react';
import { Send, Loader2, MessageSquare, ShieldAlert, Upload } from 'lucide-react';
import { API_BASE_URL } from '../config';
import { useLanguage } from '../context/LanguageContext';
import { useToast } from '../context/ToastContext';
import { sanitizeInternationalPhone, parseContactsCsv } from '../utils/phoneAndCsv';

const getSessionUser = () => { try { return JSON.parse(localStorage.getItem('user_session') || '{}'); } catch { return {}; } };

export default function SingleMessage() {
  const { t } = useLanguage();
  const toast = useToast();
  const user = getSessionUser();
  const isSuper = user.role === 'Super Admin';
  const hasPermission = isSuper || user.permissions?.canSendSingle !== false;

  const [phoneNumber, setPhoneNumber] = useState('');
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState<{ type: 'success' | 'error', text: string } | null>(null);
  const csvInputRef = useRef<HTMLInputElement>(null);

  const handleImportCsv = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (event) => {
      const text = (event.target?.result as string) || '';
      const contacts = parseContactsCsv(text);
      if (contacts.length === 0) {
        toast.warning(t('csvNoValidContacts'));
      } else {
        const first = contacts[0];
        setPhoneNumber(first.phone);
        if (first.message) {
          setMessage(first.message);
        }
        toast.info(`${t('csvFirstContactLoaded')}: +${first.phone}`);
      }
      if (csvInputRef.current) {
        csvInputRef.current.value = '';
      }
    };
    reader.readAsText(file, 'UTF-8');
  };

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    if (!hasPermission) {
      const permMsg = t('noSinglePermission');
      setStatus({ type: 'error', text: permMsg });
      toast.error(`[Error: 403] ${permMsg}`, {
        status: 403,
        url: `${API_BASE_URL}/api/messages/single`,
        message: permMsg,
        actionName: 'Single Message Dispatch'
      });
      return;
    }

    const formattedPhone = sanitizeInternationalPhone(phoneNumber);
    if (formattedPhone.length < 7) {
      const invalidMsg = t('invalidPhoneNumber');
      setStatus({ type: 'error', text: invalidMsg });
      toast.warning(invalidMsg);
      return;
    }

    setLoading(true);
    setStatus(null);

    try {
      const activeUser = getSessionUser();
      const res = await fetch(`${API_BASE_URL}/api/messages/single`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-user-id': activeUser.id || localStorage.getItem('user_id') || '',
          'x-user-email': activeUser.email || '',
          'Authorization': `Bearer ${localStorage.getItem('auth_token') || activeUser.id || ''}`
        },
        body: JSON.stringify({
          userId: activeUser.id || localStorage.getItem('user_id'),
          to: `${formattedPhone}@s.whatsapp.net`,
          message
        })
      });

      if (res.ok || res.status === 202) {
        const successText = t('messageSentSuccess');
        setStatus({ type: 'success', text: successText });
        toast.success(successText);
        setPhoneNumber('');
        setMessage('');
      } else {
        let errorMessage = t('messageSendFailed');
        let rawError: any = {};
        try {
          rawError = await res.json();
          errorMessage = rawError.error || errorMessage;
        } catch {
          errorMessage = `Server Error: ${res.status}`;
        }
        const fullErr = `[Error: ${res.status}] ${errorMessage}`;
        setStatus({ type: 'error', text: fullErr });
        toast.error(fullErr, {
          status: res.status,
          url: `${API_BASE_URL}/api/messages/single`,
          message: errorMessage,
          rawError,
          actionName: 'Single Message Dispatch'
        });
      }
    } catch (err: any) {
      const errText = err.message || t('messageSendFailed');
      setStatus({ type: 'error', text: `[${t('networkError')}] ${errText}` });
      toast.error(`[${t('networkError')}] ${errText}`, {
        status: 0,
        url: `${API_BASE_URL}/api/messages/single`,
        message: errText,
        rawError: err,
        actionName: 'Single Message Dispatch'
      });
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="max-w-2xl mx-auto w-full">
      <div className="bg-slate-800 rounded-2xl shadow-xl border border-slate-700 overflow-hidden">
        <div className="p-6 border-b border-slate-700 bg-slate-900/50 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <MessageSquare className="text-emerald-500 w-6 h-6" />
            <h3 className="text-lg font-bold text-white">{t('sendSingleMessage')}</h3>
          </div>
          <div>
            <button
              type="button"
              id="btn-single-import-csv"
              onClick={() => csvInputRef.current?.click()}
              disabled={loading || !hasPermission}
              className="inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-emerald-400 border border-slate-700 rounded-lg transition-colors disabled:opacity-50"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>{t('importFromCsv')}</span>
            </button>
            <input
              type="file"
              ref={csvInputRef}
              accept=".txt,.csv"
              className="hidden"
              onChange={handleImportCsv}
              disabled={loading || !hasPermission}
            />
          </div>
        </div>
        
        <form onSubmit={handleSendMessage} className="p-8 space-y-6">
          {!hasPermission && (
            <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-300 text-sm flex items-center gap-2.5">
              <ShieldAlert className="w-5 h-5 text-amber-400 shrink-0" />
              <span>{t('noSinglePermission')}</span>
            </div>
          )}

          {status && (
            <div className={`p-4 rounded-xl text-sm font-medium border ${
              status.type === 'success' 
                ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20' 
                : 'bg-rose-500/10 text-rose-400 border-rose-500/20'
            }`}>
              {status.text}
            </div>
          )}

          <div>
            <label className="block text-sm font-semibold text-slate-400 mb-2">
              {t('recipientPhone')}
            </label>
            <div className="relative">
              <span className="absolute rtl:right-4 ltr:left-4 top-1/2 -translate-y-1/2 text-slate-500">+</span>
              <input
                type="text"
                required
                disabled={loading}
                placeholder="962790000000 / 51999888777 / 971501234567"
                className="w-full rtl:pr-8 rtl:pl-4 ltr:pl-8 ltr:pr-4 py-3 bg-slate-900/50 border border-slate-700 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500 text-white placeholder-slate-600 disabled:opacity-50"
                value={phoneNumber}
                onChange={(e) => setPhoneNumber(e.target.value)}
              />
            </div>
          </div>

          <div>
            <label className="block text-sm font-semibold text-slate-400 mb-2">
              {t('messageContent')}
            </label>
            <textarea
              required
              rows={5}
              disabled={loading}
              placeholder={t('typeMessagePlaceholder')}
              className="w-full px-4 py-3 bg-slate-900/50 border border-slate-700 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-500 text-white placeholder-slate-600 resize-none disabled:opacity-50"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
            />
          </div>

          <button
            type="submit"
            id="btn-send-single-message"
            disabled={loading || !phoneNumber || !message || !hasPermission}
            title={!hasPermission ? t('noSinglePermission') : undefined}
            className="w-full bg-emerald-600 hover:bg-emerald-500 text-white font-semibold py-3.5 px-4 rounded-xl transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 shadow-lg shadow-emerald-900/20"
          >
            {loading ? <Loader2 className="w-5 h-5 animate-spin" /> : <Send className="w-5 h-5" />}
            <span>{loading ? t('sendingSingleMessage') : t('sendMessage')}</span>
          </button>
        </form>
      </div>
    </div>
  );
}
