import { useEffect, useRef, useState } from 'react';
import { signOut } from 'firebase/auth';
import { LogOut, User } from 'lucide-react';
import { auth } from '../firebase';
import type { TokenSnapshot } from '../config/tokens';

interface UserAvatarMenuProps {
  displayName: string;
  email: string;
  photoURL: string | null;
  tokens: TokenSnapshot | null;
  onGoToAccount: () => void;
}

export function UserAvatarMenu({
  displayName,
  email,
  photoURL,
  tokens,
  onGoToAccount,
}: UserAvatarMenuProps) {
  const [open, setOpen] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setImgFailed(false);
  }, [photoURL]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDownOutside = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', handlePointerDownOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDownOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const cleanName = (displayName || email || 'Usuario').trim();
  const initial = cleanName.charAt(0).toUpperCase() || 'U';
  const showPhoto = Boolean(photoURL && !imgFailed);
  const planLabel = tokens
    ? tokens.isAdmin
      ? 'Plan Premium (Administrador)'
      : tokens.plan === 'premium'
        ? 'Plan Premium'
        : 'Plan Gratis'
    : 'Plan Gratis';

  return (
    <div ref={containerRef} className="relative w-full">
      {open && (
        <div
          role="menu"
          aria-label="Menú de cuenta"
          className="absolute bottom-full left-0 right-0 mb-[12px] bg-[#141414] border-2 border-[#E5172B] rounded-[15px] p-[16px] shadow-[0_-6px_24px_rgba(0,0,0,0.85)] z-50 flex flex-col gap-[12px]"
        >
          <div className="flex flex-col gap-[4px] pb-[12px] border-b-2 border-[#E5172B]/40">
            <span className="text-[14px] text-white/80 break-all">{email || 'Sin correo'}</span>
            <span className="text-[14px] text-white tabular-nums pt-[2px]">
              {planLabel}
              {tokens ? ` · ${tokens.dailyRemaining}/${tokens.dailyLimit} tokens hoy` : ''}
            </span>
          </div>

          <div className="flex flex-col gap-[10px]">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onGoToAccount();
              }}
              className="eisenhower-btn-outline w-full px-[14px] flex items-center gap-[10px]"
            >
              <User size={18} strokeWidth={2} />
              <span>Mi cuenta</span>
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                void signOut(auth);
              }}
              className="eisenhower-btn w-full px-[14px] flex items-center gap-[10px]"
            >
              <LogOut size={18} strokeWidth={2} />
              <span>Cerrar sesión</span>
            </button>
          </div>
        </div>
      )}

      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={`Abrir menú de cuenta de ${cleanName}`}
        aria-expanded={open}
        aria-haspopup="menu"
        className={`w-full min-h-[48px] px-[10px] py-[8px] rounded-[10px] border-2 flex items-center gap-[12px] text-left cursor-pointer transition-colors ${
          open
            ? 'bg-[#9E0F1C] border-[#E5172B]'
            : 'bg-black border-[#E5172B]/50 hover:bg-[#9E0F1C]/60 hover:border-[#E5172B]'
        }`}
      >
        <div className="w-[38px] h-[38px] rounded-full border-2 border-[#E5172B] bg-[#141414] overflow-hidden flex items-center justify-center shrink-0">
          {showPhoto ? (
            <img
              src={photoURL!}
              alt={`Foto de perfil de ${cleanName}`}
              referrerPolicy="no-referrer"
              onError={() => setImgFailed(true)}
              className="w-full h-full object-cover"
            />
          ) : (
            <span className="text-[16px] font-bold text-white select-none">{initial}</span>
          )}
        </div>
        <span className="text-[16px] text-white font-medium truncate min-w-0 flex-1">
          {cleanName}
        </span>
      </button>
    </div>
  );
}
