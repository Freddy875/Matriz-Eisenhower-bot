import { useState } from 'react';
import { Check, ThumbsDown, ThumbsUp, X } from 'lucide-react';
import { apiFetch } from '../lib/api';
import type { BankDetailsDoc, PaymentRecord } from './PlansView';

export interface FeedbackRecord {
  id: string;
  userId: string;
  userEmail: string;
  messageId: string;
  assistantText: string;
  vote: 'like' | 'dislike';
  reason: string;
  source: 'app' | 'telegram';
  createdAtText: string;
}

interface AdminPaymentsViewProps {
  payments: PaymentRecord[];
  feedbackList: FeedbackRecord[];
  bankDetails: BankDetailsDoc | null;
  bankMissingFields?: string[];
}

export function AdminPaymentsView({
  payments,
  feedbackList,
  bankDetails,
  bankMissingFields = [],
}: AdminPaymentsViewProps) {
  const [activeTab, setActiveTab] = useState<'payments' | 'bank' | 'feedback'>('payments');
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState('');
  const [busyPaymentId, setBusyPaymentId] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);

  // Feedback filter
  const [feedbackFilter, setFeedbackFilter] = useState<'all' | 'like' | 'dislike'>('all');

  const pendingPayments = payments.filter((p) => p.status === 'pending');
  const reviewedPayments = payments.filter((p) => p.status !== 'pending');

  const handleDecision = async (
    paymentId: string,
    decision: 'approved' | 'rejected',
    reason?: string,
  ) => {
    setActionErr(null);
    setActionMsg(null);
    setBusyPaymentId(paymentId);
    try {
      await apiFetch(`/api/admin/payments/${paymentId}/decision`, {
        method: 'POST',
        body: JSON.stringify({
          decision,
          rejectionReason: reason || '',
        }),
      });
      setRejectingId(null);
      setRejectReason('');
      setActionMsg(
        decision === 'approved'
          ? 'Pago aprobado. Se activó Premium por 30 días, se borró la captura y se avisó al usuario en la app y en Telegram.'
          : 'Pago rechazado. Se borró la captura y se avisó al usuario en la app y en Telegram.',
      );
    } catch (err) {
      setActionErr(err instanceof Error ? err.message : 'No se pudo procesar la decisión.');
    } finally {
      setBusyPaymentId(null);
    }
  };

  const filteredFeedback = feedbackList.filter((item) =>
    feedbackFilter === 'all' ? true : item.vote === feedbackFilter,
  );

  return (
    <div className="flex flex-col gap-[25px] max-w-[1050px]">
      <div className="flex flex-col gap-[10px]">
        <h1 className="text-[40px] font-bold leading-tight text-[#E5172B]">
          Pagos y administración
        </h1>
        <p className="text-[16px] text-white tabular-nums">
          Pagos pendientes por revisar: {pendingPayments.length}
        </p>
      </div>

      {/* Section tabs */}
      <div className="flex flex-wrap gap-[15px]">
        <button
          type="button"
          onClick={() => setActiveTab('payments')}
          className={activeTab === 'payments' ? 'eisenhower-btn px-[20px]' : 'eisenhower-btn-outline px-[20px]'}
        >
          Pagos ({pendingPayments.length} pendientes)
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('bank')}
          className={activeTab === 'bank' ? 'eisenhower-btn px-[20px]' : 'eisenhower-btn-outline px-[20px]'}
        >
          Datos bancarios
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('feedback')}
          className={activeTab === 'feedback' ? 'eisenhower-btn px-[20px]' : 'eisenhower-btn-outline px-[20px]'}
        >
          Opiniones ({feedbackList.length})
        </button>
      </div>

      {actionMsg && (
        <div role="status" className="border-2 border-[#E5172B] bg-[#141414] rounded-[10px] p-[15px] text-[16px] text-white">
          {actionMsg}
        </div>
      )}

      {actionErr && (
        <div role="alert" className="border-2 border-[#E5172B] bg-[#141414] rounded-[10px] p-[15px] text-[16px] text-white">
          {actionErr}
        </div>
      )}

      {activeTab === 'payments' && (
        <div className="flex flex-col gap-[25px]">
          <section className="eisenhower-card p-[30px] flex flex-col gap-[20px]">
            <h2 className="text-[28px] font-bold text-[#E5172B]">Comprobantes por revisar</h2>
            {pendingPayments.length === 0 ? (
              <p className="text-[16px] text-white/80">No hay pagos pendientes en este momento.</p>
            ) : (
              <div className="flex flex-col gap-[20px]">
                {pendingPayments.map((p) => {
                  const isBusy = busyPaymentId === p.id;
                  const isRejecting = rejectingId === p.id;

                  return (
                    <article
                      key={p.id}
                      className="bg-black border-2 border-[#E5172B] rounded-[15px] p-[20px] flex flex-col gap-[15px]"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-[10px]">
                        <div className="flex flex-col gap-[4px]">
                          <span className="text-[18px] text-white">{p.userName}</span>
                          <span className="text-[15px] text-white/80">{p.userEmail}</span>
                        </div>
                        <div className="text-[15px] text-white/80 tabular-nums">
                          {p.createdAtText} · ${p.amountMxn} MXN · {p.source === 'telegram' ? 'Telegram' : 'App'}
                        </div>
                      </div>

                      {p.proofDataUrl && (
                        <div className="border-2 border-[#E5172B]/60 rounded-[10px] overflow-hidden bg-[#141414] max-w-[460px]">
                          <img
                            src={p.proofDataUrl}
                            alt={`Comprobante enviado por ${p.userEmail}`}
                            referrerPolicy="no-referrer"
                            className="w-full h-auto max-h-[420px] object-contain"
                          />
                        </div>
                      )}

                      {!isRejecting ? (
                        <div className="flex flex-wrap gap-[15px]">
                          <button
                            type="button"
                            onClick={() => void handleDecision(p.id, 'approved')}
                            disabled={isBusy}
                            className="eisenhower-btn px-[20px] flex items-center gap-[10px]"
                          >
                            <Check size={18} strokeWidth={2} />
                            <span>{isBusy ? 'Procesando...' : 'Aprobar (30 días Premium)'}</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              setRejectingId(p.id);
                              setRejectReason('');
                            }}
                            disabled={isBusy}
                            className="eisenhower-btn-outline px-[20px] flex items-center gap-[10px]"
                          >
                            <X size={18} strokeWidth={2} />
                            <span>Rechazar</span>
                          </button>
                        </div>
                      ) : (
                        <div className="flex flex-col gap-[12px] pt-[10px] border-t-2 border-[#E5172B]/40">
                          <label className="text-[16px] text-white">
                            Motivo del rechazo (se mostrará al usuario):
                          </label>
                          <input
                            type="text"
                            value={rejectReason}
                            onChange={(e) => setRejectReason(e.target.value)}
                            maxLength={500}
                            placeholder="Ejemplo: La captura no muestra el monto o la referencia"
                            className="eisenhower-input w-full"
                          />
                          <div className="flex flex-wrap gap-[10px]">
                            <button
                              type="button"
                              onClick={() => void handleDecision(p.id, 'rejected', rejectReason)}
                              disabled={isBusy || !rejectReason.trim()}
                              className="eisenhower-btn px-[20px]"
                            >
                              Confirmar rechazo
                            </button>
                            <button
                              type="button"
                              onClick={() => setRejectingId(null)}
                              className="eisenhower-btn-outline px-[20px]"
                            >
                              Cancelar
                            </button>
                          </div>
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          <section className="eisenhower-card p-[30px] flex flex-col gap-[15px]">
            <h2 className="text-[28px] font-bold text-[#E5172B]">Historial de pagos revisados</h2>
            {reviewedPayments.length === 0 ? (
              <p className="text-[16px] text-white/80">Aún no hay pagos revisados.</p>
            ) : (
              <ul className="flex flex-col gap-[12px]">
                {reviewedPayments.map((p) => (
                  <li
                    key={p.id}
                    className="bg-black border-2 border-[#E5172B]/50 rounded-[10px] p-[15px] flex flex-col gap-[6px]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-[10px]">
                      <span className="text-[16px] text-white">
                        {p.userName} ({p.userEmail}) — {p.status === 'approved' ? 'Aprobado' : 'Rechazado'}
                      </span>
                      <span className="text-[14px] text-white/75 tabular-nums">
                        {p.createdAtText} · ${p.amountMxn} MXN
                      </span>
                    </div>
                    {p.rejectionReason && (
                      <span className="text-[14px] text-white/85">Motivo: {p.rejectionReason}</span>
                    )}
                    <span className="text-[13px] text-white/65">
                      Captura eliminada automáticamente al concluir la revisión.
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}

      {activeTab === 'bank' && (
        <section className="eisenhower-card p-[30px] flex flex-col gap-[20px] max-w-[680px]">
          <h2 className="text-[28px] font-bold text-[#E5172B]">
            Datos bancarios (desde Secrets)
          </h2>
          <p className="text-[16px] text-white">
            Los datos bancarios se leen directamente desde Secrets en el servidor y se muestran solo a usuarios con sesión iniciada en Planes y en Telegram (/premium).
          </p>

          {!bankDetails ? (
            <div role="alert" className="border-2 border-[#E5172B] bg-black rounded-[10px] p-[15px] flex flex-col gap-[8px]">
              <span className="text-[16px] text-white">
                Faltan datos bancarios en Settings &gt; Secrets:
              </span>
              <span className="text-[15px] text-white/85">
                {bankMissingFields.length > 0
                  ? bankMissingFields.join(', ')
                  : 'BANK_NAME, BANK_CLABE, BANK_ACCOUNT_HOLDER'}
              </span>
            </div>
          ) : (
            <div className="flex flex-col gap-[12px]">
              <div className="bg-black border-2 border-[#E5172B]/70 rounded-[10px] p-[15px] flex flex-col gap-[4px]">
                <span className="text-[14px] text-white/75">Banco</span>
                <span className="text-[16px] text-white">{bankDetails.bankName}</span>
              </div>
              <div className="bg-black border-2 border-[#E5172B]/70 rounded-[10px] p-[15px] flex flex-col gap-[4px]">
                <span className="text-[14px] text-white/75">CLABE</span>
                <span className="text-[16px] text-white break-all">{bankDetails.clabe}</span>
              </div>
              <div className="bg-black border-2 border-[#E5172B]/70 rounded-[10px] p-[15px] flex flex-col gap-[4px]">
                <span className="text-[14px] text-white/75">Nombre del titular</span>
                <span className="text-[16px] text-white">{bankDetails.accountHolder}</span>
              </div>
              <div className="bg-black border-2 border-[#E5172B]/70 rounded-[10px] p-[15px] flex flex-col gap-[4px]">
                <span className="text-[14px] text-white/75">Concepto sugerido</span>
                <span className="text-[16px] text-white">{bankDetails.concept}</span>
              </div>
            </div>
          )}
        </section>
      )}

      {activeTab === 'feedback' && (
        <section className="eisenhower-card p-[30px] flex flex-col gap-[20px]">
          <div className="flex flex-wrap items-center justify-between gap-[15px]">
            <h2 className="text-[28px] font-bold text-[#E5172B]">
              Opiniones de usuarios
            </h2>
            <div className="flex gap-[10px]">
              <button
                type="button"
                onClick={() => setFeedbackFilter('all')}
                className={feedbackFilter === 'all' ? 'eisenhower-btn px-[15px]' : 'eisenhower-btn-outline px-[15px]'}
              >
                Todas
              </button>
              <button
                type="button"
                onClick={() => setFeedbackFilter('like')}
                className={feedbackFilter === 'like' ? 'eisenhower-btn px-[15px]' : 'eisenhower-btn-outline px-[15px]'}
              >
                Me gusta
              </button>
              <button
                type="button"
                onClick={() => setFeedbackFilter('dislike')}
                className={feedbackFilter === 'dislike' ? 'eisenhower-btn px-[15px]' : 'eisenhower-btn-outline px-[15px]'}
              >
                No me gusta
              </button>
            </div>
          </div>

          {filteredFeedback.length === 0 ? (
            <p className="text-[16px] text-white/80">Todavía no hay opiniones registradas.</p>
          ) : (
            <ul className="flex flex-col gap-[15px]">
              {filteredFeedback.map((fb) => (
                <li
                  key={fb.id}
                  className="bg-black border-2 border-[#E5172B]/60 rounded-[10px] p-[15px] flex flex-col gap-[8px]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-[10px]">
                    <div className="flex items-center gap-[10px]">
                      {fb.vote === 'like' ? (
                        <ThumbsUp size={18} strokeWidth={2} color="#FFFFFF" />
                      ) : (
                        <ThumbsDown size={18} strokeWidth={2} color="#FFFFFF" />
                      )}
                      <span className="text-[16px] text-white">
                        {fb.vote === 'like' ? 'Me gusta' : 'No me gusta'} · {fb.userEmail}
                      </span>
                    </div>
                    <span className="text-[14px] text-white/75">
                      {fb.createdAtText} · {fb.source === 'telegram' ? 'Telegram' : 'App'}
                    </span>
                  </div>

                  <p className="text-[16px] text-white">
                    Motivo: {fb.reason || 'Sin motivo escrito (omitido).'}
                  </p>
                  {fb.assistantText && (
                    <p className="text-[14px] text-white/70 line-clamp-2">
                      Respuesta evaluada: {fb.assistantText}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
