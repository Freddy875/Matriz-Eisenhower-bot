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
    const handleClickOutside = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const initialSource = (displayName || email || 'U').trim();
  const initial = initialSource.charAt(0).toUpperCase() || 'U';
  const showPhoto = Boolean(photoURL && !imgFailed);
  const planLabel = tokens
    ? tokens.isAdmin
      ? 'Plan Premium (Administrador)'
      : tokens.plan === 'premium'
        ? 'Plan Premium'
        : 'Plan Gratis'
    : 'Plan Gratis';

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label="Abrir menú de perfil"
        aria-expanded={open}
        aria-haspopup="menu"
        className="w-[44px] h-[44px] rounded-full border-2 border-[#E5172B] bg-[#141414] hover:border-white overflow-hidden flex items-center justify-center cursor-pointer transition-colors"
      >
        {showPhoto ? (
          <img
            src={photoURL!}
            alt={`Foto de perfil de ${displayName || email}`}
            referrerPolicy="no-referrer"
            onError={() => setImgFailed(true)}
            className="w-full h-full object-cover"
          />
        ) : (
          <span className="text-[18px] font-bold text-white select-none">{initial}</span>
        )}
      </button>

      {open && (
        <div
          role="menu"
          className="absolute right-0 mt-[10px] w-[280px] bg-[#141414] border-2 border-[#E5172B] rounded-[15px] p-[18px] shadow-[0_6px_18px_rgba(0,0,0,0.85)] z-50 flex flex-col gap-[14px]"
        >
          <div className="flex flex-col gap-[4px] pb-[12px] border-b-2 border-[#E5172B]/40">
            <span className="text-[16px] font-bold text-white truncate">
              {displayName || 'Usuario'}
            </span>
            <span className="text-[14px] text-white/80 truncate">{email}</span>
            <span className="text-[14px] text-white pt-[4px]">{planLabel}</span>
          </div>

          <div className="flex flex-col gap-[10px]">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onGoToAccount();
              }}
              className="eisenhower-btn-outline w-full px-[15px] flex items-center gap-[10px]"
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
              className="eisenhower-btn w-full px-[15px] flex items-center gap-[10px]"
            >
              <LogOut size={18} strokeWidth={2} />
              <span>Cerrar sesión</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
