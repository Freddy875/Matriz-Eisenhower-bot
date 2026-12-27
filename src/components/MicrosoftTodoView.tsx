import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Link2, Send, Unlink } from 'lucide-react';
import { apiFetch } from '../lib/api';

interface MicrosoftTodoViewProps {
  configured: boolean;
  missingSecrets: string[];
  connected: boolean;
  msSyncWarning?: string | null;
  isAdmin: boolean;
  redirectUri: string;
  selectedDate: string;
  onRefreshMe: () => Promise<void>;
  onExportMicrosoft: () => Promise<void>;
  exporting: boolean;
  statusMessage: string | null;
  errorMessage: string | null;
}

export function MicrosoftTodoView({
  configured,
  missingSecrets,
  connected,
  msSyncWarning = null,
  isAdmin,
  redirectUri,
  selectedDate,
  onRefreshMe,
  onExportMicrosoft,
  exporting,
  statusMessage,
  errorMessage,
}: MicrosoftTodoViewProps) {
  const [connecting, setConnecting] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [oauthError, setOauthError] = useState<string | null>(null);
  const [copiedUri, setCopiedUri] = useState(false);
  const popupRef = useRef<Window | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const stopPolling = () => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (connected && connecting) {
      stopPolling();
      setConnecting(false);
    }
  }, [connected, connecting]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (!popupRef.current || event.source !== popupRef.current) return;

      if (event.data?.type === 'MS_OAUTH_SUCCESS') {
        stopPolling();
        popupRef.current = null;
        setConnecting(false);
        setOauthError(null);
        void onRefreshMe();
      } else if (event.data?.type === 'MS_OAUTH_ERROR') {
        stopPolling();
        popupRef.current = null;
        setConnecting(false);
        setOauthError(event.data.error || 'No se pudo conectar tu cuenta de Microsoft.');
      }
    };

    const handleReturnRefresh = () => {
      if (document.visibilityState === 'visible') {
        void onRefreshMe();
      }
    };

    window.addEventListener('message', handleMessage);
    window.addEventListener('focus', handleReturnRefresh);
    document.addEventListener('visibilitychange', handleReturnRefresh);
    return () => {
      window.removeEventListener('message', handleMessage);
      window.removeEventListener('focus', handleReturnRefresh);
      document.removeEventListener('visibilitychange', handleReturnRefresh);
      stopPolling();
    };
  }, [onRefreshMe]);

  const handleConnect = async () => {
    setOauthError(null);
    setConnecting(true);
    try {
      const { url } = await apiFetch<{ url: string }>('/api/ms/auth-url');
      const popup = window.open(url, 'ms_oauth_popup', 'width=600,height=700');
      if (!popup) {
        setConnecting(false);
        setOauthError('Tu navegador bloqueó la ventana emergente. Permite ventanas emergentes e intenta de nuevo.');
        return;
      }

      popupRef.current = popup;
      stopPolling();
      pollTimerRef.current = window.setInterval(() => {
        if (!popup.closed) return;
        stopPolling();
        popupRef.current = null;
        setConnecting(false);
        void onRefreshMe();
      }, 500);
    } catch (err) {
      setConnecting(false);
      setOauthError(err instanceof Error ? err.message : 'No se pudo iniciar la conexión con Microsoft.');
    }
  };

  const handleDisconnect = async () => {
    setOauthError(null);
    setDisconnecting(true);
    try {
      await apiFetch('/api/ms/disconnect', { method: 'POST' });
      await onRefreshMe();
    } catch (err) {
      setOauthError(err instanceof Error ? err.message : 'No se pudo desconectar Microsoft To Do.');
    } finally {
      setDisconnecting(false);
    }
  };

  const handleCopyRedirectUri = async () => {
    if (!redirectUri) return;
    await navigator.clipboard.writeText(redirectUri);
    setCopiedUri(true);
    window.setTimeout(() => setCopiedUri(false), 2000);
  };

  return (
    <div className="flex flex-col gap-[25px] max-w-[820px]">
      <div className="flex flex-col gap-[10px]">
        <h1 className="text-[40px] font-bold leading-tight text-[#E5172B]">
          Microsoft To Do
        </h1>
        <p className="text-[16px] text-white">
          Exporta tus actividades a la lista "Matriz Eisenhower" en Microsoft To Do y sincroniza las completadas en ambos sentidos. No cuesta tokens.
        </p>
        <p className="text-[16px] text-white">
          ❗ urgente · ⭐ importante
        </p>
      </div>

      {!configured ? (
        <section className="eisenhower-card p-[30px] flex flex-col gap-[15px]">
          <h2 className="text-[28px] font-bold text-[#E5172B]">Falta configurar</h2>
          <p className="text-[16px] text-white">
            La integración con Microsoft To Do todavía no tiene configurados sus secretos en el servidor. El resto de la aplicación sigue funcionando normalmente.
          </p>
          {isAdmin && missingSecrets.length > 0 && (
            <p className="text-[16px] text-white">
              Faltan en Settings &gt; Secrets: {missingSecrets.join(', ')}.
            </p>
          )}
        </section>
      ) : (
        <section className="eisenhower-card p-[30px] flex flex-col gap-[20px]">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-[15px]">
            <div className="flex flex-col gap-[6px]">
              <h2 className="text-[28px] font-bold text-[#E5172B]">
                {connected ? 'Cuenta conectada' : 'Conecta tu cuenta'}
              </h2>
              <p className="text-[16px] text-white">
                {connected
                  ? 'Tu cuenta de Microsoft (personal o de trabajo) está lista para recibir tus actividades sin duplicados.'
                  : 'Funciona con cuentas personales (Outlook, Hotmail) o cuentas de trabajo y escuela.'}
              </p>
            </div>
          </div>

          {msSyncWarning && (
            <div role="alert" className="border-2 border-[#E5172B] bg-[#141414] rounded-[10px] p-[15px] text-[15px] text-white">
              {msSyncWarning}
            </div>
          )}

          {oauthError && (
            <div role="alert" className="border-2 border-[#E5172B] bg-black rounded-[10px] p-[15px] text-[16px] text-white">
              {oauthError}
            </div>
          )}

          {statusMessage && (
            <div role="status" className="border-2 border-[#E5172B] bg-black rounded-[10px] p-[15px] text-[16px] text-white">
              {statusMessage}
            </div>
          )}

          {errorMessage && (
            <div role="alert" className="border-2 border-[#E5172B] bg-black rounded-[10px] p-[15px] flex flex-col sm:flex-row sm:items-center justify-between gap-[15px]">
              <span className="text-[16px] text-white">{errorMessage}</span>
              <button
                type="button"
                onClick={() => void onExportMicrosoft()}
                disabled={exporting}
                className="eisenhower-btn-outline px-[15px] shrink-0"
              >
                Reintentar
              </button>
            </div>
          )}

          <div className="flex flex-wrap gap-[15px]">
            {!connected ? (
              <button
                type="button"
                onClick={() => void handleConnect()}
                disabled={connecting}
                className="eisenhower-btn px-[20px] flex items-center gap-[10px]"
              >
                <Link2 size={18} strokeWidth={2} />
                <span>{connecting ? 'Abriendo Microsoft...' : 'Conectar con Microsoft'}</span>
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => void onExportMicrosoft()}
                  disabled={exporting}
                  className="eisenhower-btn px-[20px] flex items-center gap-[10px]"
                >
                  <Send size={18} strokeWidth={2} />
                  <span>
                    {exporting
                      ? 'Enviando...'
                      : `Enviar actividades pendientes (${selectedDate})`}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleDisconnect()}
                  disabled={disconnecting}
                  className="eisenhower-btn-outline px-[20px] flex items-center gap-[10px]"
                >
                  <Unlink size={18} strokeWidth={2} />
                  <span>{disconnecting ? 'Desconectando...' : 'Desconectar cuenta'}</span>
                </button>
              </>
            )}
          </div>

          <div className="pt-[15px] border-t-2 border-[#E5172B]/40 flex flex-col gap-[8px] text-[16px] text-white">
            <span>Permisos usados: Tasks.ReadWrite y offline_access (tokens cifrados en el servidor).</span>
            <span>Cada actividad guarda su identificador de Microsoft To Do para nunca duplicarse al exportar de nuevo.</span>
          </div>
        </section>
      )}

      {isAdmin && redirectUri && (
        <section className="eisenhower-card p-[25px] flex flex-col gap-[15px]">
          <h2 className="text-[24px] font-bold text-[#E5172B]">
            URI de redirección (solo administrador)
          </h2>
          <p className="text-[15px] text-white/85">
            Registra esta dirección exacta en tu aplicación de Microsoft Entra ID / Azure (Autenticación &gt; Web &gt; URI de redirección):
          </p>
          <div className="bg-black border-2 border-[#E5172B]/70 rounded-[10px] p-[15px] flex flex-col sm:flex-row sm:items-center justify-between gap-[15px]">
            <span className="text-[15px] text-white break-all">{redirectUri}</span>
            <button
              type="button"
              onClick={() => void handleCopyRedirectUri()}
              aria-label="Copiar URI de redirección de Microsoft"
              className="eisenhower-btn-outline px-[15px] flex items-center justify-center gap-[8px] shrink-0"
            >
              {copiedUri ? <Check size={18} strokeWidth={2} /> : <Copy size={18} strokeWidth={2} />}
              <span>{copiedUri ? 'Copiado' : 'Copiar'}</span>
            </button>
          </div>
        </section>
      )}
    </div>
  );
}
