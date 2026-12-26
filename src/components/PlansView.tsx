import { useRef, useState, type ChangeEvent } from 'react';
import { Check, Copy, Upload } from 'lucide-react';
import { TOKEN_CONFIG, type TokenSnapshot } from '../config/tokens';
import { apiFetch } from '../lib/api';
import { compressImageToDataUrl } from '../lib/imageCompression';

export interface BankDetailsDoc {
  bankName: string;
  clabe: string;
  accountHolder: string;
  concept: string;
  amountMxn: number;
}

export interface PaymentRecord {
  id: string;
  userId: string;
  userEmail: string;
  userName: string;
  amountMxn: number;
  status: 'pending' | 'approved' | 'rejected';
  proofDataUrl: string | null;
  rejectionReason: string;
  source: 'app' | 'telegram';
  createdAtText: string;
}

interface PlansViewProps {
  tokens: TokenSnapshot | null;
  bankDetails: BankDetailsDoc | null;
  bankMissingFields?: string[];
  userPayments: PaymentRecord[];
}

export function PlansView({
  tokens,
  bankDetails,
  bankMissingFields = [],
  userPayments,
}: PlansViewProps) {
  const [copiedField, setCopiedField] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadMsg, setUploadMsg] = useState<string | null>(null);
  const [uploadErr, setUploadErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const isPremium = Boolean(tokens && (tokens.plan === 'premium' || tokens.isAdmin));

  const copyValue = async (key: string, value: string) => {
    await navigator.clipboard.writeText(value);
    setCopiedField(key);
    window.setTimeout(() => setCopiedField(null), 2000);
  };

  const handleSelectProof = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setUploadErr(null);
    setUploadMsg(null);
    setUploading(true);

    try {
      // Compress strictly below 700 KB (using 620 KB ceiling for extra safety)
      const compressed = await compressImageToDataUrl(file, 620 * 1024, 1400);
      await apiFetch('/api/payments/submit', {
        method: 'POST',
        body: JSON.stringify({ proofDataUrl: compressed.dataUrl }),
      });
      setUploadMsg(
        'Comprobante enviado correctamente. Ahora está En revisión y te avisaremos aquí y en Telegram cuando se valide.',
      );
    } catch (err) {
      setUploadErr(err instanceof Error ? err.message : 'No se pudo subir el comprobante.');
    } finally {
      setUploading(false);
    }
  };

  const statusLabel = (status: PaymentRecord['status']) => {
    if (status === 'approved') return 'Aprobado';
    if (status === 'rejected') return 'Rechazado';
    return 'En revisión';
  };

  return (
    <div className="flex flex-col gap-[30px] max-w-[1000px]">
      <div className="flex flex-col gap-[10px]">
        <h1 className="text-[40px] font-bold leading-tight text-[#E5172B]">Planes</h1>
        <p className="text-[16px] text-white">
          Tu plan actual:{' '}
          {tokens?.isAdmin
            ? 'Premium permanente (Administrador)'
            : isPremium
              ? `Premium${tokens?.premiumUntil ? ` (activo hasta el ${new Date(tokens.premiumUntil).toLocaleDateString('es-MX')})` : ''}`
              : 'Gratis'}
          .
        </p>
      </div>

      {/* Plan Comparison */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-[25px]">
        <article className="eisenhower-card p-[30px] flex flex-col gap-[20px]">
          <div className="flex flex-col gap-[8px]">
            <h2 className="text-[28px] font-bold text-[#E5172B]">Plan Gratis</h2>
            <p className="text-[24px] font-bold text-white tabular-nums">$0 MXN</p>
          </div>

          <ul className="flex flex-col gap-[12px] text-[16px] text-white list-disc pl-[20px]">
            <li>{TOKEN_CONFIG.plans.free.dailyLimit} tokens al día (se recargan a las 24 horas del primer uso).</li>
            <li>{TOKEN_CONFIG.plans.free.weeklyLimit} tokens a la semana (se recargan a los 7 días del primer uso).</li>
            <li>Clasificación por texto, voz e imagen desde la app y Telegram.</li>
            <li>Edición manual, mover categorías, completar, eliminar y exportar a Microsoft To Do gratis.</li>
            <li>Escuchar respuestas gratis en la app.</li>
          </ul>
        </article>

        <article className="eisenhower-featured p-[30px] flex flex-col gap-[20px]">
          <div className="flex flex-col gap-[8px]">
            <h2 className="text-[28px] font-bold text-[#E5172B]">Plan Premium</h2>
            <p className="text-[24px] font-bold text-white tabular-nums">
              ${TOKEN_CONFIG.plans.premium.priceMxn} pesos mexicanos por {TOKEN_CONFIG.plans.premium.durationDays} días
            </p>
            <p className="text-[18px] text-white border-2 border-[#E5172B] bg-black rounded-[10px] p-[12px]">
              {TOKEN_CONFIG.plans.premium.highlightText}
            </p>
          </div>

          <ul className="flex flex-col gap-[12px] text-[16px] text-white list-disc pl-[20px]">
            <li>{TOKEN_CONFIG.plans.premium.dailyLimit} tokens al día (4 veces más que Gratis).</li>
            <li>{TOKEN_CONFIG.plans.premium.weeklyLimit} tokens a la semana (5 veces más que Gratis).</li>
            <li>Mismo saldo compartido entre la app web y Telegram en tiempo real.</li>
            <li>Activación manual verificada por transferencia bancaria (sin cargos automáticos).</li>
            <li>Todas las funciones de matriz, dictado, imagen y Microsoft To Do incluidas.</li>
          </ul>
        </article>
      </div>

      {/* Bank Transfer Section */}
      <section className="eisenhower-card p-[30px] flex flex-col gap-[20px]">
        <h2 className="text-[28px] font-bold text-[#E5172B]">
          Cómo activar Plan Premium por transferencia
        </h2>

        <ol className="grid grid-cols-1 md:grid-cols-3 gap-[15px] list-none p-0 m-0">
          <li className="bg-black border-2 border-[#E5172B]/70 rounded-[10px] p-[15px] text-[16px] text-white">
            1. Haz la transferencia.
          </li>
          <li className="bg-black border-2 border-[#E5172B]/70 rounded-[10px] p-[15px] text-[16px] text-white">
            2. Sube tu comprobante.
          </li>
          <li className="bg-black border-2 border-[#E5172B]/70 rounded-[10px] p-[15px] text-[16px] text-white">
            3. Espera la aprobación.
          </li>
        </ol>

        {!bankDetails || !bankDetails.bankName || !bankDetails.clabe || !bankDetails.accountHolder ? (
          <div className="border-2 border-[#E5172B] bg-black rounded-[10px] p-[15px] flex flex-col gap-[8px]">
            <p className="text-[16px] text-white">
              Faltan datos bancarios por configurar en los Secrets del servidor.
            </p>
            {bankMissingFields.length > 0 && (
              <p className="text-[15px] text-white/85">
                Falta configurar: {bankMissingFields.join(', ')}.
              </p>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-[15px]">
            {[
              { key: 'bank', label: 'Banco', value: bankDetails.bankName },
              { key: 'clabe', label: 'CLABE', value: bankDetails.clabe },
              { key: 'holder', label: 'Nombre del titular', value: bankDetails.accountHolder },
              {
                key: 'amount',
                label: 'Precio',
                value: `$${bankDetails.amountMxn} pesos mexicanos por ${TOKEN_CONFIG.payment.durationDays} días`,
              },
              {
                key: 'concept',
                label: 'Concepto sugerido',
                value: bankDetails.concept || TOKEN_CONFIG.payment.defaultConcept,
              },
            ].map((row) => (
              <div
                key={row.key}
                className="bg-black border-2 border-[#E5172B]/70 rounded-[10px] p-[15px] flex items-center justify-between gap-[15px]"
              >
                <div className="flex flex-col gap-[4px] min-w-0">
                  <span className="text-[14px] text-white/75">{row.label}</span>
                  <span className="text-[16px] text-white break-all">{row.value}</span>
                </div>
                <button
                  type="button"
                  onClick={() => void copyValue(row.key, row.value)}
                  aria-label={`Copiar ${row.label}`}
                  className="eisenhower-btn-outline px-[14px] flex items-center gap-[8px] shrink-0"
                >
                  {copiedField === row.key ? (
                    <Check size={18} strokeWidth={2} />
                  ) : (
                    <Copy size={18} strokeWidth={2} />
                  )}
                  <span>{copiedField === row.key ? 'Copiado' : 'Copiar'}</span>
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Upload Proof */}
        <div className="pt-[20px] border-t-2 border-[#E5172B]/40 flex flex-col gap-[15px]">
          <h3 className="text-[24px] font-bold text-[#E5172B]">Subir comprobante de pago</h3>
          <p className="text-[16px] text-white">
            Sube la captura de tu transferencia. La imagen se comprime automáticamente a menos de 700 KB, solo pueden verla tú y el administrador, y se borra al terminar la revisión. También puedes enviarla en Telegram usando /premium. No cuesta tokens.
          </p>

          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            onChange={(e) => void handleSelectProof(e)}
            className="hidden"
            aria-label="Seleccionar captura de comprobante"
          />

          <div className="flex flex-wrap gap-[15px]">
            <button
              type="button"
              onClick={() => fileRef.current?.click()}
              disabled={uploading}
              className="eisenhower-btn px-[20px] flex items-center gap-[10px]"
            >
              <Upload size={18} strokeWidth={2} />
              <span>{uploading ? 'Comprimiendo y enviando...' : 'Subir captura del comprobante'}</span>
            </button>
          </div>

          {uploadMsg && (
            <div role="status" className="border-2 border-[#E5172B] bg-black rounded-[10px] p-[15px] text-[16px] text-white">
              {uploadMsg}
            </div>
          )}

          {uploadErr && (
            <div role="alert" className="border-2 border-[#E5172B] bg-black rounded-[10px] p-[15px] text-[16px] text-white">
              {uploadErr}
            </div>
          )}
        </div>
      </section>

      {/* User's Payment Status History */}
      <section className="eisenhower-card p-[30px] flex flex-col gap-[15px]">
        <h2 className="text-[28px] font-bold text-[#E5172B]">Estado de tus pagos</h2>
        {userPayments.length === 0 ? (
          <p className="text-[16px] text-white/80">Todavía no has enviado comprobantes de pago.</p>
        ) : (
          <ul className="flex flex-col gap-[15px]">
            {userPayments.map((p) => (
              <li
                key={p.id}
                className="bg-black border-2 border-[#E5172B]/70 rounded-[10px] p-[15px] flex flex-col gap-[8px]"
              >
                <div className="flex flex-wrap items-center justify-between gap-[10px]">
                  <span className="text-[16px] text-white">
                    Estado: {statusLabel(p.status)} · ${p.amountMxn} MXN
                  </span>
                  <span className="text-[14px] text-white/75">
                    {p.createdAtText} · Enviado desde {p.source === 'telegram' ? 'Telegram' : 'App'}
                  </span>
                </div>
                {p.status === 'rejected' && p.rejectionReason && (
                  <p className="text-[16px] text-white">
                    Motivo del rechazo: {p.rejectionReason}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
