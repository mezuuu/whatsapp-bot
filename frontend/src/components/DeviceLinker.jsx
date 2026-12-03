import { useState } from 'react';

export function DeviceLinker({
  socketConnected,
  waState,
  onRequestPairingCode,
  onReconnect,
  onLogout
}) {
  const [activeTab, setActiveTab] = useState('qr');
  const [phoneInput, setPhoneInput] = useState('');
  const [pairingFeedback, setPairingFeedback] = useState({ text: '', type: '' });
  const [isRequestingCode, setIsRequestingCode] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  const isConnected = waState.status === 'connected';
  const userPhone = waState.user?.id ? waState.user.id.split(':')[0] : '';

  async function handlePairingSubmit(e) {
    e.preventDefault();
    const cleaned = phoneInput.replace(/\D/g, '');
    if (cleaned.length < 8) {
      setPairingFeedback({
        text: 'Masukkan nomor valid dengan kode negara (contoh: 6281234567890).',
        type: 'error'
      });
      return;
    }

    setIsRequestingCode(true);
    setPairingFeedback({ text: 'Meminta kode verifikasi dari WhatsApp...', type: '' });

    try {
      await onRequestPairingCode(cleaned);
      setPairingFeedback({
        text: 'Kode verifikasi siap dimasukkan di aplikasi WhatsApp Anda.',
        type: 'success'
      });
    } catch (err) {
      setPairingFeedback({ text: err.message, type: 'error' });
    } finally {
      setIsRequestingCode(false);
    }
  }

  async function handleCopyCode() {
    if (!waState.pairingCode) return;
    await navigator.clipboard.writeText(waState.pairingCode);
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 1500);
  }

  function handleLogoutClick() {
    if (window.confirm('Putuskan tautan WhatsApp dan hapus sesi login saat ini?')) {
      onLogout();
    }
  }

  return (
    <section className="stage-panel" aria-label="Penautan perangkat WhatsApp">
      <div className="panel-head">
        <h2>Tautkan Perangkat WhatsApp</h2>
        <div className="actions-row">
          <button
            type="button"
            className="btn btn-secondary btn-compact"
            onClick={onReconnect}
            disabled={!socketConnected}
          >
            Reconnect
          </button>
          <button
            type="button"
            className="btn btn-danger btn-compact"
            onClick={handleLogoutClick}
            disabled={!socketConnected || waState.status === 'disconnected'}
          >
            Logout WA
          </button>
        </div>
      </div>

      {isConnected ? (
        <div className="connected-sheet">
          <h3>WhatsApp Aktif &amp; Terhubung</h3>
          <p className="connected-identity">
            {waState.user?.name || 'WhatsApp User'} (+{userPhone || '-'})
          </p>
          <p className="hint">
            Bot siap menerima pesan gambar atau video dengan caption <code>/s</code> maupun{' '}
            <code>/sa</code>. Pesan tanpa awalan garis miring tidak akan dibalas.
          </p>
        </div>
      ) : (
        <>
          <div className="mode-tabs" role="tablist" aria-label="Metode penautan WhatsApp">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'qr'}
              className="mode-tab"
              onClick={() => setActiveTab('qr')}
            >
              Scan QR Code
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'pairing'}
              className="mode-tab"
              onClick={() => setActiveTab('pairing')}
            >
              Kode Verifikasi (Pairing)
            </button>
          </div>

          {activeTab === 'qr' ? (
            <div className="qr-stage" role="tabpanel">
              <div className="qr-canvas">
                {waState.qrDataUrl ? (
                  <img src={waState.qrDataUrl} alt="QR Code Tautan WhatsApp" />
                ) : (
                  <p className="qr-empty">
                    {socketConnected
                      ? 'Menunggu QR Code dari backend. Klik Reconnect jika belum muncul.'
                      : 'Hubungkan panel ke backend di atas untuk menampilkan QR Code.'}
                  </p>
                )}
              </div>
              <p className="step-caption">
                Buka <strong>WhatsApp &rsaquo; Perangkat Tertaut &rsaquo; Tautkan Perangkat</strong>, lalu arahkan kamera ke QR di atas.
              </p>
            </div>
          ) : (
            <div className="pairing-stack" role="tabpanel">
              <form className="pairing-stack" onSubmit={handlePairingSubmit}>
                <div className="field">
                  <label htmlFor="wa-phone">Nomor WhatsApp (kode negara tanpa tanda +)</label>
                  <input
                    id="wa-phone"
                    type="tel"
                    value={phoneInput}
                    onChange={(e) => setPhoneInput(e.target.value)}
                    placeholder="6281234567890"
                    pattern="[0-9]{8,15}"
                    required
                  />
                </div>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={!socketConnected || isRequestingCode}
                >
                  {isRequestingCode ? 'Memproses...' : 'Minta Kode Verifikasi'}
                </button>
              </form>

              {waState.pairingCode && (
                <div className="code-ticket">
                  <span className="code-ticket-label">Kode Verifikasi 8-Digit:</span>
                  <div className="code-ticket-row">
                    <span className="code-value">{waState.pairingCode}</span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-compact"
                      onClick={handleCopyCode}
                    >
                      {copiedCode ? 'Tersalin' : 'Salin Kode'}
                    </button>
                  </div>
                  <p className="hint">
                    Di aplikasi WhatsApp HP Anda, pilih <strong>Tautkan dengan nomor telepon saja</strong> lalu masukkan kode ini.
                  </p>
                </div>
              )}

              {pairingFeedback.text && (
                <p className={`feedback-msg ${pairingFeedback.type}`} role="status">
                  {pairingFeedback.text}
                </p>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
