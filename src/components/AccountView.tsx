import { useState, type FormEvent } from 'react';
import {
  EmailAuthProvider,
  reauthenticateWithCredential,
  sendEmailVerification,
  signOut,
  updatePassword,
  updateProfile,
} from 'firebase/auth';
import { doc, serverTimestamp, updateDoc } from 'firebase/firestore';
import { KeyRound, LogOut, MailCheck, Save } from 'lucide-react';
import { auth, db, handleFirestoreError, OperationType } from '../firebase';
import { TOKEN_CONFIG, type TokenSnapshot } from '../config/tokens';
import { formatResetTime } from '../lib/dates';

interface AccountViewProps {
  userId: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
  tokens: TokenSnapshot | null;
  telegramLinked: boolean;
  telegramUsername: string | null;
  msConnected: boolean;
  onGoToPlans: () => void;
}

export function AccountView({
  userId,
  email,
  emailVerified,
  displayName,
  tokens,
  telegramLinked,
  telegramUsername,
  msConnected,
  onGoToPlans,
}: AccountViewProps) {
  const [nameInput, setNameInput] = useState(displayName);
  const [savingName, setSavingName] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [sendingVerify, setSendingVerify] = useState(false);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [changingPassword, setChangingPassword] = useState(false);
  const [passwordMsg, setPasswordMsg] = useState<string | null>(null);
  const [passwordErr, setPasswordErr] = useState<string | null>(null);

  const hasPasswordProvider = Boolean(
    auth.currentUser?.providerData.some((p) => p.providerId === 'password'),
  );

  const handleSaveName = async (e: FormEvent) => {
    e.preventDefault();
    const clean = nameInput.trim().slice(0, 100);
    if (!clean) return;
    setSavingName(true);
    setStatusMsg(null);
    try {
      await updateDoc(doc(db, 'users', userId), {
        displayName: clean,
        updatedAt: serverTimestamp(),
      });
      if (auth.currentUser) {
        await updateProfile(auth.currentUser, { displayName: clean }).catch(() => {});
      }
      setStatusMsg('Nombre actualizado.');
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `users/${userId}`);
    } finally {
      setSavingName(false);
    }
  };

  const handleResendVerify = async () => {
    if (!auth.currentUser) return;
    setSendingVerify(true);
    setStatusMsg(null);
    try {
      await sendEmailVerification(auth.currentUser);
      setStatusMsg('Enviamos un nuevo correo de verificación. Revisa tu bandeja de entrada.');
    } catch {
      setStatusMsg('No se pudo reenviar el correo en este momento. Intenta en unos minutos.');
    } finally {
      setSendingVerify(false);
    }
  };

  const handleChangePassword = async (e: FormEvent) => {
    e.preventDefault();
    setPasswordMsg(null);
    setPasswordErr(null);

    if (newPassword.length < 8) {
      setPasswordErr('La nueva contraseña debe tener mínimo 8 caracteres.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordErr('La confirmación no coincide con la nueva contraseña.');
      return;
    }
    const user = auth.currentUser;
    if (!user || !user.email) {
      setPasswordErr('Inicia sesión de nuevo para cambiar tu contraseña.');
      return;
    }

    setChangingPassword(true);
    try {
      const credential = EmailAuthProvider.credential(user.email, currentPassword);
      await reauthenticateWithCredential(user, credential);
      await updatePassword(user, newPassword);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setPasswordMsg('Contraseña actualizada correctamente.');
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
        setPasswordErr('Tu contraseña actual es incorrecta.');
      } else if (code === 'auth/weak-password') {
        setPasswordErr('La nueva contraseña debe tener mínimo 8 caracteres.');
      } else if (code === 'auth/requires-recent-login') {
        setPasswordErr('Por seguridad, cierra sesión y vuelve a entrar antes de cambiar tu contraseña.');
      } else {
        setPasswordErr('No se pudo cambiar la contraseña. Intenta de nuevo.');
      }
    } finally {
      setChangingPassword(false);
    }
  };

  return (
    <div className="flex flex-col gap-[25px] max-w-[820px]">
      <h1 className="text-[40px] font-bold leading-tight text-[#E5172B]">Mi cuenta</h1>

      <section className="eisenhower-card p-[30px] flex flex-col gap-[20px]">
        <h2 className="text-[28px] font-bold text-[#E5172B]">Datos personales</h2>

        <form onSubmit={(e) => void handleSaveName(e)} className="flex flex-col gap-[15px]">
          <label className="flex flex-col gap-[8px]">
            <span className="text-[16px] text-white">Nombre</span>
            <input
              type="text"
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              maxLength={100}
              className="eisenhower-input max-w-[420px]"
            />
          </label>

          <div className="flex flex-col gap-[6px]">
            <span className="text-[16px] text-white">Correo: {email}</span>
            <span className="text-[14px] text-white/80">
              Estado del correo: {emailVerified ? 'Verificado' : 'Sin verificar'}
            </span>
          </div>

          <div className="flex flex-wrap gap-[15px]">
            <button
              type="submit"
              disabled={savingName}
              className="eisenhower-btn px-[20px] flex items-center gap-[10px]"
            >
              <Save size={18} strokeWidth={2} />
              <span>{savingName ? 'Guardando...' : 'Guardar nombre'}</span>
            </button>

            {!emailVerified && (
              <button
                type="button"
                onClick={() => void handleResendVerify()}
                disabled={sendingVerify}
                className="eisenhower-btn-outline px-[20px] flex items-center gap-[10px]"
              >
                <MailCheck size={18} strokeWidth={2} />
                <span>{sendingVerify ? 'Enviando...' : 'Reenviar verificación'}</span>
              </button>
            )}
          </div>
        </form>

        {statusMsg && (
          <div role="status" className="border-2 border-[#E5172B] bg-black rounded-[10px] p-[15px] text-[16px] text-white">
            {statusMsg}
          </div>
        )}
      </section>

      {hasPasswordProvider && (
        <section className="eisenhower-card p-[30px] flex flex-col gap-[20px]">
          <h2 className="text-[28px] font-bold text-[#E5172B]">Cambiar contraseña</h2>
          <form onSubmit={(e) => void handleChangePassword(e)} className="flex flex-col gap-[15px] max-w-[420px]">
            <label className="flex flex-col gap-[8px]">
              <span className="text-[16px] text-white">Contraseña actual</span>
              <input
                type="password"
                required
                value={currentPassword}
                onChange={(e) => setCurrentPassword(e.target.value)}
                placeholder="Tu contraseña actual"
                className="eisenhower-input w-full"
              />
            </label>

            <label className="flex flex-col gap-[8px]">
              <span className="text-[16px] text-white">Nueva contraseña</span>
              <input
                type="password"
                required
                minLength={8}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Mínimo 8 caracteres"
                className="eisenhower-input w-full"
              />
            </label>

            <label className="flex flex-col gap-[8px]">
              <span className="text-[16px] text-white">Confirmar nueva contraseña</span>
              <input
                type="password"
                required
                minLength={8}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Repite tu nueva contraseña"
                className="eisenhower-input w-full"
              />
            </label>

            <button
              type="submit"
              disabled={changingPassword}
              className="eisenhower-btn px-[20px] flex items-center justify-center gap-[10px] w-fit"
            >
              <KeyRound size={18} strokeWidth={2} />
              <span>{changingPassword ? 'Guardando...' : 'Actualizar contraseña'}</span>
            </button>
          </form>

          {passwordMsg && (
            <div role="status" className="border-2 border-[#E5172B] bg-black rounded-[10px] p-[15px] text-[16px] text-white">
              {passwordMsg}
            </div>
          )}

          {passwordErr && (
            <div role="alert" className="border-2 border-[#E5172B] bg-black rounded-[10px] p-[15px] text-[16px] text-white">
              {passwordErr}
            </div>
          )}
        </section>
      )}

      <section className="eisenhower-card p-[30px] flex flex-col gap-[20px]">
        <div className="flex flex-wrap items-center justify-between gap-[15px]">
          <h2 className="text-[28px] font-bold text-[#E5172B]">Saldo y costos de tokens</h2>
          {tokens && tokens.plan === 'free' && !tokens.isAdmin && (
            <button type="button" onClick={onGoToPlans} className="eisenhower-btn px-[20px]">
              Ver Premium
            </button>
          )}
        </div>

        {tokens && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-[15px]">
            <div className="bg-black border-2 border-[#E5172B]/70 rounded-[10px] p-[15px] flex flex-col gap-[6px]">
              <span className="text-[16px] text-white tabular-nums">
                Hoy: {tokens.dailyRemaining} de {tokens.dailyLimit} disponibles
              </span>
              <span className="text-[14px] text-white/75">{formatResetTime(tokens.dailyResetAt)}</span>
            </div>

            <div className="bg-black border-2 border-[#E5172B]/70 rounded-[10px] p-[15px] flex flex-col gap-[6px]">
              <span className="text-[16px] text-white tabular-nums">
                Esta semana: {tokens.weeklyRemaining} de {tokens.weeklyLimit} disponibles
              </span>
              <span className="text-[14px] text-white/75">{formatResetTime(tokens.weeklyResetAt)}</span>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-[10px] text-[16px] text-white">
          <span>Escribir mensaje: {TOKEN_CONFIG.costs.text} token</span>
          <span>Dictar o enviar audio: {TOKEN_CONFIG.costs.audio} tokens</span>
          <span>Subir imagen con actividades: {TOKEN_CONFIG.costs.image} tokens</span>
          <span>Volver a escribir: {TOKEN_CONFIG.costs.rewrite} token</span>
          <span>Escuchar en la app: Gratis ({TOKEN_CONFIG.costs.listen_app} tokens)</span>
          <span>Escuchar en Telegram: {TOKEN_CONFIG.costs.listen_telegram} token</span>
          <span>Editar, mover, completar, eliminar o exportar: Gratis</span>
          <span>Enviar comprobante o dar opinión: Gratis</span>
        </div>
      </section>

      <section className="eisenhower-card p-[30px] flex flex-col gap-[15px]">
        <h2 className="text-[28px] font-bold text-[#E5172B]">Conexiones y sesión</h2>
        <p className="text-[16px] text-white">
          Telegram: {telegramLinked ? `Conectado (${telegramUsername || 'activo'})` : 'Sin conectar'}
        </p>
        <p className="text-[16px] text-white">
          Microsoft To Do: {msConnected ? 'Conectado' : 'Sin conectar'}
        </p>

        <div className="pt-[10px]">
          <button
            type="button"
            onClick={() => void signOut(auth)}
            className="eisenhower-btn-outline px-[20px] flex items-center gap-[10px]"
          >
            <LogOut size={18} strokeWidth={2} />
            <span>Cerrar sesión</span>
          </button>
        </div>
      </section>
    </div>
  );
}
