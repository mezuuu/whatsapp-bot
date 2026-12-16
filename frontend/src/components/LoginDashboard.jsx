import { useState } from 'react';
import {
  clearAdminServerUrl,
  getDefaultBackendUrl,
  getSavedAdminServerUrl,
  normalizeUrl,
  saveAdminServerUrl
} from '../lib/backendUrl.js';
import { PasswordInput } from './PasswordInput.jsx';

export function LoginDashboard({ backendUrl, loading, error, onLogin, onBack, onChangeServerUrl }) {
  const [tokenInput, setTokenInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [showAdminUrlBox, setShowAdminUrlBox] = useState(false);
  const [customUrlInput, setCustomUrlInput] = useState(() => getSavedAdminServerUrl() || '');

  function handleSubmit(e) {
    e.preventDefault();
    const override = showAdminUrlBox && customUrlInput.trim() ? normalizeUrl(customUrlInput) : backendUrl;
    if (showAdminUrlBox && customUrlInput.trim()) {
      saveAdminServerUrl(customUrlInput);
      onChangeServerUrl(override);
    }
    onLogin({ tokenId: tokenInput.trim(), password: passwordInput, targetUrl: override });
  }

  function handleResetUrl() {
    clearAdminServerUrl();
    setCustomUrlInput('');
    onChangeServerUrl(getDefaultBackendUrl());
  }

  return (
    <section className="login-stage" aria-label="Dashboard Login Panel">
      <div className="stage-panel login-card">
        <div className="panel-head">
          <div>
            <h2>Masuk ke WhatsApp Studio</h2>
            <p className="panel-sub">
              Masukkan <strong>Token</strong> dan <strong>Password</strong> yang diberikan oleh Admin untuk menghubungkan WhatsApp Anda.
            </p>
          </div>
          <button type="button" className="btn btn-secondary btn-compact" onClick={onBack}>
            Kembali
          </button>
        </div>

        <form className="login-form" onSubmit={handleSubmit}>
          <div className="field">
            <label htmlFor="login-token">Token Akses</label>
            <input
              id="login-token"
              type="text"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="Contoh: user_01Ayxxxxxxxxxxxx atau Token Admin"
              autoComplete="username"
              spellCheck="false"
              required
            />
          </div>

          <div className="field">
            <label htmlFor="login-password">Password</label>
            <PasswordInput
              id="login-password"
              value={passwordInput}
              onChange={(e) => setPasswordInput(e.target.value)}
              placeholder="Masukkan password token"
              autoComplete="current-password"
              required
            />
          </div>

          {error && (
            <p className="feedback-banner error" role="alert">
              <span className="feedback-tag">Gagal</span>
              <span>{error}</span>
            </p>
          )}

          <button type="submit" className="btn btn-primary btn-full" disabled={loading}>
            {loading ? 'Memverifikasi Kredensial...' : 'Masuk & Lanjutkan Koneksi'}
          </button>
        </form>

        <div className="admin-url-disclosure">
          <button
            type="button"
            className="text-link-btn"
            onClick={() => setShowAdminUrlBox((prev) => !prev)}
            aria-expanded={showAdminUrlBox}
          >
            {showAdminUrlBox ? 'Sembunyikan URL Server (Admin)' : 'Konfigurasi URL Server (Khusus Admin)'}
          </button>

          {showAdminUrlBox && (
            <div className="admin-url-box">
              <div className="field">
                <label htmlFor="admin-override-url">Custom URL Backend (Opsional)</label>
                <input
                  id="admin-override-url"
                  type="url"
                  value={customUrlInput}
                  onChange={(e) => setCustomUrlInput(e.target.value)}
                  placeholder={getDefaultBackendUrl()}
                />
              </div>
              <div className="actions-row">
                <button
                  type="button"
                  className="btn btn-secondary btn-compact"
                  onClick={() => {
                    const next = saveAdminServerUrl(customUrlInput);
                    onChangeServerUrl(next);
                  }}
                >
                  Terapkan URL
                </button>
                <button type="button" className="btn btn-secondary btn-compact" onClick={handleResetUrl}>
                  Pakai Default
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
