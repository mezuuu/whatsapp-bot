import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  clearAdminServerUrl,
  getDefaultBackendUrl,
  normalizeUrl,
  saveAdminServerUrl
} from '../lib/backendUrl.js';
import { PasswordInput } from './PasswordInput.jsx';

const WA_LABELS = {
  connected: 'Terhubung',
  qr: 'Menunggu QR',
  pairing: 'Menunggu Pairing',
  connecting: 'Menghubungkan',
  disconnected: 'Terputus'
};

function generateStrongPassword(len = 12) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(len);
  window.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

function addDaysToLocalInput(days) {
  const dt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

function formatDateTime(iso) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toLocaleString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function toLocalDatetimeValue(iso) {
  if (!iso) return addDaysToLocalInput(30);
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return addDaysToLocalInput(30);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function AdminDashboard({
  backendUrl,
  authSession,
  overview,
  loading,
  error,
  onRefresh,
  onCreateToken,
  onUpdateToken,
  onDeleteToken,
  onUserWaAction,
  onUpdateAdminCredentials,
  onChangeServerUrl
}) {
  const [activeTab, setActiveTab] = useState('tokens');
  const [actionBanner, setActionBanner] = useState({ type: '', text: '' });

  // Create form state
  const [newTokenId, setNewTokenId] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [newExpiryMode, setNewExpiryMode] = useState('permanent');
  const [newExpiresAt, setNewExpiresAt] = useState(() => addDaysToLocalInput(30));
  const [newAiEnabled, setNewAiEnabled] = useState(true);
  const [newDailyQuota, setNewDailyQuota] = useState('');
  const [creating, setCreating] = useState(false);

  // Filter & selection state
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [busyId, setBusyId] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState('');
  const [editingToken, setEditingToken] = useState(null);

  // Edit modal form state
  const [editLabel, setEditLabel] = useState('');
  const [editPassword, setEditPassword] = useState('');
  const [editExpiryMode, setEditExpiryMode] = useState('permanent');
  const [editExpiresAt, setEditExpiresAt] = useState('');
  const [editAiEnabled, setEditAiEnabled] = useState(true);
  const [editDailyQuota, setEditDailyQuota] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  // Admin credential settings state
  const [adminTokenInput, setAdminTokenInput] = useState(
    () => overview?.adminConfig?.tokenId || authSession?.tokenId || ''
  );
  const [adminCurrPass, setAdminCurrPass] = useState('');
  const [adminNewPass, setAdminNewPass] = useState('');
  const [savingAdminCreds, setSavingAdminCreds] = useState(false);

  // Server URL control state (Admin only)
  const [serverUrlInput, setServerUrlInput] = useState(backendUrl);
  const [serverHealthStatus, setServerHealthStatus] = useState('');

  useEffect(() => {
    if (overview?.adminConfig?.tokenId) {
      setAdminTokenInput(overview.adminConfig.tokenId);
    }
  }, [overview?.adminConfig?.tokenId]);

  useEffect(() => {
    setServerUrlInput(backendUrl);
  }, [backendUrl]);

  const closeEditModal = useCallback(() => {
    setEditingToken(null);
    setEditPassword('');
  }, []);

  useEffect(() => {
    if (!editingToken) return undefined;
    function onKeyDown(e) {
      if (e.key === 'Escape') closeEditModal();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editingToken, closeEditModal]);

  function openEditModal(item) {
    setEditingToken(item);
    setEditLabel(item.label || '');
    setEditPassword('');
    setEditExpiryMode(item.expiryMode || 'permanent');
    setEditExpiresAt(toLocalDatetimeValue(item.expiresAt));
    setEditAiEnabled(item.permissions?.aiEnabled !== false);
    setEditDailyQuota(item.permissions?.dailyQuota ? String(item.permissions.dailyQuota) : '');
  }

  async function handleCreateSubmit(e) {
    e.preventDefault();
    setCreating(true);
    setActionBanner({ type: '', text: '' });
    try {
      const payload = {
        tokenId: newTokenId.trim(),
        password: newPassword,
        label: newLabel.trim(),
        expiryMode: newExpiryMode,
        expiresAt: newExpiryMode === 'expires_at' ? new Date(newExpiresAt).toISOString() : null,
        aiEnabled: newAiEnabled,
        dailyQuota: newDailyQuota.trim() ? Number(newDailyQuota) : null
      };
      const res = await onCreateToken(payload);
      setActionBanner({
        type: 'success',
        text: `Token "${res.record.tokenId}" berhasil dibuat (${res.record.expiryMode === 'permanent' ? 'Permanent' : `Exp ${formatDateTime(res.record.expiresAt)}`}).`
      });
      setNewTokenId('');
      setNewPassword('');
      setNewLabel('');
      setNewDailyQuota('');
    } catch (err) {
      setActionBanner({ type: 'error', text: err.message });
    } finally {
      setCreating(false);
    }
  }

  async function handleEditSubmit(e) {
    e.preventDefault();
    if (!editingToken) return;
    setSavingEdit(true);
    setActionBanner({ type: '', text: '' });
    try {
      await onUpdateToken(editingToken.id, {
        label: editLabel.trim(),
        ...(editPassword ? { password: editPassword } : {}),
        expiryMode: editExpiryMode,
        expiresAt: editExpiryMode === 'expires_at' ? new Date(editExpiresAt).toISOString() : null,
        aiEnabled: editAiEnabled,
        dailyQuota: editDailyQuota.trim() ? Number(editDailyQuota) : null
      });
      setActionBanner({ type: 'success', text: `Token "${editingToken.tokenId}" diperbarui.` });
      closeEditModal();
    } catch (err) {
      setActionBanner({ type: 'error', text: err.message });
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleToggleSuspend(item) {
    setBusyId(item.id);
    setActionBanner({ type: '', text: '' });
    try {
      await onUpdateToken(item.id, { suspended: !item.suspended });
      setActionBanner({
        type: 'success',
        text: item.suspended
          ? `Token "${item.tokenId}" diaktifkan kembali.`
          : `Token "${item.tokenId}" disuspend.`
      });
    } catch (err) {
      setActionBanner({ type: 'error', text: err.message });
    } finally {
      setBusyId('');
    }
  }

  async function handleWaControl(item, action) {
    setBusyId(item.id);
    setActionBanner({ type: '', text: '' });
    try {
      await onUserWaAction(item.id, action);
      setActionBanner({
        type: 'success',
        text: `Perintah ${action === 'reconnect' ? 'Reconnect WA' : 'Force Logout WA'} dijalankan untuk "${item.tokenId}".`
      });
    } catch (err) {
      setActionBanner({ type: 'error', text: err.message });
    } finally {
      setBusyId('');
    }
  }

  async function handleDelete(item) {
    setBusyId(item.id);
    setActionBanner({ type: '', text: '' });
    try {
      await onDeleteToken(item.id);
      setConfirmDeleteId('');
      setActionBanner({
        type: 'success',
        text: `Token "${item.tokenId}" dan sesi WA-nya dihapus permanen.`
      });
    } catch (err) {
      setActionBanner({ type: 'error', text: err.message });
    } finally {
      setBusyId('');
    }
  }

  async function handleAdminCredsSubmit(e) {
    e.preventDefault();
    setSavingAdminCreds(true);
    setActionBanner({ type: '', text: '' });
    try {
      const res = await onUpdateAdminCredentials({
        currentPassword: adminCurrPass,
        newTokenId: adminTokenInput.trim(),
        newPassword: adminNewPass
      });
      setAdminCurrPass('');
      setAdminNewPass('');
      setActionBanner({
        type: 'success',
        text: `Kredensial Admin diperbarui. Token Admin aktif sekarang: "${res.tokenId}".`
      });
    } catch (err) {
      setActionBanner({ type: 'error', text: err.message });
    } finally {
      setSavingAdminCreds(false);
    }
  }

  async function handleTestServerUrl() {
    const clean = normalizeUrl(serverUrlInput);
    if (!clean) return;
    setServerHealthStatus('Menguji...');
    try {
      const res = await fetch(`${clean}/`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setServerHealthStatus(
        `OK · WA Admin: ${data.whatsapp || '-'} (${data.connected_sessions ?? 0} sesi online)`
      );
    } catch (err) {
      setServerHealthStatus(`Gagal: ${err.message}`);
    }
  }

  const tokens = overview?.tokens || [];
  const stats = overview?.stats || {
    totalTokens: 0,
    activeTokens: 0,
    suspendedTokens: 0,
    expiredTokens: 0,
    connectedWaCount: 0,
    todayCommandsTotal: 0
  };
  const auditLogs = overview?.auditLogs || [];

  const filteredTokens = useMemo(() => {
    const q = search.trim().toLowerCase();
    return tokens.filter((item) => {
      if (statusFilter === 'active' && item.status !== 'active') return false;
      if (statusFilter === 'suspended' && item.status !== 'suspended') return false;
      if (statusFilter === 'expired' && item.status !== 'expired') return false;
      if (statusFilter === 'wa_online' && item.waStatus !== 'connected') return false;
      if (!q) return true;
      return (
        item.tokenId.toLowerCase().includes(q) ||
        item.label.toLowerCase().includes(q) ||
        (item.waPhone || '').includes(q)
      );
    });
  }, [tokens, search, statusFilter]);

  return (
    <section className="admin-shell" aria-label="Dashboard Kontrol Penuh Admin">
      <div className="kpi-grid">
        <div className="kpi-card">
          <span className="kpi-label">Total Token User</span>
          <strong className="kpi-value">{stats.totalTokens}</strong>
          <span className="kpi-meta">{stats.activeTokens} aktif</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Nonaktif / Expired</span>
          <strong className="kpi-value">{stats.suspendedTokens + stats.expiredTokens}</strong>
          <span className="kpi-meta">
            {stats.suspendedTokens} suspend · {stats.expiredTokens} expired
          </span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">WhatsApp Online</span>
          <strong className="kpi-value">{stats.connectedWaCount}</strong>
          <span className="kpi-meta">
            Admin WA: {WA_LABELS[overview?.adminSession?.waStatus] || '-'}
          </span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Perintah User Hari Ini</span>
          <strong className="kpi-value">{stats.todayCommandsTotal}</strong>
          <span className="kpi-meta">Sticker & AI</span>
        </div>
      </div>

      <div className="admin-subnav" role="tablist" aria-label="Menu Admin">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'tokens'}
          className="subnav-tab"
          onClick={() => setActiveTab('tokens')}
        >
          Manajemen Token ({tokens.length})
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'settings'}
          className="subnav-tab"
          onClick={() => setActiveTab('settings')}
        >
          Admin & Server URL
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'audit'}
          className="subnav-tab"
          onClick={() => setActiveTab('audit')}
        >
          Audit Log ({auditLogs.length})
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-compact subnav-refresh"
          onClick={onRefresh}
          disabled={loading}
        >
          {loading ? 'Menyegarkan...' : 'Refresh Data'}
        </button>
      </div>

      {(actionBanner.text || error) && (
        <p className={`feedback-banner ${actionBanner.type || 'error'}`} role="alert">
          <span className="feedback-tag">
            {actionBanner.type === 'success' ? 'Berhasil' : 'Info'}
          </span>
          <span>{actionBanner.text || error}</span>
        </p>
      )}

      {activeTab === 'tokens' && (
        <div className="admin-tokens-layout">
          <section className="stage-panel">
            <div className="panel-head">
              <div>
                <h2>Tambah Token Baru</h2>
                <p className="panel-sub">
                  Buat token + password untuk user. Setiap token mendapat sesi WhatsApp terisolasi.
                </p>
              </div>
            </div>

            <form className="token-create-grid" onSubmit={handleCreateSubmit}>
              <div className="field">
                <label htmlFor="create-token-id">Custom Token (Opsional)</label>
                <input
                  id="create-token-id"
                  type="text"
                  value={newTokenId}
                  onChange={(e) => setNewTokenId(e.target.value)}
                  placeholder="Kosongkan -> auto user_16karakter"
                  spellCheck="false"
                />
              </div>

              <div className="field">
                <div className="label-row">
                  <label htmlFor="create-token-pass">Password Token (Min 6 karakter)</label>
                  <button
                    type="button"
                    className="inline-helper-btn"
                    onClick={() => setNewPassword(generateStrongPassword(12))}
                  >
                    Acak
                  </button>
                </div>
                <PasswordInput
                  id="create-token-pass"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Password untuk user login"
                  minLength={6}
                  required
                />
              </div>

              <div className="field">
                <label htmlFor="create-token-label">Label / Nama Klien</label>
                <input
                  id="create-token-label"
                  type="text"
                  value={newLabel}
                  onChange={(e) => setNewLabel(e.target.value)}
                  placeholder="Misal: Klien Toko Maju"
                  maxLength={64}
                />
              </div>

              <div className="field">
                <span className="field-label">Masa Berlaku</span>
                <div className="expiry-switch">
                  <button
                    type="button"
                    aria-pressed={newExpiryMode === 'permanent'}
                    className={`pill-choice ${newExpiryMode === 'permanent' ? 'active' : ''}`}
                    onClick={() => setNewExpiryMode('permanent')}
                  >
                    Permanent
                  </button>
                  <button
                    type="button"
                    aria-pressed={newExpiryMode === 'expires_at'}
                    className={`pill-choice ${newExpiryMode === 'expires_at' ? 'active' : ''}`}
                    onClick={() => setNewExpiryMode('expires_at')}
                  >
                    Expired Date
                  </button>
                </div>
              </div>

              {newExpiryMode === 'expires_at' && (
                <div className="field field-span-2">
                  <div className="label-row">
                    <label htmlFor="create-expires-at">Tanggal & Jam Kedaluwarsa</label>
                    <div className="preset-row">
                      {[7, 30, 90].map((d) => (
                        <button
                          key={d}
                          type="button"
                          className="inline-helper-btn"
                          onClick={() => setNewExpiresAt(addDaysToLocalInput(d))}
                        >
                          +{d} Hari
                        </button>
                      ))}
                    </div>
                  </div>
                  <input
                    id="create-expires-at"
                    type="datetime-local"
                    value={newExpiresAt}
                    onChange={(e) => setNewExpiresAt(e.target.value)}
                    required
                  />
                </div>
              )}

              <div className="field">
                <label htmlFor="create-quota">Kuota Perintah / Hari (Opsional)</label>
                <input
                  id="create-quota"
                  type="number"
                  min="1"
                  value={newDailyQuota}
                  onChange={(e) => setNewDailyQuota(e.target.value)}
                  placeholder="Kosong = Unlimited"
                />
              </div>

              <div className="field checkbox-field">
                <label className="checkbox-label" htmlFor="create-ai-enabled">
                  <input
                    id="create-ai-enabled"
                    type="checkbox"
                    checked={newAiEnabled}
                    onChange={(e) => setNewAiEnabled(e.target.checked)}
                  />
                  <span>
                    Izinkan fitur AI Chatbot (<code>/ai</code>)
                  </span>
                </label>
              </div>

              <div className="field-span-full">
                <button type="submit" className="btn btn-primary" disabled={creating}>
                  {creating ? 'Menyimpan Token...' : 'Buat Token User'}
                </button>
              </div>
            </form>
          </section>

          <section className="stage-panel">
            <div className="panel-head">
              <div>
                <h2>Daftar Token & Kontrol WA</h2>
                <p className="panel-sub">
                  Kelola masa aktif, izin AI, kuota, suspend, dan sesi WhatsApp setiap token.
                </p>
              </div>
            </div>

            <div className="toolbar-row">
              <input
                id="admin-token-search"
                name="tokenSearch"
                type="search"
                className="search-input"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Cari token, label, atau nomor WA..."
                aria-label="Cari token"
              />
              <div className="filter-chips">
                {[
                  ['all', 'Semua'],
                  ['active', 'Aktif'],
                  ['wa_online', 'WA Online'],
                  ['suspended', 'Suspend'],
                  ['expired', 'Expired']
                ].map(([val, txt]) => (
                  <button
                    key={val}
                    type="button"
                    className={`filter-chip ${statusFilter === val ? 'active' : ''}`}
                    onClick={() => setStatusFilter(val)}
                  >
                    {txt}
                  </button>
                ))}
              </div>
            </div>

            <div className="token-list">
              {filteredTokens.length === 0 ? (
                <p className="token-empty-state">
                  Tidak ada token yang cocok dengan filter saat ini.
                </p>
              ) : (
                filteredTokens.map((item) => {
                  const isBusy = busyId === item.id;
                  return (
                    <article key={item.id} className="admin-token-card">
                      <div className="admin-token-top">
                        <div>
                          <div className="token-row-title">
                            <code className="token-id-pill">{item.tokenId}</code>
                            <strong>{item.label}</strong>
                            <span className="token-status-badge" data-status={item.status}>
                              {item.status === 'active'
                                ? 'Aktif'
                                : item.status === 'suspended'
                                  ? 'Suspended'
                                  : 'Expired'}
                            </span>
                            <span className="token-status-badge" data-status={item.waStatus}>
                              WA: {WA_LABELS[item.waStatus] || item.waStatus}
                              {item.waPhone ? ` (+${item.waPhone})` : ''}
                            </span>
                          </div>
                          <div className="token-meta-grid">
                            <span>
                              Masa aktif:{' '}
                              <strong>
                                {item.expiryMode === 'permanent'
                                  ? 'Permanent'
                                  : formatDateTime(item.expiresAt)}
                              </strong>
                            </span>
                            <span>
                              AI: <strong>{item.permissions?.aiEnabled ? 'On' : 'Off'}</strong>
                            </span>
                            <span>
                              Pakai hari ini:{' '}
                              <strong>
                                {item.usage?.todayCount ?? 0}
                                {item.permissions?.dailyQuota ? ` / ${item.permissions.dailyQuota}` : ' / Unl'}
                              </strong>
                            </span>
                            <span>Login terakhir: {formatDateTime(item.lastLoginAt)}</span>
                          </div>
                        </div>

                        <div className="admin-token-actions">
                          <button
                            type="button"
                            className="btn btn-secondary btn-compact"
                            disabled={isBusy}
                            onClick={() => openEditModal(item)}
                          >
                            Edit
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-compact"
                            disabled={isBusy}
                            onClick={() => handleToggleSuspend(item)}
                          >
                            {item.suspended ? 'Aktifkan' : 'Suspend'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-compact"
                            disabled={isBusy || item.suspended || item.expired}
                            onClick={() => handleWaControl(item, 'reconnect')}
                          >
                            Reconnect WA
                          </button>
                          <button
                            type="button"
                            className="btn btn-secondary btn-compact"
                            disabled={isBusy || item.waStatus === 'disconnected'}
                            onClick={() => handleWaControl(item, 'logout')}
                          >
                            Logout WA
                          </button>
                          {confirmDeleteId === item.id ? (
                            <>
                              <button
                                type="button"
                                className="btn btn-danger btn-compact"
                                disabled={isBusy}
                                onClick={() => handleDelete(item)}
                              >
                                {isBusy ? 'Menghapus...' : 'Konfirmasi Hapus'}
                              </button>
                              <button
                                type="button"
                                className="btn btn-secondary btn-compact"
                                disabled={isBusy}
                                onClick={() => setConfirmDeleteId('')}
                              >
                                Batal
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-danger btn-compact"
                              disabled={isBusy}
                              onClick={() => setConfirmDeleteId(item.id)}
                            >
                              Hapus
                            </button>
                          )}
                        </div>
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          </section>
        </div>
      )}

      {activeTab === 'settings' && (
        <div className="admin-settings-grid">
          <section className="stage-panel">
            <div className="panel-head">
              <div>
                <h2>Custom Token & Password Admin</h2>
                <p className="panel-sub">
                  Atur Token ID custom Admin (contoh: <code>admin_custom_id</code>) dan password Admin. Perubahan tersimpan langsung secara terenkripsi scrypt.
                </p>
              </div>
            </div>

            <form className="settings-form" onSubmit={handleAdminCredsSubmit}>
              <div className="field">
                <label htmlFor="admin-custom-token">Custom Token Admin</label>
                <input
                  id="admin-custom-token"
                  type="text"
                  value={adminTokenInput}
                  onChange={(e) => setAdminTokenInput(e.target.value)}
                  placeholder="admin_custom_id"
                  spellCheck="false"
                  required
                />
              </div>

              <div className="field">
                <label htmlFor="admin-curr-pass">Password Admin Saat Ini (Verifikasi)</label>
                <PasswordInput
                  id="admin-curr-pass"
                  value={adminCurrPass}
                  onChange={(e) => setAdminCurrPass(e.target.value)}
                  placeholder="Masukkan password admin sekarang"
                  required
                />
              </div>

              <div className="field">
                <label htmlFor="admin-new-pass">Password Admin Baru (Opsional jika hanya ganti Token)</label>
                <PasswordInput
                  id="admin-new-pass"
                  value={adminNewPass}
                  onChange={(e) => setAdminNewPass(e.target.value)}
                  placeholder="Kosongkan jika password tetap"
                  minLength={6}
                />
              </div>

              <button type="submit" className="btn btn-primary" disabled={savingAdminCreds}>
                {savingAdminCreds ? 'Menyimpan...' : 'Simpan Kredensial Admin'}
              </button>
            </form>
          </section>

          <section className="stage-panel">
            <div className="panel-head">
              <div>
                <h2>URL Backend Server (Khusus Admin)</h2>
                <p className="panel-sub">
                  User komersial hanya memakai Token + Password tanpa melihat URL ini. Anda bisa menguji atau mengubah target URL pada browser ini.
                </p>
              </div>
            </div>

            <div className="settings-form">
              <div className="field">
                <label htmlFor="admin-server-url-edit">URL Backend Aktif</label>
                <input
                  id="admin-server-url-edit"
                  type="url"
                  value={serverUrlInput}
                  onChange={(e) => setServerUrlInput(e.target.value)}
                />
              </div>

              <div className="actions-row">
                <button
                  type="button"
                  className="btn btn-primary btn-compact"
                  onClick={() => {
                    const next = saveAdminServerUrl(serverUrlInput);
                    onChangeServerUrl(next);
                    setActionBanner({ type: 'success', text: `URL Server diatur ke ${next}` });
                  }}
                >
                  Simpan URL Override
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-compact"
                  onClick={handleTestServerUrl}
                >
                  Uji Health
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-compact"
                  onClick={() => {
                    clearAdminServerUrl();
                    const def = getDefaultBackendUrl();
                    setServerUrlInput(def);
                    onChangeServerUrl(def);
                  }}
                >
                  Reset ke Default
                </button>
              </div>

              {serverHealthStatus && <p className="panel-sub">{serverHealthStatus}</p>}
            </div>
          </section>
        </div>
      )}

      {activeTab === 'audit' && (
        <section className="stage-panel">
          <div className="panel-head">
            <div>
              <h2>Audit Log Keamanan & Aktivitas</h2>
              <p className="panel-sub">
                Catatan login berhasil/gagal, perubahan token, serta kontrol sesi WhatsApp.
              </p>
            </div>
          </div>

          {auditLogs.length === 0 ? (
            <p className="token-empty-state">Belum ada catatan aktivitas.</p>
          ) : (
            <div className="audit-list">
              {auditLogs.map((entry) => (
                <div key={entry.id} className="audit-row">
                  <span className="audit-time">{formatDateTime(entry.timestamp)}</span>
                  <span className="audit-action" data-action={entry.action}>
                    {entry.action}
                  </span>
                  <span className="audit-detail">
                    <strong>{entry.actor}</strong>
                    {entry.target ? ` → ${entry.target}` : ''}: {entry.detail}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {editingToken && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="edit-token-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeEditModal();
          }}
        >
          <div className="modal-card">
            <div className="panel-head">
              <div>
                <h2 id="edit-token-title">Edit Token: {editingToken.tokenId}</h2>
                <p className="panel-sub">Ubah masa aktif, izin, kuota, atau reset password user.</p>
              </div>
              <button type="button" className="btn btn-secondary btn-compact" onClick={closeEditModal}>
                Tutup
              </button>
            </div>

            <form className="settings-form" onSubmit={handleEditSubmit}>
              <div className="field">
                <label htmlFor="edit-label">Label</label>
                <input
                  id="edit-label"
                  type="text"
                  value={editLabel}
                  onChange={(e) => setEditLabel(e.target.value)}
                  maxLength={64}
                />
              </div>

              <div className="field">
                <label htmlFor="edit-pass">Reset Password Baru (Opsional)</label>
                <PasswordInput
                  id="edit-pass"
                  value={editPassword}
                  onChange={(e) => setEditPassword(e.target.value)}
                  placeholder="Kosongkan jika password tidak diubah"
                  minLength={6}
                />
              </div>

              <div className="field">
                <span className="field-label">Masa Berlaku</span>
                <div className="expiry-switch">
                  <button
                    type="button"
                    aria-pressed={editExpiryMode === 'permanent'}
                    className={`pill-choice ${editExpiryMode === 'permanent' ? 'active' : ''}`}
                    onClick={() => setEditExpiryMode('permanent')}
                  >
                    Permanent
                  </button>
                  <button
                    type="button"
                    aria-pressed={editExpiryMode === 'expires_at'}
                    className={`pill-choice ${editExpiryMode === 'expires_at' ? 'active' : ''}`}
                    onClick={() => setEditExpiryMode('expires_at')}
                  >
                    Expired Date
                  </button>
                </div>
              </div>

              {editExpiryMode === 'expires_at' && (
                <div className="field">
                  <div className="label-row">
                    <label htmlFor="edit-expires-at">Tanggal & Jam Kedaluwarsa</label>
                    <div className="preset-row">
                      {[7, 30, 90].map((d) => (
                        <button
                          key={d}
                          type="button"
                          className="inline-helper-btn"
                          onClick={() => setEditExpiresAt(addDaysToLocalInput(d))}
                        >
                          +{d} Hari
                        </button>
                      ))}
                    </div>
                  </div>
                  <input
                    id="edit-expires-at"
                    type="datetime-local"
                    value={editExpiresAt}
                    onChange={(e) => setEditExpiresAt(e.target.value)}
                    required
                  />
                </div>
              )}

              <div className="field">
                <label htmlFor="edit-quota">Kuota Perintah / Hari (Kosong = Unlimited)</label>
                <input
                  id="edit-quota"
                  type="number"
                  min="1"
                  value={editDailyQuota}
                  onChange={(e) => setEditDailyQuota(e.target.value)}
                  placeholder="Unlimited"
                />
              </div>

              <label className="checkbox-label" htmlFor="edit-ai-enabled">
                <input
                  id="edit-ai-enabled"
                  type="checkbox"
                  checked={editAiEnabled}
                  onChange={(e) => setEditAiEnabled(e.target.checked)}
                />
                <span>Izinkan fitur AI Chatbot (`/ai`)</span>
              </label>

              <div className="actions-row">
                <button type="submit" className="btn btn-primary" disabled={savingEdit}>
                  {savingEdit ? 'Menyimpan...' : 'Simpan Perubahan'}
                </button>
                <button type="button" className="btn btn-secondary" onClick={closeEditModal}>
                  Batal
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </section>
  );
}
