import { useEffect, useRef, useState } from 'react';

export function ActivityLog({ logs, onClear }) {
  const [filter, setFilter] = useState('all');
  const feedRef = useRef(null);

  const visibleLogs =
    filter === 'errors' ? logs.filter((item) => item.level === 'error' || item.level === 'warn') : logs;

  useEffect(() => {
    if (feedRef.current) {
      feedRef.current.scrollTop = feedRef.current.scrollHeight;
    }
  }, [visibleLogs.length]);

  return (
    <section className="rail-section" aria-label="Log aktivitas bot">
      <div className="log-header">
        <h2>Aktivitas Real-Time</h2>
        <div className="log-filters">
          <button
            type="button"
            className="btn btn-secondary btn-compact"
            onClick={() => setFilter((f) => (f === 'all' ? 'errors' : 'all'))}
          >
            {filter === 'all' ? 'Semua' : 'Peringatan/Error'}
          </button>
          <button type="button" className="btn btn-secondary btn-compact" onClick={onClear}>
            Bersihkan
          </button>
        </div>
      </div>

      <div className="log-feed" ref={feedRef}>
        {visibleLogs.length === 0 ? (
          <p className="log-empty-state">
            Belum ada log. Saat QR muncul atau sticker diproses, catatan aktivitas tampil di sini.
          </p>
        ) : (
          visibleLogs.map((entry, idx) => {
            const time = new Date(entry.timestamp).toLocaleTimeString('id-ID', { hour12: false });
            return (
              <div className="log-line" data-level={entry.level || 'info'} key={`${entry.timestamp}-${idx}`}>
                <span className="log-time">{time}</span>
                <span className="log-text">{entry.message}</span>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
