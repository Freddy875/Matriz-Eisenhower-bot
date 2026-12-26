import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Check, Copy, ExternalLink, Link2, RefreshCw, Unlink } from 'lucide-react';
import { apiFetch } from '../lib/api';

interface TelegramViewProps {
  configured: boolean;
  missingSecrets: string[];
  linked: boolean;
  telegramUsername: string | null;
  webhookUrl: string;
  isPreviewEnvironment?: boolean;
  onRefreshMe: () => Promise<void>;
}

const BOT_HANDLE = '@MatrizEisenhower_bot';
const STATIC_BOT_QR_PATH = '/assets/aistudio/image_bb2aa605.png';

export function TelegramView({
  configured,
  missingSecrets,
  linked,
  telegramUsername,
  webhookUrl,
  isPreviewEnvironment = false,
  onRefreshMe,
}: TelegramViewProps) {
  const [generating, setGenerating] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const [syncingWebhook, setSyncingWebhook] = useState(false);
  const [linkData, setLinkData] = useState<{
    code: string;
    url: string;
    botUsername: string;
    expiresAt: string;
    webhookSynced?: boolean;
  } | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [copiedTarget, setCopiedTarget] = useState<'link' | 'code' | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Countdown timer for 10-minute expiration
  useEffect(() => {
    if (!linkData) {
      setSecondsLeft(0);
      return;
    }
    const updateTimer = () => {
      const rem = Math.max(0, Math.floor((Date.parse(linkData.expiresAt) - Date.now()) / 1000));
      setSecondsLeft(rem);
    };
    updateTimer();
    const id = window.setInterval(updateTimer, 1000);
    return () => window.clearInterval(id);
  }, [linkData]);

  // Generate scannable QR code for the exact one-time deep link
  useEffect(() => {
    if (!linkData?.url) {
      setQrDataUrl(null);
      return;
    }
    let cancelled = false;
    QRCode.toDataURL(linkData.url, {
      width: 240,
      margin: 2,
      color: {
        dark: '#000000',
        light: '#FFFFFF',
      },
      errorCorrectionLevel: 'M',
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [linkData?.url]);

  const handleGenerateLink = async () => {
    setError(null);
    setStatusMsg(null);
    setGenerating(true);
    try {
      const data = await apiFetch<{
        code: string;
        url: string;
        botUsername: string;
        expiresAt: string;
        webhookSynced?: boolean;
      }>('/api/telegram/link', { method: 'POST' });
      setLinkData(data);
      if (data.webhookSynced) {
        setStatusMsg('Código de 8 dígitos generado y webhook de @MatrizEisenhower_bot verificado.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo generar el código de Telegram.');
    } finally {
      setGenerating(false);
    }
  };

  const handleSyncWebhook = async () => {
    setError(null);
    setStatusMsg(null);
    setSyncingWebhook(true);
    try {
      await apiFetch('/api/telegram/sync-webhook', { method: 'POST' });
      setStatusMsg('Webhook activado. Ahora @MatrizEisenhower_bot responderá al presionar Start.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo activar el webhook.');
    } finally {
      setSyncingWebhook(false);
    }
  };

  const handleUnlink = async () => {
    setError(null);
    setStatusMsg(null);
    setUnlinking(true);
    try {
      await apiFetch('/api/telegram/unlink', { method: 'POST' });
      setLinkData(null);
      await onRefreshMe();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo desconectar Telegram.');
    } finally {
      setUnlinking(false);
    }
  };

  const handleCopy = async (target: 'link' | 'code', value: string) => {
    await navigator.clipboard.writeText(value);
    setCopiedTarget(target);
    window.setTimeout(() => setCopiedTarget(null), 2000);
  };

  const mins = Math.floor(secondsLeft / 60);
  const secs = String(secondsLeft % 60).padStart(2, '0');
  const displayBotHandle = linkData?.botUsername ? `@${linkData.botUsername}` : BOT_HANDLE;
  const formattedCode = linkData?.code
    ? `${linkData.code.slice(0, 4)} ${linkData.code.slice(4)}`
    : null;

  return (
    <div className="flex flex-col gap-[25px] max-w-[900px]">
      <div className="flex flex-col gap-[10px]">
        <h1 className="text-[40px] font-bold leading-tight text-[#E5172B]">
          Conectar Telegram
        </h1>
        <p className="text-[16px] text-white">
          Conecta tu cuenta con {BOT_HANDLE} usando el código QR, el enlace o tu código único de 8 dígitos. Todo se guarda en la misma base de datos y saldo de tokens en tiempo real.
        </p>
      </div>

      {!configured ? (
        <section className="eisenhower-card p-[30px] flex flex-col gap-[20px]">
          <div className="flex flex-col md:flex-row items-start gap-[25px]">
            <div className="bg-white rounded-[20px] p-[15px] flex flex-col items-center gap-[10px] shrink-0 mx-auto md:mx-0">
              <img
                src={STATIC_BOT_QR_PATH}
                alt={`Código QR de ${BOT_HANDLE}`}
                referrerPolicy="no-referrer"
                className="w-[210px] h-[210px] object-contain rounded-[10px]"
              />
              <span className="text-[16px] font-bold text-black">{BOT_HANDLE}</span>
            </div>

            <div className="flex flex-col gap-[15px] flex-1">
              <h2 className="text-[28px] font-bold text-[#E5172B]">Falta configurar</h2>
              <p className="text-[16px] text-white">
                Por eso al presionar Start en {BOT_HANDLE} todavía no responde ni pide código: aún faltan los secretos de Telegram en el servidor.
              </p>
              {missingSecrets.length > 0 && (
                <p className="text-[16px] text-white">
                  Agrega en Settings &gt; Secrets: {missingSecrets.join(' y ')}. En cuanto los guardes, el servidor conectará automáticamente el webhook con {BOT_HANDLE}.
                </p>
              )}
              <p className="text-[14px] text-white/80 break-all">
                Webhook: {webhookUrl}
              </p>
              <a
                href="https://t.me/MatrizEisenhower_bot"
                target="_blank"
                rel="noopener noreferrer"
                className="eisenhower-btn-outline px-[20px] inline-flex items-center justify-center gap-[10px] w-fit no-underline"
              >
                <ExternalLink size={18} strokeWidth={2} />
                <span>Abrir {BOT_HANDLE}</span>
              </a>
            </div>
          </div>
        </section>
      ) : (
        <section className="eisenhower-card p-[30px] flex flex-col gap-[25px]">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-[15px]">
            <div className="flex flex-col gap-[6px]">
              <h2 className="text-[28px] font-bold text-[#E5172B]">
                {linked ? `Conectado con ${displayBotHandle}` : `Conectar con ${displayBotHandle}`}
              </h2>
              <p className="text-[16px] text-white">
                {linked
                  ? `Tu cuenta está vinculada con ${telegramUsername || 'tu chat de Telegram'}.`
                  : 'Genera un código único de 8 dígitos (vence en 10 minutos). Escanea el QR, copia el enlace o escríbelo en el chat después de presionar Start.'}
              </p>
            </div>

            <div className="flex flex-wrap gap-[10px] shrink-0">
              {!isPreviewEnvironment && (
                <button
                  type="button"
                  onClick={() => void handleSyncWebhook()}
                  disabled={syncingWebhook}
                  className="eisenhower-btn-outline px-[15px] flex items-center gap-[8px]"
                >
                  <RefreshCw size={18} strokeWidth={2} />
                  <span>{syncingWebhook ? 'Verificando...' : 'Verificar webhook'}</span>
                </button>
              )}

              {linked && (
                <button
                  type="button"
                  onClick={() => void handleUnlink()}
                  disabled={unlinking}
                  className="eisenhower-btn-outline px-[15px] flex items-center gap-[8px]"
                >
                  <Unlink size={18} strokeWidth={2} />
                  <span>{unlinking ? 'Desconectando...' : 'Desconectar Telegram'}</span>
                </button>
              )}
            </div>
          </div>

          {error && (
            <div role="alert" className="border-2 border-[#E5172B] bg-black rounded-[10px] p-[15px] text-[16px] text-white">
              {error}
            </div>
          )}

          {statusMsg && (
            <div role="status" className="border-2 border-[#E5172B] bg-black rounded-[10px] p-[15px] text-[16px] text-white">
              {statusMsg}
            </div>
          )}

          {/* QR + 8-digit Code & Link Card */}
          <div className="border-2 border-[#E5172B] bg-black rounded-[20px] p-[25px] flex flex-col md:flex-row items-center md:items-start gap-[25px]">
            {/* QR Block */}
            <div className="bg-white rounded-[20px] p-[15px] flex flex-col items-center gap-[10px] shrink-0">
              {qrDataUrl ? (
                <img
                  src={qrDataUrl}
                  alt={`Código QR para conectar con ${displayBotHandle}`}
                  className="w-[220px] h-[220px] object-contain"
                />
              ) : (
                <img
                  src={STATIC_BOT_QR_PATH}
                  alt={`Código QR de ${displayBotHandle}`}
                  referrerPolicy="no-referrer"
                  className="w-[220px] h-[220px] object-contain rounded-[10px]"
                />
              )}
              <span className="text-[16px] font-bold text-black">{displayBotHandle}</span>
            </div>

            {/* Code + Link Controls */}
            <div className="flex flex-col gap-[15px] flex-1 w-full">
              {!linkData ? (
                <div className="flex flex-col gap-[15px]">
                  <p className="text-[16px] text-white">
                    Genera tu código único de 8 dígitos para conectar {displayBotHandle} con tu cuenta. El QR se actualizará automáticamente con tu enlace directo.
                  </p>
                  <div className="flex flex-wrap gap-[15px]">
                    <button
                      type="button"
                      onClick={() => void handleGenerateLink()}
                      disabled={generating}
                      className="eisenhower-btn px-[20px] flex items-center gap-[10px]"
                    >
                      <Link2 size={18} strokeWidth={2} />
                      <span>{generating ? 'Generando código...' : 'Generar código y enlace'}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-[10px]">
                    <span className="text-[16px] text-white">Código de conexión (8 dígitos)</span>
                    <span className="text-[16px] text-white tabular-nums">
                      {secondsLeft > 0 ? `Vence en ${mins}:${secs}` : 'Código vencido, genera otro'}
                    </span>
                  </div>

                  <div className="bg-[#141414] border-2 border-[#E5172B] rounded-[15px] p-[15px] flex flex-wrap items-center justify-between gap-[15px]">
                    <span className="text-[32px] font-bold tracking-widest text-white tabular-nums">
                      {formattedCode}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleCopy('code', linkData.code)}
                      aria-label="Copiar código de 8 dígitos"
                      className="eisenhower-btn-outline px-[15px] flex items-center gap-[8px]"
                    >
                      {copiedTarget === 'code' ? (
                        <Check size={18} strokeWidth={2} />
                      ) : (
                        <Copy size={18} strokeWidth={2} />
                      )}
                      <span>{copiedTarget === 'code' ? 'Copiado' : 'Copiar código'}</span>
                    </button>
                  </div>

                  <div className="flex flex-col gap-[8px]">
                    <span className="text-[14px] text-white/80">Enlace directo al bot:</span>
                    <div className="p-[12px] bg-[#141414] border-2 border-[#E5172B]/60 rounded-[10px] break-all text-[15px] text-white">
                      {linkData.url}
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-[12px]">
                    <a
                      href={linkData.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="eisenhower-btn px-[18px] flex items-center gap-[10px] no-underline"
                    >
                      <ExternalLink size={18} strokeWidth={2} />
                      <span>Abrir {displayBotHandle}</span>
                    </a>

                    <button
                      type="button"
                      onClick={() => void handleCopy('link', linkData.url)}
                      aria-label="Copiar enlace de conexión"
                      className="eisenhower-btn-outline px-[18px] flex items-center gap-[10px]"
                    >
                      {copiedTarget === 'link' ? (
                        <Check size={18} strokeWidth={2} />
                      ) : (
                        <Copy size={18} strokeWidth={2} />
                      )}
                      <span>{copiedTarget === 'link' ? 'Enlace copiado' : 'Copiar enlace'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleGenerateLink()}
                      disabled={generating}
                      aria-label="Generar otro código de 8 dígitos"
                      className="eisenhower-btn-outline px-[18px] flex items-center gap-[10px]"
                    >
                      <RefreshCw size={18} strokeWidth={2} />
                      <span>{generating ? 'Generando...' : 'Generar otro'}</span>
                    </button>
                  </div>

                  <p className="text-[14px] text-white/80">
                    Si escaneas el QR o abres el enlace, presiona Start en {displayBotHandle} para conectarte al instante. Si abres el bot manualmente, presiona Start y escribe los 8 dígitos.
                  </p>
                </>
              )}
            </div>
          </div>

          <div className="pt-[15px] border-t-2 border-[#E5172B]/40 flex flex-col gap-[10px]">
            <h3 className="text-[24px] font-bold text-[#E5172B]">Qué puedes hacer en {BOT_HANDLE}</h3>
            <ul className="flex flex-col gap-[8px] text-[16px] text-white list-disc pl-[20px]">
              <li>Mandar texto, notas de voz o fotos de listas para clasificar actividades en tiempo real.</li>
              <li>Tu conexión es permanente: se mantiene al cerrar sesión o actualizar la app hasta que presiones "Desconectar Telegram".</li>
              <li>Escribir /hoy para ver tu matriz, /premium para consultar los datos de transferencia y /ayuda para ver los botones rápidos.</li>
              <li>Enviar tus actividades pendientes directo a Microsoft To Do desde el chat.</li>
            </ul>
          </div>
        </section>
      )}
    </div>
  );
}
