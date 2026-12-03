import { useCallback, useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { ActivityLog } from './components/ActivityLog.jsx';
import { CommandReference } from './components/CommandReference.jsx';
import { DeviceLinker } from './components/DeviceLinker.jsx';
import { ServerConfigBar } from './components/ServerConfigBar.jsx';

const STORAGE_URL_KEY = 'wa_bot_backend_url';
const STORAGE_PASS_KEY = 'wa_bot_admin_password';

function getDefaultBackendUrl() {
  if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') {
    return 'http://localhost:7860';
  }
  return '';
}

const STATUS_LABELS = {
  disconnected: 'WhatsApp Terputus',
  connecting: 'Menghubungkan WhatsApp...',
  qr: 'Menunggu Scan QR',
  pairing: 'Menunggu Kode Pairing',
  connected: 'WhatsApp Terhubung'
};

export default function App() {
  const [backendUrl, setBackendUrl] = useState(
    () => localStorage.getItem(STORAGE_URL_KEY) || getDefaultBackendUrl()
  );
  const [password, setPassword] = useState('');
  const [socketConnected, setSocketConnected] = useState(false);
  const [feedback, setFeedback] = useState({ text: '', type: '' });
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

  const connectSocket = useCallback(
    (rawUrl, rawPass) => {
      const normalizedUrl = rawUrl.trim().replace(/\/+$/, '');
      if (!normalizedUrl || !rawPass) return;

      if (socketRef.current) {
        socketRef.current.disconnect();
        socketRef.current = null;
      }

      setBackendUrl(normalizedUrl);
      setPassword(rawPass);
      setFeedback({ text: 'Menghubungkan ke backend...', type: '' });

      const sock = io(normalizedUrl, {
        auth: { password: rawPass }
      });

      sock.on('connect', () => {
        localStorage.setItem(STORAGE_URL_KEY, normalizedUrl);
        localStorage.removeItem(STORAGE_PASS_KEY);
        setSocketConnected(true);
        setFeedback({ text: 'Panel terhubung ke backend.', type: 'success' });
        pushLog(`Terhubung ke backend: ${normalizedUrl}`, 'success');
      });

      sock.on('connect_error', (err) => {
        setSocketConnected(false);
        setFeedback({ text: `Gagal terhubung: ${err.message}`, type: 'error' });
        pushLog(`Koneksi panel gagal: ${err.message}`, 'error');
      });

      sock.on('disconnect', (reason) => {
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
    [pushLog]
  );

  useEffect(() => {
    localStorage.removeItem(STORAGE_PASS_KEY);
    return () => {
      if (socketRef.current) {
        socketRef.current.disconnect();
      }
    };
  }, []);

  function handleResetServer() {
    localStorage.removeItem(STORAGE_URL_KEY);
    localStorage.removeItem(STORAGE_PASS_KEY);
    if (socketRef.current) {
      socketRef.current.disconnect();
      socketRef.current = null;
    }
    setSocketConnected(false);
    setBackendUrl(getDefaultBackendUrl());
    setPassword('');
    setWaState({ status: 'disconnected', qrDataUrl: null, pairingCode: null, user: null });
    setFeedback({ text: 'Pengaturan server direset.', type: '' });
  }

  async function apiPost(path, body = {}) {
    const res = await fetch(`${backendUrl}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-password': password
      },
      body: JSON.stringify(body)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    return data;
  }

  async function handleRequestPairingCode(phoneNumber) {
    return apiPost('/api/whatsapp/pairing-code', { phoneNumber });
  }

  async function handleReconnect() {
    try {
      await apiPost('/api/whatsapp/reconnect');
    } catch (err) {
      pushLog(`Gagal reconnect: ${err.message}`, 'error');
    }
  }

  async function handleLogout() {
    try {
      await apiPost('/api/whatsapp/logout');
      pushLog('Sesi WhatsApp berhasil di-logout.', 'warn');
    } catch (err) {
      pushLog(`Gagal logout: ${err.message}`, 'error');
    }
  }

  const statusText = socketConnected
    ? STATUS_LABELS[waState.status] || waState.status
    : 'Backend Offline';

  return (
    <div className="studio-shell">
      <header className="masthead">
        <div className="masthead-title">
          <span className="brand-tag">MEZUU.DEV / STICKER STUDIO</span>
          <h1>WhatsApp Sticker Bot</h1>
        </div>
        <div className="masthead-right">
          <div
            className="status-chip"
            data-state={socketConnected ? waState.status : 'disconnected'}
            role="status"
          >
            <span className="status-marker" aria-hidden="true" />
            <span>{statusText}</span>
          </div>
        </div>
      </header>

      <ServerConfigBar
        backendUrl={backendUrl}
        password={password}
        socketConnected={socketConnected}
        feedback={feedback}
        onConnect={connectSocket}
        onReset={handleResetServer}
      />

      <main className="workspace-grid">
        <DeviceLinker
          socketConnected={socketConnected}
          waState={waState}
          onRequestPairingCode={handleRequestPairingCode}
          onReconnect={handleReconnect}
          onLogout={handleLogout}
        />

        <aside className="utility-rail">
          <CommandReference />
          <ActivityLog logs={logs} onClear={() => setLogs([])} />
        </aside>
      </main>
    </div>
  );
}
