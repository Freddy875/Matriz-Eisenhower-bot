import { useMemo, useState, type FormEvent } from 'react';
import {
  createUserWithEmailAndPassword,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  updateProfile,
} from 'firebase/auth';
import {
  ArrowLeft,
  Check,
  Copy,
  ExternalLink,
  KeyRound,
  LogIn,
  Mail,
  UserPlus,
} from 'lucide-react';
import { auth, googleProvider } from '../firebase';
import { BrandLogo } from './BrandLogo';
import {
  buildAndroidExternalBrowserUrl,
  copyCurrentLinkToClipboard,
  detectInAppBrowser,
} from '../lib/inAppBrowser';

type AuthMode = 'welcome' | 'register' | 'login' | 'reset';

function mapFirebaseAuthError(err: unknown, isGoogleAttempt = false): string {
  const code = (err as { code?: string })?.code || '';
  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Correo o contraseña incorrectos.';
    case 'auth/email-already-in-use':
      return 'Ya existe una cuenta registrada con ese correo.';
    case 'auth/weak-password':
      return 'La contraseña debe tener al menos 8 caracteres.';
    case 'auth/invalid-email':
      return 'Escribe un correo electrónico válido.';
    case 'auth/popup-closed-by-user':
      return 'Se cerró la ventana de Google antes de terminar.';
    case 'auth/popup-blocked':
      return 'Tu navegador bloqueó la ventana de Google. Abre la app en tu navegador o intenta de nuevo.';
    case 'auth/cancelled-popup-request':
      return 'Se canceló el inicio de sesión con Google. Intenta de nuevo.';
    case 'auth/operation-not-supported-in-this-environment':
      return 'Este navegador no permite iniciar sesión con Google.';
    case 'auth/unauthorized-domain':
      return 'No se pudo iniciar sesión con Google desde esta vista.';
    case 'auth/network-request-failed':
      return 'No se pudo conectar con el servidor. Revisa tu conexión e intenta de nuevo.';
    case 'auth/account-exists-with-different-credential':
      return 'Ya existe una cuenta con ese correo usando otro método de acceso.';
    case 'auth/operation-not-allowed':
      return 'El acceso con correo y contraseña aún no está activado en Firebase Authentication. Actívalo en la consola de Firebase.';
    case 'auth/too-many-requests':
      return 'Demasiados intentos. Espera unos minutos e intenta de nuevo.';
    default:
      return isGoogleAttempt
        ? 'No se pudo iniciar sesión con Google en este navegador.'
        : 'No se pudo completar el inicio de sesión. Intenta de nuevo.';
  }
}

export function AuthScreen() {
  const browserInfo = useMemo(() => detectInAppBrowser(), []);
  const [mode, setMode] = useState<AuthMode>('welcome');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [emailAlreadyInUse, setEmailAlreadyInUse] = useState(false);
  const [googleFailed, setGoogleFailed] = useState(false);
  const [showIosOpenHint, setShowIosOpenHint] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [info, setInfo] = useState<string | null>(null);

  const handleOpenInBrowser = () => {
    const currentUrl = window.location.href;
    if (browserInfo.isAndroid) {
      const intentUrl = buildAndroidExternalBrowserUrl(currentUrl);
      if (intentUrl) {
        window.location.href = intentUrl;
        return;
      }
    }

    if (browserInfo.isIOS) {
      setShowIosOpenHint(true);
      return;
    }

    setShowIosOpenHint(true);
  };

  const handleCopyCurrentLink = async () => {
    const ok = await copyCurrentLinkToClipboard(window.location.href);
    if (ok) {
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 2500);
    } else {
      setError('No se pudo copiar el enlace automáticamente. Cópialo desde la barra de dirección.');
    }
  };

  const handleGoogleSignIn = async () => {
    setError(null);
    setEmailAlreadyInUse(false);
    setGoogleFailed(false);
    setInfo(null);
    setLoading(true);
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (err) {
      setGoogleFailed(true);
      setError(mapFirebaseAuthError(err, true));
    } finally {
      setLoading(false);
    }
  };

  const handleRegister = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setEmailAlreadyInUse(false);
    setGoogleFailed(false);
    setInfo(null);
    if (!email.trim() || password.length < 8) {
      setError('Ingresa tu correo y una contraseña de al menos 8 caracteres.');
      return;
    }
    setLoading(true);
    try {
      const cred = await createUserWithEmailAndPassword(auth, email.trim(), password);
      if (name.trim()) {
        await updateProfile(cred.user, { displayName: name.trim().slice(0, 100) });
      }
      await sendEmailVerification(cred.user).catch(() => {});
    } catch (err) {
      const code = (err as { code?: string })?.code || '';
      if (code === 'auth/email-already-in-use') {
        setEmailAlreadyInUse(true);
      }
      setError(mapFirebaseAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleEmailLogin = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setGoogleFailed(false);
    setInfo(null);
    setLoading(true);
    try {
      await signInWithEmailAndPassword(auth, email.trim(), password);
    } catch (err) {
      setError(mapFirebaseAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const handleResetPassword = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setGoogleFailed(false);
    setInfo(null);
    if (!email.trim()) {
      setError('Escribe tu correo para enviarte el enlace de recuperación.');
      return;
    }
    setLoading(true);
    try {
      await sendPasswordResetEmail(auth, email.trim());
      setInfo('Te enviamos un correo para restablecer tu contraseña. Revisa tu bandeja de entrada o spam.');
    } catch (err) {
      setError(mapFirebaseAuthError(err));
    } finally {
      setLoading(false);
    }
  };

  const switchMode = (next: AuthMode) => {
    setMode(next);
    setError(null);
    setEmailAlreadyInUse(false);
    setGoogleFailed(false);
    setInfo(null);
  };

  const currentHref = typeof window !== 'undefined' ? window.location.href : '/';

  const renderBrowserFallbackPanel = () => (
    <div className="border-2 border-[#E5172B] bg-black rounded-[12px] p-[18px] flex flex-col gap-[12px]">
      <p className="text-[16px] text-white font-bold">
        Para entrar con Google, abre la app en tu navegador
      </p>
      {(showIosOpenHint || (browserInfo.isInAppBrowser && browserInfo.isIOS)) && (
        <p className="text-[15px] text-white/90">
          Toca el menú de Telegram y elige Abrir en el navegador
        </p>
      )}
      <div className="flex flex-col sm:flex-row gap-[10px]">
        {browserInfo.isAndroid || browserInfo.isIOS ? (
          <button
            type="button"
            onClick={handleOpenInBrowser}
            className="eisenhower-btn flex-1 px-[15px] py-[10px] flex items-center justify-center gap-[8px]"
          >
            <ExternalLink size={18} strokeWidth={2} />
            <span>Abrir en el navegador</span>
          </button>
        ) : (
          <a
            href={currentHref}
            target="_blank"
            rel="noopener noreferrer"
            className="eisenhower-btn flex-1 px-[15px] py-[10px] flex items-center justify-center gap-[8px] no-underline"
          >
            <ExternalLink size={18} strokeWidth={2} />
            <span>Abrir en el navegador</span>
          </a>
        )}
        <button
          type="button"
          onClick={() => void handleCopyCurrentLink()}
          className="eisenhower-btn-outline flex-1 px-[15px] py-[10px] flex items-center justify-center gap-[8px]"
        >
          {copiedLink ? <Check size={18} strokeWidth={2} /> : <Copy size={18} strokeWidth={2} />}
          <span>{copiedLink ? 'Enlace copiado' : 'Copiar enlace'}</span>
        </button>
      </div>
    </div>
  );

  return (
    <main className="min-h-screen bg-black text-white flex items-center justify-center p-[20px]">
      <section className="eisenhower-featured w-full max-w-[480px] p-[35px] flex flex-col gap-[25px]">
        <div className="flex flex-col items-center text-center gap-[15px]">
          <BrandLogo size={76} />
          <h1 className="text-[40px] font-bold leading-tight text-[#E5172B]">
            Matriz Eisenhower
          </h1>
          <p className="text-[16px] text-white">
            Organiza tus actividades por urgencia e importancia desde aquí o desde Telegram.
          </p>
        </div>

        {error && (
          <div
            role="alert"
            className="border-2 border-[#E5172B] bg-black rounded-[10px] p-[15px] text-[16px] text-white flex flex-col gap-[12px]"
          >
            <span>{error}</span>
            {emailAlreadyInUse && (
              <div className="flex flex-col sm:flex-row gap-[10px]">
                <button
                  type="button"
                  onClick={() => switchMode('login')}
                  className="eisenhower-btn flex-1 px-[14px] flex items-center justify-center gap-[8px]"
                >
                  <LogIn size={18} strokeWidth={2} />
                  <span>Iniciar sesión</span>
                </button>
                {!browserInfo.isInAppBrowser && (
                  <button
                    type="button"
                    onClick={() => void handleGoogleSignIn()}
                    disabled={loading}
                    className="eisenhower-btn-outline flex-1 px-[14px] flex items-center justify-center gap-[8px]"
                  >
                    <span>Continuar con Google</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {googleFailed && !browserInfo.isInAppBrowser && renderBrowserFallbackPanel()}

        {info && (
          <div
            role="status"
            className="border-2 border-[#E5172B] bg-black rounded-[10px] p-[15px] text-[16px] text-white"
          >
            {info}
          </div>
        )}

        {mode === 'welcome' && (
          <div className="flex flex-col gap-[15px]">
            {browserInfo.isInAppBrowser ? (
              renderBrowserFallbackPanel()
            ) : (
              <button
                type="button"
                onClick={handleGoogleSignIn}
                disabled={loading}
                aria-label="Iniciar sesión con Google"
                className="eisenhower-btn w-full px-[20px] py-[12px] flex items-center justify-center gap-[15px]"
              >
                <LogIn size={20} strokeWidth={2} />
                <span>{loading ? 'Abriendo Google...' : 'Iniciar sesión con Google'}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => switchMode('register')}
              disabled={loading}
              aria-label="Crear cuenta con correo"
              className="eisenhower-btn-outline w-full px-[20px] py-[12px] flex items-center justify-center gap-[15px]"
            >
              <UserPlus size={20} strokeWidth={2} />
              <span>Crear cuenta con correo</span>
            </button>

            <div className="pt-[15px] border-t-2 border-[#E5172B]/40 flex flex-col sm:flex-row items-center justify-between gap-[15px]">
              <button
                type="button"
                onClick={() => switchMode('login')}
                className="min-h-[44px] px-[15px] text-[16px] text-white underline underline-offset-4 hover:opacity-80 cursor-pointer"
              >
                Ya tengo cuenta
              </button>
              <button
                type="button"
                onClick={() => switchMode('reset')}
                className="min-h-[44px] px-[15px] text-[16px] text-white underline underline-offset-4 hover:opacity-80 cursor-pointer"
              >
                Recuperar contraseña
              </button>
            </div>
          </div>
        )}

        {mode === 'register' && (
          <form onSubmit={handleRegister} className="flex flex-col gap-[15px]">
            <h2 className="text-[28px] font-bold text-[#E5172B]">Crear cuenta</h2>

            <label className="flex flex-col gap-[8px]">
              <span className="text-[16px] text-white">Nombre</span>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Tu nombre"
                maxLength={100}
                className="eisenhower-input w-full"
              />
            </label>

            <label className="flex flex-col gap-[8px]">
              <span className="text-[16px] text-white">Correo electrónico</span>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="tu@correo.com"
                className="eisenhower-input w-full"
              />
            </label>

            <label className="flex flex-col gap-[8px]">
              <span className="text-[16px] text-white">Contraseña</span>
              <input
                type="password"
                required
                minLength={8}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Mínimo 8 caracteres"
                className="eisenhower-input w-full"
              />
            </label>

            <button
              type="submit"
              disabled={loading}
              className="eisenhower-btn w-full px-[20px] py-[12px] flex items-center justify-center gap-[15px]"
            >
              <Mail size={20} strokeWidth={2} />
              <span>{loading ? 'Creando cuenta...' : 'Crear cuenta con correo'}</span>
            </button>

            <button
              type="button"
              onClick={() => switchMode('welcome')}
              className="eisenhower-btn-outline w-full px-[20px] py-[12px] flex items-center justify-center gap-[10px]"
            >
              <ArrowLeft size={18} strokeWidth={2} />
              <span>Volver</span>
            </button>
          </form>
        )}

        {mode === 'login' && (
          <form onSubmit={handleEmailLogin} className="flex flex-col gap-[15px]">
            <h2 className="text-[28px] font-bold text-[#E5172B]">Entrar con correo</h2>

            <label className="flex flex-col gap-[8px]">
              <span className="text-[16px] text-white">Correo electrónico</span>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="tu@correo.com"
                className="eisenhower-input w-full"
              />
            </label>

            <label className="flex flex-col gap-[8px]">
              <span className="text-[16px] text-white">Contraseña</span>
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Tu contraseña"
                className="eisenhower-input w-full"
              />
            </label>

            <button
              type="submit"
              disabled={loading}
              className="eisenhower-btn w-full px-[20px] py-[12px] flex items-center justify-center gap-[15px]"
            >
              <LogIn size={20} strokeWidth={2} />
              <span>{loading ? 'Entrando...' : 'Entrar'}</span>
            </button>

            <div className="flex items-center justify-between gap-[15px]">
              <button
                type="button"
                onClick={() => switchMode('welcome')}
                className="eisenhower-btn-outline px-[15px] py-[10px] flex items-center gap-[10px]"
              >
                <ArrowLeft size={18} strokeWidth={2} />
                <span>Volver</span>
              </button>
              <button
                type="button"
                onClick={() => switchMode('reset')}
                className="min-h-[44px] px-[15px] text-[16px] text-white underline underline-offset-4 cursor-pointer"
              >
                Recuperar contraseña
              </button>
            </div>
          </form>
        )}

        {mode === 'reset' && (
          <form onSubmit={handleResetPassword} className="flex flex-col gap-[15px]">
            <h2 className="text-[28px] font-bold text-[#E5172B]">Recuperar contraseña</h2>
            <p className="text-[16px] text-white">
              Escribe tu correo y te enviaremos un enlace para crear una contraseña nueva.
            </p>

            <label className="flex flex-col gap-[8px]">
              <span className="text-[16px] text-white">Correo electrónico</span>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="tu@correo.com"
                className="eisenhower-input w-full"
              />
            </label>

            <button
              type="submit"
              disabled={loading}
              className="eisenhower-btn w-full px-[20px] py-[12px] flex items-center justify-center gap-[15px]"
            >
              <KeyRound size={20} strokeWidth={2} />
              <span>{loading ? 'Enviando...' : 'Enviar enlace'}</span>
            </button>

            <button
              type="button"
              onClick={() => switchMode('welcome')}
              className="eisenhower-btn-outline w-full px-[20px] py-[12px] flex items-center justify-center gap-[10px]"
            >
              <ArrowLeft size={18} strokeWidth={2} />
              <span>Volver</span>
            </button>
          </form>
        )}
      </section>
    </main>
  );
}
