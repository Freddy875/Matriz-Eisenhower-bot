export interface InAppBrowserInfo {
  isInAppBrowser: boolean;
  isAndroid: boolean;
  isIOS: boolean;
  isTelegram: boolean;
}

const KNOWN_IN_APP_PATTERNS = [
  /Telegram/i,
  /Instagram/i,
  /FBAN|FBAV|FB_IAB|FBIOS|FB4A|Messenger/i,
  /BytedanceWebview|TikTok|musical_ly/i,
  /WhatsApp/i,
  /Line\//i,
  /MicroMessenger/i,
  /Snapchat/i,
  /LinkedInApp/i,
  /Twitter/i,
];

export function detectInAppBrowser(): InAppBrowserInfo {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return {
      isInAppBrowser: false,
      isAndroid: false,
      isIOS: false,
      isTelegram: false,
    };
  }

  const ua = navigator.userAgent || '';
  const win = window as unknown as {
    TelegramWebviewProxy?: unknown;
    Telegram?: { WebApp?: unknown };
  };
  const nav = navigator as Navigator & { standalone?: boolean };

  const isAndroid = /Android/i.test(ua);
  const isIOS =
    /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  const hasTelegramGlobal = Boolean(win.TelegramWebviewProxy || win.Telegram?.WebApp);
  const isTelegram = hasTelegramGlobal || /Telegram/i.test(ua);

  const matchesKnownApp = KNOWN_IN_APP_PATTERNS.some((re) => re.test(ua));

  // Android WebView detection (e.g., "; wv)" or "Version/x.x Chrome/")
  const isAndroidWebView =
    isAndroid && (/\bwv\b/i.test(ua) || /Version\/[\d.]+\s+Chrome\//i.test(ua));

  // iOS WKWebView detection: AppleWebKit without Safari and without third-party iOS browsers
  // Exclude home-screen standalone PWAs.
  const isIOSWebView =
    isIOS &&
    !nav.standalone &&
    /AppleWebKit/i.test(ua) &&
    !/Safari/i.test(ua) &&
    !/CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/i.test(ua);

  const isInAppBrowser = Boolean(
    isTelegram || matchesKnownApp || isAndroidWebView || isIOSWebView,
  );

  return {
    isInAppBrowser,
    isAndroid,
    isIOS,
    isTelegram,
  };
}

export function buildAndroidExternalBrowserUrl(targetUrl: string): string | null {
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    const scheme = parsed.protocol.replace(':', '');
    const hostAndRest = `${parsed.host}${parsed.pathname}${parsed.search}${parsed.hash}`;
    const fallback = encodeURIComponent(parsed.href);
    return `intent://${hostAndRest}#Intent;scheme=${scheme};action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;S.browser_fallback_url=${fallback};end`;
  } catch {
    return null;
  }
}

export async function copyCurrentLinkToClipboard(url: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(url);
      return true;
    }
  } catch {
    // Fall through to legacy selection copy for restricted WebViews
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = url;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}
