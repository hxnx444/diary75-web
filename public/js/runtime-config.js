const STORAGE_KEY = 'diary75_backend_url';

export function isGitHubPages() {
  return typeof window !== 'undefined' && window.location.hostname.endsWith('.github.io');
}

export function getBackendBaseUrl() {
  if (typeof window === 'undefined') return '';
  const override =
    window.DIARY75_BACKEND_URL ||
    (window.localStorage ? window.localStorage.getItem(STORAGE_KEY) : '') ||
    '';

  const trimmed = String(override).trim().replace(/\/+$/, '');
  if (trimmed && /^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }

  // On GitHub Pages static hosting, there is no local /api/* server unless configured
  if (isGitHubPages()) {
    return null;
  }

  return '';
}

export function setBackendBaseUrl(url) {
  if (typeof window === 'undefined' || !window.localStorage) return;
  const clean = String(url || '').trim().replace(/\/+$/, '');
  if (!clean) {
    window.localStorage.removeItem(STORAGE_KEY);
    return;
  }
  if (!/^https?:\/\//i.test(clean)) {
    throw new Error('Backend URL must start with https:// or http://');
  }
  window.localStorage.setItem(STORAGE_KEY, clean);
}

export function apiUrl(apiPath) {
  const base = getBackendBaseUrl();
  if (base === null) return null;
  const normalizedPath = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
  return `${base}${normalizedPath}`;
}
