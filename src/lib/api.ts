import { auth } from '../firebase';

export class ApiError extends Error {
  status: number;
  code?: string;
  data?: Record<string, unknown>;

  constructor(message: string, status: number, code?: string, data?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export async function apiFetch<T = unknown>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const user = auth.currentUser;
  if (!user) {
    throw new ApiError('Inicia sesión para continuar.', 401);
  }
  const token = await user.getIdToken();
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token}`);
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const resp = await fetch(path, {
    ...options,
    headers,
    credentials: 'include',
  });

  const text = await resp.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { error: text };
    }
  }

  if (!resp.ok) {
    const errMsg =
      typeof parsed['error'] === 'string' && parsed['error']
        ? parsed['error']
        : `Error del servidor (${resp.status})`;
    const code = typeof parsed['code'] === 'string' ? parsed['code'] : undefined;
    throw new ApiError(errMsg, resp.status, code, parsed);
  }

  return parsed as T;
}
