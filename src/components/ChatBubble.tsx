import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  Check,
  Copy,
  ImagePlus,
  MessageSquare,
  Mic,
  RotateCw,
  Send,
  Square,
  ThumbsDown,
  ThumbsUp,
  Undo2,
  Volume2,
  X,
} from 'lucide-react';
import { apiFetch, ApiError } from '../lib/api';
import { compressImageToDataUrl } from '../lib/imageCompression';
import { formatResetTime } from '../lib/dates';
import type { TokenSnapshot } from '../config/tokens';

function isVoiceDictationSupported(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  const hasGetUserMedia =
    Boolean(navigator.mediaDevices) && typeof navigator.mediaDevices.getUserMedia === 'function';
  const hasMediaRecorder = typeof window.MediaRecorder !== 'undefined';
  return hasGetUserMedia && hasMediaRecorder;
}

export interface ChatMessageItem {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  inputType: 'text' | 'audio' | 'image' | 'rewrite' | 'system';
  source: 'app' | 'telegram';
  tokenFooter: string;
  date: string;
  batchId: string;
  undone: boolean;
  originalUserInput: string;
  feedbackVote: 'none' | 'like' | 'dislike';
  feedbackReason: string;
}

interface ChatBubbleProps {
  selectedDate: string;
  messages: ChatMessageItem[];
  tokens: TokenSnapshot | null;
  geminiConfigured: boolean;
  msConfigured: boolean;
  msConnected: boolean;
  onTokensUpdated: (next: TokenSnapshot) => void;
  onGoToPlans: () => void;
  onExportMicrosoft: () => Promise<void>;
  onGoToMicrosoft: () => void;
}

const BUBBLE_SIZE = 64;
const PANEL_WIDTH = 400;
const PANEL_HEIGHT = 560;
const DRAG_THRESHOLD_PX = 6;

function clampPosition(x: number, y: number, w: number, h: number) {
  const maxX = Math.max(8, window.innerWidth - w - 8);
  const maxY = Math.max(8, window.innerHeight - h - 8);
  return {
    x: Math.min(Math.max(8, x), maxX),
    y: Math.min(Math.max(8, y), maxY),
  };
}

export function ChatBubble({
  selectedDate,
  messages,
  tokens,
  geminiConfigured,
  msConfigured,
  msConnected,
  onTokensUpdated,
  onGoToPlans,
  onExportMicrosoft,
  onGoToMicrosoft,
}: ChatBubbleProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [pos, setPos] = useState(() => {
    if (typeof window === 'undefined') return { x: 24, y: 24 };
    return {
      x: Math.max(15, window.innerWidth - BUBBLE_SIZE - 25),
      y: Math.max(15, window.innerHeight - BUBBLE_SIZE - 25),
    };
  });

  // Drag tracking
  const dragRef = useRef<{
    active: boolean;
    moved: boolean;
    startClientX: number;
    startClientY: number;
    originX: number;
    originY: number;
    width: number;
    height: number;
  } | null>(null);

  // Input & media states
  const [inputText, setInputText] = useState('');
  const [pendingInputType, setPendingInputType] = useState<'text' | 'audio'>('text');
  const [pendingImage, setPendingImage] = useState<{
    base64: string;
    mimeType: string;
    name: string;
  } | null>(null);
  const [sending, setSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [outOfTokensReset, setOutOfTokensReset] = useState<string | null>(null);

  // Voice dictation state
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [micUnavailable, setMicUnavailable] = useState(() => !isVoiceDictationSupported());
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const discardRecordingRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const listEndRef = useRef<HTMLDivElement | null>(null);

  // Feedback prompt state
  const [feedbackDraft, setFeedbackDraft] = useState<{
    messageId: string;
    vote: 'like' | 'dislike';
    reason: string;
    saving: boolean;
  } | null>(null);

  // TTS playback state
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);
  const [loadingTtsId, setLoadingTtsId] = useState<string | null>(null);
  const audioPlayerRef = useRef<HTMLAudioElement | null>(null);

  // Busy actions (undo / rewrite) and copy state
  const [busyMessageId, setBusyMessageId] = useState<string | null>(null);
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null);

  // Keep inside viewport on window resize or open/close toggle
  useEffect(() => {
    const syncBounds = () => {
      const w = isOpen ? Math.min(PANEL_WIDTH, window.innerWidth - 16) : BUBBLE_SIZE;
      const h = isOpen ? Math.min(PANEL_HEIGHT, window.innerHeight - 16) : BUBBLE_SIZE;
      setPos((prev) => clampPosition(prev.x, prev.y, w, h));
    };
    syncBounds();
    window.addEventListener('resize', syncBounds);
    return () => window.removeEventListener('resize', syncBounds);
  }, [isOpen]);

  // Auto-scroll to latest message when open
  useEffect(() => {
    if (isOpen) {
      listEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages.length, isOpen]);

  // Cleanup audio playback on unmount
  useEffect(() => {
    return () => {
      if (audioPlayerRef.current) {
        audioPlayerRef.current.pause();
        audioPlayerRef.current = null;
      }
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };
  }, []);

  const handlePointerDown = (
    e: ReactPointerEvent<HTMLElement>,
    width: number,
    height: number,
  ) => {
    if ((e.target as HTMLElement).closest('button[data-no-drag="true"]')) {
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      active: true,
      moved: false,
      startClientX: e.clientX,
      startClientY: e.clientY,
      originX: pos.x,
      originY: pos.y,
      width,
      height,
    };
  };

  const handlePointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    const st = dragRef.current;
    if (!st || !st.active) return;
    const dx = e.clientX - st.startClientX;
    const dy = e.clientY - st.startClientY;
    if (!st.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
      st.moved = true;
    }
    if (st.moved) {
      const clamped = clampPosition(st.originX + dx, st.originY + dy, st.width, st.height);
      setPos(clamped);
    }
  };

  const handlePointerUp = (e: ReactPointerEvent<HTMLElement>, isBubbleControl: boolean) => {
    const st = dragRef.current;
    if (!st) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const wasClick = !st.moved;
    dragRef.current = null;

    if (wasClick && isBubbleControl) {
      const targetW = Math.min(PANEL_WIDTH, window.innerWidth - 16);
      const targetH = Math.min(PANEL_HEIGHT, window.innerHeight - 16);
      setPos((prev) => clampPosition(prev.x, prev.y, targetW, targetH));
      setIsOpen(true);
    }
  };

  // --- Dictation (Microphone -> Check to finish & review / X to cancel) ---
  const startDictation = async () => {
    setChatError(null);
    if (!isVoiceDictationSupported()) {
      setMicUnavailable(true);
      setChatError('Para dictar, manda un audio al bot.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : '';
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);

      audioChunksRef.current = [];
      discardRecordingRef.current = false;

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) audioChunksRef.current.push(ev.data);
      };

      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        setRecording(false);
        if (discardRecordingRef.current || audioChunksRef.current.length === 0) {
          return;
        }
        const audioBlob = new Blob(audioChunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        });
        await transcribeRecordedBlob(audioBlob);
      };

      mediaRecorderRef.current = recorder;
      recorder.start();
      setRecording(true);
    } catch (err) {
      const errName = (err as { name?: string })?.name || '';
      if (
        errName === 'NotAllowedError' ||
        errName === 'NotFoundError' ||
        errName === 'NotSupportedError' ||
        errName === 'SecurityError'
      ) {
        setMicUnavailable(true);
        setChatError('Para dictar, manda un audio al bot.');
      } else {
        setChatError('No se pudo activar el micrófono. Verifica el permiso en tu navegador.');
      }
    }
  };

  const finishDictation = () => {
    discardRecordingRef.current = false;
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
  };

  const cancelDictation = () => {
    discardRecordingRef.current = true;
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
      mediaRecorderRef.current.stop();
    }
    setRecording(false);
  };

  const transcribeRecordedBlob = async (blob: Blob) => {
    setTranscribing(true);
    setChatError(null);
    try {
      const base64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('No se pudo leer el audio grabado.'));
        reader.onload = () => {
          const str = String(reader.result || '');
          resolve(str.slice(str.indexOf(',') + 1));
        };
        reader.readAsDataURL(blob);
      });

      const cleanMime = (blob.type || 'audio/webm').split(';')[0];
      const data = await apiFetch<{ transcript: string }>('/api/chat/transcribe', {
        method: 'POST',
        body: JSON.stringify({ audioBase64: base64, mimeType: cleanMime }),
      });

      setInputText((prev) => (prev ? `${prev} ${data.transcript}` : data.transcript));
      setPendingInputType('audio');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'OUT_OF_TOKENS') {
        const snap = err.data?.['tokens'] as TokenSnapshot | undefined;
        if (snap) onTokensUpdated(snap);
        setOutOfTokensReset(
          (err.data?.['nextResetAt'] as string | null) ||
            snap?.dailyResetAt ||
            snap?.weeklyResetAt ||
            null,
        );
      }
      setChatError(err instanceof Error ? err.message : 'No se pudo transcribir el dictado.');
    } finally {
      setTranscribing(false);
    }
  };

  // --- Image selection (extracted only, never stored) ---
  const handleSelectImage = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setChatError(null);
    try {
      const compressed = await compressImageToDataUrl(file, 1.5 * 1024 * 1024, 1600);
      setPendingImage({
        base64: compressed.base64,
        mimeType: compressed.mimeType,
        name: file.name,
      });
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'No se pudo leer la imagen.');
    }
  };

  // --- Send message to Gemini ---
  const handleSend = async (e: FormEvent) => {
    e.preventDefault();
    if (sending || recording || transcribing) return;
    if (!pendingImage && !inputText.trim()) return;

    setSending(true);
    setChatError(null);
    setOutOfTokensReset(null);

    const mode: 'text' | 'audio' | 'image' = pendingImage ? 'image' : pendingInputType;

    try {
      const resp = await apiFetch<{
        messageId: string;
        tokens: TokenSnapshot;
      }>('/api/chat/classify', {
        method: 'POST',
        body: JSON.stringify({
          text: inputText.trim(),
          inputType: mode,
          imageBase64: pendingImage?.base64,
          imageMimeType: pendingImage?.mimeType,
          date: selectedDate,
        }),
      });
      onTokensUpdated(resp.tokens);
      setInputText('');
      setPendingInputType('text');
      setPendingImage(null);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'OUT_OF_TOKENS') {
        const snap = err.data?.['tokens'] as TokenSnapshot | undefined;
        if (snap) onTokensUpdated(snap);
        setOutOfTokensReset(
          (err.data?.['nextResetAt'] as string | null) ||
            snap?.dailyResetAt ||
            snap?.weeklyResetAt ||
            null,
        );
      }
      setChatError(err instanceof Error ? err.message : 'No se pudo enviar tu mensaje.');
    } finally {
      setSending(false);
    }
  };

  // --- Undo (0 tokens) ---
  const handleUndo = async (messageId: string) => {
    setBusyMessageId(messageId);
    setChatError(null);
    try {
      await apiFetch('/api/chat/undo', {
        method: 'POST',
        body: JSON.stringify({ messageId }),
      });
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'No se pudo deshacer.');
    } finally {
      setBusyMessageId(null);
    }
  };

  // --- Rewrite (1 token) ---
  const handleRewrite = async (messageId: string) => {
    setBusyMessageId(messageId);
    setChatError(null);
    try {
      const resp = await apiFetch<{ tokens: TokenSnapshot }>('/api/chat/rewrite', {
        method: 'POST',
        body: JSON.stringify({ messageId }),
      });
      onTokensUpdated(resp.tokens);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'OUT_OF_TOKENS') {
        const snap = err.data?.['tokens'] as TokenSnapshot | undefined;
        if (snap) onTokensUpdated(snap);
        setOutOfTokensReset(
          (err.data?.['nextResetAt'] as string | null) ||
            snap?.dailyResetAt ||
            snap?.weeklyResetAt ||
            null,
        );
      }
      setChatError(err instanceof Error ? err.message : 'No se pudo volver a escribir.');
    } finally {
      setBusyMessageId(null);
    }
  };

  // --- Listen (FREE in app, reads ONLY message content, NEVER tokenFooter) ---
  const stopSpeaking = () => {
    if (audioPlayerRef.current) {
      audioPlayerRef.current.pause();
      audioPlayerRef.current = null;
    }
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    setSpeakingMessageId(null);
  };

  const handleListen = async (msg: ChatMessageItem) => {
    if (speakingMessageId === msg.id) {
      stopSpeaking();
      return;
    }
    stopSpeaking();
    setLoadingTtsId(msg.id);
    setChatError(null);

    try {
      const data = await apiFetch<{ audioBase64: string; mimeType: string }>('/api/chat/tts', {
        method: 'POST',
        body: JSON.stringify({ text: msg.content }),
      });
      const audio = new Audio(`data:${data.mimeType};base64,${data.audioBase64}`);
      audioPlayerRef.current = audio;
      setSpeakingMessageId(msg.id);
      audio.onended = () => setSpeakingMessageId(null);
      audio.onerror = () => setSpeakingMessageId(null);
      await audio.play();
    } catch {
      // Graceful fallback to browser speech synthesis if server TTS fails
      if ('speechSynthesis' in window) {
        const utter = new SpeechSynthesisUtterance(msg.content);
        utter.lang = 'es-MX';
        utter.onend = () => setSpeakingMessageId(null);
        utter.onerror = () => setSpeakingMessageId(null);
        setSpeakingMessageId(msg.id);
        window.speechSynthesis.speak(utter);
      } else {
        setChatError('No se pudo reproducir el audio.');
      }
    } finally {
      setLoadingTtsId(null);
    }
  };

  // --- Copy response without token line (0 tokens) ---
  const handleCopyMessage = async (msg: ChatMessageItem) => {
    try {
      await navigator.clipboard.writeText(msg.content);
      setCopiedMessageId(msg.id);
      window.setTimeout(() => {
        setCopiedMessageId((prev) => (prev === msg.id ? null : prev));
      }, 2000);
    } catch {
      setChatError('No se pudo copiar el texto al portapapeles.');
    }
  };

  // --- Feedback (0 tokens) ---
  const openFeedbackPrompt = (messageId: string, vote: 'like' | 'dislike') => {
    setFeedbackDraft({ messageId, vote, reason: '', saving: false });
  };

  const submitFeedback = async (skipReason: boolean) => {
    if (!feedbackDraft) return;
    setFeedbackDraft((prev) => (prev ? { ...prev, saving: true } : null));
    try {
      await apiFetch('/api/chat/feedback', {
        method: 'POST',
        body: JSON.stringify({
          messageId: feedbackDraft.messageId,
          vote: feedbackDraft.vote,
          reason: skipReason ? '' : feedbackDraft.reason.trim(),
        }),
      });
      setFeedbackDraft(null);
    } catch (err) {
      setChatError(err instanceof Error ? err.message : 'No se pudo guardar tu opinión.');
      setFeedbackDraft((prev) => (prev ? { ...prev, saving: false } : null));
    }
  };

  const outOfTokens = Boolean(tokens && (tokens.dailyRemaining <= 0 || tokens.weeklyRemaining <= 0));

  // Compressed Bubble View
  if (!isOpen) {
    return (
      <button
        type="button"
        aria-label="Abrir chat de Matriz Eisenhower (arrastra para mover)"
        onPointerDown={(e) => handlePointerDown(e, BUBBLE_SIZE, BUBBLE_SIZE)}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => handlePointerUp(e, true)}
        style={{
          position: 'fixed',
          left: `${pos.x}px`,
          top: `${pos.y}px`,
          width: `${BUBBLE_SIZE}px`,
          height: `${BUBBLE_SIZE}px`,
          touchAction: 'none',
          zIndex: 60,
        }}
        className="rounded-[20px] bg-[#E5172B] hover:bg-[#9E0F1C] border-2 border-[#FFFFFF] text-white flex items-center justify-center shadow-[0_4px_10px_rgba(229,23,43,0.55)] cursor-grab active:cursor-grabbing"
      >
        <MessageSquare size={28} strokeWidth={2} />
      </button>
    );
  }

  const panelW = typeof window !== 'undefined' ? Math.min(PANEL_WIDTH, window.innerWidth - 16) : PANEL_WIDTH;
  const panelH = typeof window !== 'undefined' ? Math.min(PANEL_HEIGHT, window.innerHeight - 16) : PANEL_HEIGHT;

  return (
    <section
      aria-label="Chat para clasificar actividades"
      style={{
        position: 'fixed',
        left: `${pos.x}px`,
        top: `${pos.y}px`,
        width: `${panelW}px`,
        height: `${panelH}px`,
        zIndex: 60,
      }}
      className="eisenhower-featured flex flex-col overflow-hidden"
    >
      {/* Draggable Header */}
      <header
        onPointerDown={(e) => handlePointerDown(e, panelW, panelH)}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => handlePointerUp(e, false)}
        style={{ touchAction: 'none' }}
        className="bg-black border-b-2 border-[#E5172B] px-[20px] py-[12px] flex items-center justify-between gap-[15px] cursor-grab active:cursor-grabbing select-none shrink-0"
      >
        <div className="flex flex-col">
          <span className="text-[18px] font-bold text-white">Asistente de matriz</span>
          <span className="text-[13px] text-white/75">
            Arrastra esta barra para mover el chat
          </span>
        </div>
        <button
          type="button"
          data-no-drag="true"
          onClick={() => setIsOpen(false)}
          aria-label="Minimizar chat a burbuja"
          className="eisenhower-btn-outline px-[10px] flex items-center justify-center"
        >
          <X size={20} strokeWidth={2} />
        </button>
      </header>

      {/* Messages List */}
      <div className="flex-1 overflow-y-auto p-[15px] flex flex-col gap-[15px] bg-[#141414]">
        {!geminiConfigured && (
          <div className="border-2 border-[#E5172B] bg-black rounded-[10px] p-[15px] text-[15px] text-white">
            Falta configurar GEMINI_API_KEY en el servidor para usar el chat.
          </div>
        )}

        {messages.length === 0 ? (
          <div className="bg-black border-2 border-[#E5172B]/50 rounded-[15px] p-[20px] text-[16px] text-white">
            Escribe, dicta o sube una imagen con tus actividades. Si mandas varias juntas, las separo y las ordeno de inmediato en tu matriz.
          </div>
        ) : (
          messages.map((msg) => {
            const isAssistant = msg.role === 'assistant';
            const isDraftTarget = feedbackDraft?.messageId === msg.id;

            return (
              <article
                key={msg.id}
                className={`flex flex-col gap-[10px] rounded-[15px] p-[15px] border-2 ${
                  isAssistant
                    ? 'bg-black border-[#E5172B] self-stretch'
                    : 'bg-[#141414] border-white/40 self-end max-w-[90%]'
                }`}
              >
                <div className="text-[16px] text-white whitespace-pre-wrap break-words">
                  {msg.content}
                </div>

                {isAssistant && msg.tokenFooter && (
                  <p className="text-[12px] text-white/75 pt-[5px] border-t border-[#E5172B]/40">
                    {msg.tokenFooter}
                  </p>
                )}

                {isAssistant && (
                  <div className="flex flex-wrap items-center gap-[8px] pt-[5px]">
                    <button
                      type="button"
                      onClick={() => openFeedbackPrompt(msg.id, 'like')}
                      aria-label="Me gusta esta respuesta"
                      className={`min-h-[44px] min-w-[44px] px-[10px] rounded-[10px] border-2 border-[#E5172B] flex items-center gap-[6px] text-[14px] text-white cursor-pointer ${
                        msg.feedbackVote === 'like'
                          ? 'bg-[#E5172B]'
                          : 'bg-[#141414] hover:bg-[#9E0F1C]'
                      }`}
                    >
                      <ThumbsUp size={16} strokeWidth={2} />
                      <span>Me gusta</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => openFeedbackPrompt(msg.id, 'dislike')}
                      aria-label="No me gusta esta respuesta"
                      className={`min-h-[44px] min-w-[44px] px-[10px] rounded-[10px] border-2 border-[#E5172B] flex items-center gap-[6px] text-[14px] text-white cursor-pointer ${
                        msg.feedbackVote === 'dislike'
                          ? 'bg-[#E5172B]'
                          : 'bg-[#141414] hover:bg-[#9E0F1C]'
                      }`}
                    >
                      <ThumbsDown size={16} strokeWidth={2} />
                      <span>No me gusta</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleListen(msg)}
                      disabled={loadingTtsId === msg.id}
                      aria-label={speakingMessageId === msg.id ? 'Detener lectura' : 'Escuchar respuesta'}
                      className="min-h-[44px] min-w-[44px] px-[10px] rounded-[10px] border-2 border-[#E5172B] bg-[#141414] hover:bg-[#9E0F1C] flex items-center gap-[6px] text-[14px] text-white cursor-pointer"
                    >
                      {speakingMessageId === msg.id ? (
                        <Square size={16} strokeWidth={2} />
                      ) : (
                        <Volume2 size={16} strokeWidth={2} />
                      )}
                      <span>
                        {loadingTtsId === msg.id
                          ? 'Cargando...'
                          : speakingMessageId === msg.id
                            ? 'Detener'
                            : 'Escuchar'}
                      </span>
                    </button>

                    {msg.originalUserInput && (
                      <button
                        type="button"
                        onClick={() => void handleRewrite(msg.id)}
                        disabled={busyMessageId === msg.id}
                        aria-label="Volver a escribir esta respuesta"
                        className="min-h-[44px] min-w-[44px] px-[10px] rounded-[10px] border-2 border-[#E5172B] bg-[#141414] hover:bg-[#9E0F1C] flex items-center gap-[6px] text-[14px] text-white cursor-pointer"
                      >
                        <RotateCw size={16} strokeWidth={2} />
                        <span>Volver a escribir</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => void handleCopyMessage(msg)}
                      aria-label="Copiar respuesta"
                      className="min-h-[44px] min-w-[44px] px-[10px] rounded-[10px] border-2 border-[#E5172B] bg-[#141414] hover:bg-[#9E0F1C] flex items-center gap-[6px] text-[14px] text-white cursor-pointer"
                    >
                      {copiedMessageId === msg.id ? (
                        <Check size={16} strokeWidth={2} />
                      ) : (
                        <Copy size={16} strokeWidth={2} />
                      )}
                      <span>{copiedMessageId === msg.id ? 'Copiado' : 'Copiar'}</span>
                    </button>

                    {msg.batchId && !msg.undone && (
                      <button
                        type="button"
                        onClick={() => void handleUndo(msg.id)}
                        disabled={busyMessageId === msg.id}
                        aria-label="Deshacer actividades agregadas"
                        className="min-h-[44px] min-w-[44px] px-[10px] rounded-[10px] border-2 border-[#E5172B] bg-[#141414] hover:bg-[#9E0F1C] flex items-center gap-[6px] text-[14px] text-white cursor-pointer"
                      >
                        <Undo2 size={16} strokeWidth={2} />
                        <span>Deshacer</span>
                      </button>
                    )}

                    {msg.batchId && msg.undone && (
                      <span className="text-[13px] text-white/70 px-[6px]">Deshecho</span>
                    )}

                    {msg.batchId && !msg.undone && msConfigured && (
                      <button
                        type="button"
                        onClick={() => (msConnected ? void onExportMicrosoft() : onGoToMicrosoft())}
                        aria-label="Enviar actividades a Microsoft To Do"
                        className="min-h-[44px] px-[12px] rounded-[10px] border-2 border-[#E5172B] bg-[#E5172B] hover:bg-[#9E0F1C] flex items-center gap-[6px] text-[14px] text-white cursor-pointer"
                      >
                        <Send size={15} strokeWidth={2} />
                        <span>Enviar a Microsoft To Do</span>
                      </button>
                    )}
                  </div>
                )}

                {isDraftTarget && feedbackDraft && (
                  <div className="mt-[6px] p-[12px] bg-[#141414] border-2 border-[#E5172B] rounded-[10px] flex flex-col gap-[10px]">
                    <label className="text-[14px] text-white">
                      {feedbackDraft.vote === 'like'
                        ? '¿Por qué te gustó?'
                        : '¿Por qué no te gustó?'}
                    </label>
                    <input
                      type="text"
                      value={feedbackDraft.reason}
                      onChange={(e) =>
                        setFeedbackDraft((prev) =>
                          prev ? { ...prev, reason: e.target.value } : null,
                        )
                      }
                      maxLength={1000}
                      placeholder="Escribe tu motivo (opcional)"
                      className="eisenhower-input w-full text-[14px]"
                    />
                    <div className="flex items-center gap-[10px]">
                      <button
                        type="button"
                        onClick={() => void submitFeedback(false)}
                        disabled={feedbackDraft.saving}
                        className="eisenhower-btn px-[14px] text-[14px]"
                      >
                        Guardar
                      </button>
                      <button
                        type="button"
                        onClick={() => void submitFeedback(true)}
                        disabled={feedbackDraft.saving}
                        className="eisenhower-btn-outline px-[14px] text-[14px]"
                      >
                        Omitir
                      </button>
                    </div>
                  </div>
                )}
              </article>
            );
          })
        )}
        <div ref={listEndRef} />
      </div>

      {/* Errors or Out-of-tokens Banner */}
      {(chatError || outOfTokens) && (
        <div className="px-[15px] py-[10px] bg-black border-t-2 border-[#E5172B] flex flex-col gap-[8px] shrink-0">
          {chatError && <p className="text-[14px] text-white">{chatError}</p>}
          {(outOfTokens || outOfTokensReset) && (
            <div className="flex items-center justify-between gap-[10px]">
              <span className="text-[13px] text-white/85">
                {formatResetTime(
                  outOfTokensReset ||
                    (tokens?.weeklyRemaining === 0 ? tokens.weeklyResetAt : tokens?.dailyResetAt) ||
                    null,
                )}
              </span>
              <button
                type="button"
                onClick={() => {
                  setIsOpen(false);
                  onGoToPlans();
                }}
                className="eisenhower-btn px-[12px] text-[14px]"
              >
                Ver Premium
              </button>
            </div>
          )}
        </div>
      )}

      {/* Composer */}
      <form
        onSubmit={handleSend}
        className="p-[15px] bg-black border-t-2 border-[#E5172B] flex flex-col gap-[10px] shrink-0"
      >
        {recording && (
          <div className="border-2 border-[#E5172B] bg-[#141414] rounded-[10px] p-[10px] flex items-center justify-between gap-[10px]">
            <span className="text-[15px] text-white">Escuchando dictado...</span>
            <div className="flex items-center gap-[8px]">
              <button
                type="button"
                onClick={finishDictation}
                aria-label="Terminar dictado y revisar texto"
                className="eisenhower-btn px-[12px] flex items-center justify-center"
              >
                <Check size={20} strokeWidth={2.5} />
              </button>
              <button
                type="button"
                onClick={cancelDictation}
                aria-label="Cancelar dictado"
                className="eisenhower-btn-outline px-[12px] flex items-center justify-center"
              >
                <X size={20} strokeWidth={2.5} />
              </button>
            </div>
          </div>
        )}

        {transcribing && (
          <div className="border-2 border-[#E5172B] bg-[#141414] rounded-[10px] p-[10px] text-[14px] text-white">
            Transcribiendo tu audio para que puedas revisarlo antes de enviar...
          </div>
        )}

        {pendingInputType === 'audio' && inputText && !recording && (
          <div className="flex items-center justify-between text-[13px] text-white/85">
            <span>Revisa tu texto dictado antes de enviarlo (2 tokens).</span>
            <button
              type="button"
              onClick={() => {
                setInputText('');
                setPendingInputType('text');
              }}
              className="underline cursor-pointer"
            >
              Cancelar
            </button>
          </div>
        )}

        {pendingImage && (
          <div className="border-2 border-[#E5172B] bg-[#141414] rounded-[10px] px-[12px] py-[8px] flex items-center justify-between gap-[10px]">
            <span className="text-[14px] text-white truncate">
              Imagen lista: {pendingImage.name} (2 tokens)
            </span>
            <button
              type="button"
              onClick={() => setPendingImage(null)}
              aria-label="Quitar imagen seleccionada"
              className="min-h-[44px] min-w-[44px] flex items-center justify-center text-white cursor-pointer"
            >
              <X size={18} strokeWidth={2} />
            </button>
          </div>
        )}

        <div className="flex items-end gap-[8px]">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            onChange={(e) => void handleSelectImage(e)}
            className="hidden"
            aria-label="Subir imagen con actividades"
          />

          {!micUnavailable && (
            <button
              type="button"
              onClick={() => void startDictation()}
              disabled={recording || transcribing || sending || !geminiConfigured}
              aria-label="Dictar actividades con micrófono"
              className="eisenhower-btn-outline px-[10px] flex items-center justify-center shrink-0"
            >
              <Mic size={20} strokeWidth={2} />
            </button>
          )}

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={recording || transcribing || sending || !geminiConfigured}
            aria-label="Subir imagen con actividades"
            className="eisenhower-btn-outline px-[10px] flex items-center justify-center shrink-0"
          >
            <ImagePlus size={20} strokeWidth={2} />
          </button>

          <textarea
            value={inputText}
            onChange={(e) => {
              setInputText(e.target.value);
              if (!e.target.value) setPendingInputType('text');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSend(e);
              }
            }}
            rows={2}
            disabled={recording || transcribing || sending || !geminiConfigured}
            placeholder="Escribe o dicta tus actividades..."
            aria-label="Escribe tus actividades"
            className="eisenhower-input flex-1 resize-none leading-snug"
          />

          <button
            type="submit"
            disabled={
              sending ||
              recording ||
              transcribing ||
              !geminiConfigured ||
              (!inputText.trim() && !pendingImage)
            }
            aria-label="Enviar actividades"
            className="eisenhower-btn px-[12px] flex items-center justify-center shrink-0"
          >
            <Send size={20} strokeWidth={2} />
          </button>
        </div>
        {micUnavailable && (
          <p className="text-[13px] text-white/80">
            Para dictar, manda un audio al bot
          </p>
        )}
      </form>
    </section>
  );
}
