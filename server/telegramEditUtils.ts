export const MAX_INLINE_EDIT_CHARS = 220;
export const MAX_INLINE_EDIT_BYTES = 240;

export function canUseInlineSwitchForText(rawTitle: string): boolean {
  const clean = rawTitle.replace(/\s+/g, ' ').trim();
  if (!clean) return false;
  return (
    clean.length <= MAX_INLINE_EDIT_CHARS &&
    Buffer.byteLength(clean, 'utf8') <= MAX_INLINE_EDIT_BYTES
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strips one or more leading @botUsername mentions (plus optional To Do urgent prefix)
 * without altering any mentions that appear later in the task text.
 */
export function stripLeadingBotMention(
  rawText: string,
  botUsername: string,
  fallbackUsername = 'MatrizEisenhower_bot',
): string {
  let result = rawText.trim();
  const candidates = Array.from(
    new Set([botUsername, fallbackUsername].map((u) => u.replace(/^@+/, '').trim()).filter(Boolean)),
  );

  if (candidates.length > 0) {
    const pattern = new RegExp(`^(?:@(?:${candidates.map(escapeRegExp).join('|')})(?:\\s+|$))+`, 'i');
    result = result.replace(pattern, '');
  }

  result = result.replace(/^(?:❗\s*)+/u, '').trim().slice(0, 300);
  return result;
}

export interface InlineSaveArticleResult {
  type: 'article';
  id: string;
  title: string;
  description: string;
  input_message_content: {
    message_text: string;
  };
}

export function buildInlineSaveResults(
  cleanQuery: string,
  taskId: string,
): InlineSaveArticleResult[] {
  const trimmed = cleanQuery.trim().slice(0, 300);
  if (!trimmed) return [];
  const safeIdSuffix = taskId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'task';
  return [
    {
      type: 'article',
      id: `save_edit_${safeIdSuffix}`,
      title: 'Guardar cambio',
      description: trimmed.slice(0, 100),
      input_message_content: {
        message_text: trimmed,
      },
    },
  ];
}
