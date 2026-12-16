import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { ActivityLog } from './components/ActivityLog.jsx';
import { CommandReference } from './components/CommandReference.jsx';
import { DeviceLinker } from './components/DeviceLinker.jsx';
import { LoginDashboard } from './components/LoginDashboard.jsx';
import { getDefaultBackendUrl } from './lib/backendUrl.js';

const AdminDashboard = lazy(() =>
  import('./components/AdminDashboard.jsx').then((m) => ({ default: m.AdminDashboard }))
);

const SESSION_STORAGE_KEY = 'wa_bot_session_token';
const LEGACY_KEYS = ['wa_bot_backend_url', 'wa_bot_admin_password', 'wa_bot_panel_token'];

const STATUS_LABELS = {
  disconnected: 'WhatsApp Terputus',
  connecting: 'Menghubungkan WhatsApp...',
  qr: 'Menunggu Scan QR',
  pairing: 'Menunggu Kode Pairing',
  connected: 'WhatsApp Terhubung'
};

function formatShortExpiry(authSession) {
  if (!authSession) return '';
  if (authSession.expiryMode !== 'expires_at' || !authSession.expiresAt) return 'Permanent';
  const d = new Date(authSession.expiresAt);
  if (Number.isNaN(d.getTime())) return 'Terbatas';
  return `Exp: ${d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' })}`;
}

export default function App() {
  const [backendUrl, setBackendUrl] = useState(() => getDefaultBackendUrl());
  const [view, setView] = useState('home'); // 'home' | 'login' | 'admin'
  const [sessionToken, setSessionToken] = useState('');
  const [authSession, setAuthSession] = useState(null);
  const [restoringSession, setRestoringSession] = useState(() =>
    Boolean(sessionStorage.getItem(SESSION_STORAGE_KEY))
  );
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginError, setLoginError] = useState('');
  const [socketConnected, setSocketConnected] = useState(false);
  const [adminOverview, setAdminOverview] = useState(null);
  const [adminLoading, setAdminLoading] = useState(false);
  const [adminError, setAdminError] = useState('');
  const [waState, setWaState] = useState({
    status: 'disconnected',
    qrDataUrl: null,
    pairingCode: null,
    user: null
  });
  const [logs, setLogs] = useState([]);
  const socketRef = useRef(null);

  const pushLog = useCallback((message, level = 'info', timestamp = new Date().toISOString()) => {
    setLogs((prev) => [...prev.slice(-199), { message, level, timestamp }]);
  }, []);

  const clearSessionState = useCallback(() => {
    sessionStorage.removeItem(SESSION_STORAGE_KEY);
    if (socketRef.current) {
      socketRef.current.disconnect();
      socketRef.current = null;
    }
    setSessionToken('');
    setAuthSession(null);
    setSocketConnected(false);
    setAdminOverview(null);
    setAdminError('');
    setWaState({ status: 'disconnected', qrDataUrl: null, pairingCode: null, user: null });
    setLogs([]);
  }, []);

  const fetchAdminOverview = useCallback(async (url, token) => {
    setAdminLoading(true);
    setAdminError('');
    try {
      const res = await fetch(`${url}/api/admin/overview`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setAdminOverview(data);
    } catch (err) {
      setAdminError(err.message);
    } finally {
      setAdminLoading(false);
    }
  }, []);

  const attachSocket = useCallback(
    (targetUrl, jwt, authInfo) => {
      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }

      const sock = io(targetUrl, { auth: { token: jwt } });

      sock.on('connect', () => {
        if (socketRef.current !== sock) return;
        setSocketConnected(true);
        pushLog(`Panel tersambung (${authInfo.tokenId})`, 'success');
        if (authInfo.role === 'admin') {
          fetchAdminOverview(targetUrl, jwt);
        }
      });

      sock.on('connect_error', (err) => {
        if (socketRef.current !== sock) return;
        setSocketConnected(false);
        pushLog(`Koneksi panel gagal: ${err.message}`, 'error');
        if (/tidak valid|kedaluwarsa|dicabut/i.test(err.message)) {
          clearSessionState();
          setLoginError(err.message);
        }
      });

      sock.on('disconnect', (reason) => {
        if (socketRef.current !== sock) return;
        setSocketConnected(false);
        pushLog(`Koneksi panel terputus (${reason})`, 'warn');
      });

      sock.on('wa:state', (state) => {
        setWaState(state);
      });

      sock.on('bot:log', (entry) => {
        pushLog(entry.message, entry.level, entry.timestamp);
      });

      socketRef.current = sock;
    },
    [clearSessionState, fetchAdminOverview, pushLog]
  );

  // Clean legacy plaintext storage & restore active session JWT if page refreshed
  useEffect(() => {
    for (const k of LEGACY_KEYS) localStorage.removeItem(k);
    const savedJwt = sessionStorage.getItem(SESSION_STORAGE_KEY);
    const url = getDefaultBackendUrl();
    if (!savedJwt) {
      return () => socketRef.current?.disconnect();
    }

    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${url}/api/auth/me`, {
          headers: { Authorization: `Bearer ${savedJwt}` }
        });
        const me = await res.json().catch(() => ({}));
        if (!res.ok || !me.ok || cancelled) {
          sessionStorage.removeItem(SESSION_STORAGE_KEY);
          return;
        }
        setBackendUrl(url);
        setSessionToken(savedJwt);
        setAuthSession(me);
        attachSocket(url, savedJwt, me);
      } catch {
        sessionStorage.removeItem(SESSION_STORAGE_KEY);
      } finally {
        if (!cancelled) setRestoringSession(false);
      }
    })();

    return () => {
      cancelled = true;
      socketRef.current?.disconnect();
    };
  }, [attachSocket]);

  async function handleLogin({ tokenId, password, targetUrl }) {
    const cleanUrl = (targetUrl || backendUrl).trim().replace(/\/+$/, '');
    setLoginLoading(true);
    setLoginError('');
    try {
      const res = await fetch(`${cleanUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tokenId, password })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        throw new Error(data.error || `Gagal login (HTTP ${res.status})`);
      }

      sessionStorage.setItem(SESSION_STORAGE_KEY, data.sessionToken);
      setBackendUrl(cleanUrl);
      setSessionToken(data.sessionToken);
      setAuthSession(data.auth);
      setLogs([]);
      attachSocket(cleanUrl, data.sessionToken, data.auth);
      setView('home');
    } catch (err) {
      setLoginError(err.message);
    } finally {
      setLoginLoading(false);
    }
  }

  function handleLogoutPanel() {
    clearSessionState();
    setLoginError('');
    setView('home');
  }

  async function apiRequest(path, { method = 'POST', body } = {}) {
    const headers = { Authorization: `Bearer ${sessionToken}` };
    const options = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    const res = await fetch(`${backendUrl}${path}`, options);
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      clearSessionState();
      setView('login');
      setLoginError(data.error || 'Sesi berakhir. Silakan login kembali.');
      throw new Error(data.error || 'Unauthorized');
    }
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  async function handleRequestPairingCode(phoneNumber) {
    return apiRequest('/api/whatsapp/pairing-code', { body: { phoneNumber } });
  }

  async function handleReconnect() {
    try {
      await apiRequest('/api/whatsapp/reconnect', { body: {} });
    } catch (err) {
      pushLog(`Gagal reconnect: ${err.message}`, 'error');
    }
  }

  async function handleLogoutWa() {
    try {
      await apiRequest('/api/whatsapp/logout', { body: {} });
      pushLog('Sesi WhatsApp berhasil di-logout.', 'warn');
    } catch (err) {
      pushLog(`Gagal logout: ${err.message}`, 'error');
    }
  }

  async function handleCreateToken(payload) {
    const res = await apiRequest('/api/admin/tokens', { method: 'POST', body: payload });
    await fetchAdminOverview(backendUrl, sessionToken);
    return res;
  }

  async function handleUpdateToken(id, patch) {
    const res = await apiRequest(`/api/admin/tokens/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: patch
    });
    await fetchAdminOverview(backendUrl, sessionToken);
    return res;
  }

  async function handleDeleteToken(id) {
    await apiRequest(`/api/admin/tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await fetchAdminOverview(backendUrl, sessionToken);
  }

  async function handleUserWaAction(id, action) {
    await apiRequest(`/api/admin/tokens/${encodeURIComponent(id)}/wa/${action}`, {
      method: 'POST',
      body: {}
    });
    await fetchAdminOverview(backendUrl, sessionToken);
  }

  async function handleUpdateAdminCredentials(payload) {
    const res = await apiRequest('/api/admin/credentials', { method: 'PUT', body: payload });
    sessionStorage.setItem(SESSION_STORAGE_KEY, res.sessionToken);
    setSessionToken(res.sessionToken);
    const updatedAuth = { ...authSession, tokenId: res.tokenId };
    setAuthSession(updatedAuth);
    attachSocket(backendUrl, res.sessionToken, updatedAuth);
    await fetchAdminOverview(backendUrl, res.sessionToken);
    return res;
  }

  const isLoggedIn = Boolean(authSession && sessionToken);
  const isAdmin = authSession?.role === 'admin';
  const waStatusText = restoringSession
    ? 'Memulihkan Sesi...'
    : isLoggedIn
      ? socketConnected
        ? STATUS_LABELS[waState.status] || waState.status
        : 'Menghubungkan Panel...'
      : 'Belum Login';

  return (
    <div className="studio-shell">
      <header className="masthead">
        <div className="masthead-title">
          <span className="brand-tag">Mezuu.dev · WhatsApp Sticker Studio</span>
          <h1>WhatsApp Sticker Bot</h1>
        </div>

        <div className="masthead-right">
          {isLoggedIn && isAdmin && (
            <nav className="top-nav-pills" aria-label="Navigasi Utama">
              <button
                type="button"
                className={`top-nav-pill ${view === 'home' ? 'active' : ''}`}
                onClick={() => setView('home')}
              >
                Koneksi WhatsApp
              </button>
              <button
                type="button"
                className={`top-nav-pill ${view === 'admin' ? 'active' : ''}`}
                onClick={() => {
                  setView('admin');
                  fetchAdminOverview(backendUrl, sessionToken);
                }}
              >
                Dashboard Admin
              </button>
            </nav>
          )}

          {isLoggedIn && (
            <div className="session-pill" title={`Token aktif: ${authSession.tokenId}`}>
              <span className="session-role-tag" data-role={authSession.role}>
                {isAdmin ? 'Admin' : 'User'}
              </span>
              <code>{authSession.tokenId}</code>
            </div>
          )}

          <div
            className="status-chip"
            data-state={socketConnected ? waState.status : 'disconnected'}
            role="status"
          >
            <span className="status-marker" aria-hidden="true" />
            <span>{waStatusText}</span>
          </div>

          {!isLoggedIn && !restoringSession ? (
            view !== 'login' && (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  setLoginError('');
                  setView('login');
                }}
              >
                Masuk / Hubungkan Bot
              </button>
            )
          ) : isLoggedIn ? (
            <button type="button" className="btn btn-secondary btn-compact" onClick={handleLogoutPanel}>
              Keluar
            </button>
          ) : null}
        </div>
      </header>

      {view === 'login' && !isLoggedIn && (
        <LoginDashboard
          backendUrl={backendUrl}
          loading={loginLoading}
          error={loginError}
          onLogin={handleLogin}
          onBack={() => setView('home')}
          onChangeServerUrl={(nextUrl) => setBackendUrl(nextUrl)}
        />
      )}

      {view === 'admin' && isLoggedIn && isAdmin && (
        <Suspense
          fallback={
            <section className="stage-panel">
              <p className="panel-sub">Memuat Dashboard Admin...</p>
            </section>
          }
        >
          <AdminDashboard
            backendUrl={backendUrl}
            authSession={authSession}
            overview={adminOverview}
            loading={adminLoading}
            error={adminError}
            onRefresh={() => fetchAdminOverview(backendUrl, sessionToken)}
            onCreateToken={handleCreateToken}
            onUpdateToken={handleUpdateToken}
            onDeleteToken={handleDeleteToken}
            onUserWaAction={handleUserWaAction}
            onUpdateAdminCredentials={handleUpdateAdminCredentials}
            onChangeServerUrl={(nextUrl) => setBackendUrl(nextUrl)}
          />
        </Suspense>
      )}

      {view === 'home' && (
        <main className="workspace-grid">
          {restoringSession ? (
            <section className="stage-panel" aria-label="Memulihkan sesi">
              <div className="panel-head">
                <h2>Memulihkan Sesi Panel...</h2>
              </div>
              <p className="panel-sub">Menghubungkan kembali ke sesi WhatsApp aktif Anda.</p>
            </section>
          ) : !isLoggedIn ? (
            <section className="stage-panel home-welcome-card" aria-label="Selamat datang">
              <div className="panel-head">
                <div>
                  <h2>Panel Koneksi WhatsApp Studio</h2>
                  <p className="panel-sub">
                    Hubungkan akun WhatsApp Anda untuk membuat sticker gambar/video, sound sticker audio, dan asisten AI otomatis.
                  </p>
                </div>
              </div>

              <div className="welcome-points">
                <div className="welcome-point">
                  <strong>Sesi Terisolasi per Token</strong>
                  <p>Setiap token memiliki ruang koneksi WhatsApp sendiri yang aman dan privat.</p>
                </div>
                <div className="welcome-point">
                  <strong>Tanpa Konfigurasi Server Rumit</strong>
                  <p>Cukup login dengan Token dan Password Anda untuk langsung memindai QR atau kode pairing.</p>
                </div>
                <div className="welcome-point">
                  <strong>Kontrol Admin Terpadu</strong>
                  <p>Admin mendapat akses penuh mengelola masa berlaku token, izin AI, kuota, dan sesi aktif.</p>
                </div>
              </div>

              <div className="welcome-cta-row">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    setLoginError('');
                    setView('login');
                  }}
                >
                  Masuk untuk Menghubungkan Bot
                </button>
              </div>
            </section>
          ) : (
            <div className="primary-stack">
              <section className="user-account-strip" aria-label="Informasi Akun Aktif">
                <div className="account-strip-item">
                  <span className="account-strip-label">Akun Aktif</span>
                  <strong>{authSession.label || authSession.tokenId}</strong>
                </div>
                <div className="account-strip-item">
                  <span className="account-strip-label">Masa Berlaku</span>
                  <strong>{formatShortExpiry(authSession)}</strong>
                </div>
                <div className="account-strip-item">
                  <span className="account-strip-label">Fitur AI</span>
                  <strong>{authSession.permissions?.aiEnabled ? 'Aktif' : 'Dinonaktifkan'}</strong>
                </div>
                <div className="account-strip-item">
                  <span className="account-strip-label">Kuota Harian</span>
                  <strong>
                    {authSession.permissions?.dailyQuota
                      ? `${authSession.usage?.todayCount ?? 0} / ${authSession.permissions.dailyQuota}`
                      : 'Unlimited'}
                  </strong>
                </div>
              </section>

              <DeviceLinker
                socketConnected={socketConnected}
                waState={waState}
                onRequestPairingCode={handleRequestPairingCode}
                onReconnect={handleReconnect}
                onLogout={handleLogoutWa}
              />
            </div>
          )}

          <aside className="utility-rail">
            <CommandReference />
            {isLoggedIn && <ActivityLog logs={logs} onClear={() => setLogs([])} />}
          </aside>
        </main>
      )}
    </div>
  );
}
