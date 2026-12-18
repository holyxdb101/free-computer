export const TOKEN_STORAGE_KEY = 'freecomputer.accessKey.v1';

export class ApiError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export function getStoredToken(): string {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

export function setStoredToken(token: string): void {
  try {
    localStorage.setItem(TOKEN_STORAGE_KEY, token);
  } catch {
    // Storage can be blocked; the session still works until reload.
  }
}

export function clearStoredToken(): void {
  try {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch {
    // Ignore.
  }
}

interface ApiOptions {
  method?: string;
  body?: unknown;
  formData?: FormData;
  skipAuth?: boolean;
}

export async function api<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const headers: Record<string, string> = {
    // Lets the server build public preview and OAuth links behind a reverse proxy.
    'X-Public-Origin': window.location.origin,
  };
  const token = getStoredToken();
  if (!options.skipAuth && token) headers.Authorization = `Bearer ${token}`;
  let body: BodyInit | undefined;
  if (options.formData) {
    body = options.formData;
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  let response: Response;
  try {
    response = await fetch(path, {
      method: options.method || (body ? 'POST' : 'GET'),
      headers,
      body,
    });
  } catch {
    throw new ApiError('Could not reach the server. Check that it is still running.', 0);
  }
  let data: any = null;
  const text = await response.text();
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!response.ok) {
    const message = data?.error || `Request failed (HTTP ${response.status}).`;
    if (response.status === 401 && !options.skipAuth) {
      window.dispatchEvent(new Event('freecomputer:unauthorized'));
    }
    throw new ApiError(message, response.status, data?.code);
  }
  return data as T;
}
