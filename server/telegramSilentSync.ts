// Lightweight hook registry to avoid circular imports between microsoftService and telegramService.
type TelegramSilentRefreshHandler = (userId: string, date: string) => Promise<void>;

let refreshHandler: TelegramSilentRefreshHandler | null = null;

export function registerTelegramSilentRefreshHandler(handler: TelegramSilentRefreshHandler): void {
  refreshHandler = handler;
}

export async function triggerSilentTelegramRefresh(userId: string, date: string): Promise<void> {
  if (!refreshHandler || !userId || !date) return;
  try {
    await refreshHandler(userId, date);
  } catch (err) {
    console.warn('Silent Telegram refresh skipped:', err instanceof Error ? err.message : err);
  }
}
