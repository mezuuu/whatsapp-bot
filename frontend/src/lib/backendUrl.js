const ADMIN_URL_STORAGE_KEY = 'wa_bot_admin_server_url';
const FALLBACK_PRODUCTION_URL = 'https://conducting-atom-burn-ian.trycloudflare.com';

export function normalizeUrl(raw) {
  return String(raw || '').trim().replace(/\/+$/, '');
}

export function getSavedAdminServerUrl() {
  return normalizeUrl(localStorage.getItem(ADMIN_URL_STORAGE_KEY));
}

export function saveAdminServerUrl(raw) {
  const clean = normalizeUrl(raw);
  if (!clean) {
    localStorage.removeItem(ADMIN_URL_STORAGE_KEY);
    return getDefaultBackendUrl();
  }
  localStorage.setItem(ADMIN_URL_STORAGE_KEY, clean);
  return clean;
}

export function clearAdminServerUrl() {
  localStorage.removeItem(ADMIN_URL_STORAGE_KEY);
}

export function getDefaultBackendUrl() {
  const adminOverride = getSavedAdminServerUrl();
  if (adminOverride) return adminOverride;

  const envUrl = normalizeUrl(import.meta.env.VITE_BACKEND_URL);
  if (envUrl) return envUrl;

  if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
    return 'http://localhost:7860';
  }
  return FALLBACK_PRODUCTION_URL;
}
