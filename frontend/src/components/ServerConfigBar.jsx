import { useState } from 'react';

export function ServerConfigBar({
  backendUrl,
  password,
  socketConnected,
  feedback,
  onConnect,
  onReset
}) {
  const [urlInput, setUrlInput] = useState(backendUrl);
  const [passInput, setPassInput] = useState(password);
  const [isEditing, setIsEditing] = useState(!socketConnected);

  const showForm = !socketConnected || isEditing;

  function handleSubmit(e) {
    e.preventDefault();
    onConnect(urlInput, passInput);
    setIsEditing(false);
  }

  function handleReset() {
    onReset();
    setUrlInput('');
    setPassInput('');
    setIsEditing(true);
  }

  return (
    <section className="server-strip" aria-label="Konfigurasi server backend">
      <div className="server-strip-summary">
        <div className="server-meta">
          <strong>Backend:</strong>
          <code>{backendUrl || 'Belum diatur'}</code>
          <span>{socketConnected ? 'Panel tersambung' : 'Panel belum tersambung'}</span>
        </div>
        <div className="actions-row">
          {socketConnected && (
            <button
              type="button"
              className="btn btn-secondary btn-compact"
              onClick={() => setIsEditing((prev) => !prev)}
            >
              {isEditing ? 'Tutup' : 'Ubah Server'}
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary btn-compact"
            onClick={handleReset}
          >
            Reset
          </button>
        </div>
      </div>

      {showForm && (
        <form
          className={`server-form ${!socketConnected ? 'standalone' : ''}`}
          onSubmit={handleSubmit}
        >
          <div className="field">
            <label htmlFor="backend-url">URL Backend (Hugging Face / Lokal)</label>
            <input
              id="backend-url"
              type="url"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="https://username-space.hf.space atau http://localhost:7860"
              required
            />
          </div>
          <div className="field">
            <label htmlFor="admin-password">Admin Password</label>
            <input
              id="admin-password"
              type="password"
              value={passInput}
              onChange={(e) => setPassInput(e.target.value)}
              placeholder="Masukkan ADMIN_PASSWORD backend"
              required
            />
          </div>
          <button type="submit" className="btn btn-primary">
            Hubungkan Panel
          </button>
        </form>
      )}

      {feedback.text && (
        <p className={`feedback-msg ${feedback.type}`} role="status">
          {feedback.text}
        </p>
      )}
    </section>
  );
}
