import { useState } from 'react';

const COMMANDS = [
  { syntax: '/s', desc: 'Sticker gambar atau video tanpa suara' },
  { syntax: '/s.NamaPack', desc: 'Sticker dengan nama pack kustom' },
  { syntax: '/sa', desc: 'Sound Sticker (video animasi + audio)' },
  { syntax: '/sa.NamaPack', desc: 'Sound Sticker dengan nama pack kustom' },
  { syntax: '/ai Halo', desc: 'Tanya AI (auto provider + backup fallback)' },
  { syntax: '/ai.gemini Halo', desc: 'Pilih provider spesifik (gemini, gpt, claude, deepseek, grok, kimi)' },
  { syntax: '/ai.gemini neon Halo', desc: 'Pilih model (hydrogen, neon, argon, carbon, flash, pro; effort low)' },
  { syntax: '/panduan', desc: 'Awalan "/" salah atau tanpa media membalas panduan' }
];

export function CommandReference() {
  const [copiedCmd, setCopiedCmd] = useState('');

  async function handleCopy(syntax) {
    await navigator.clipboard.writeText(syntax);
    setCopiedCmd(syntax);
    setTimeout(() => setCopiedCmd(''), 1200);
  }

  return (
    <section className="rail-section" aria-label="Referensi perintah bot">
      <h2>Format Perintah Chat</h2>
      <p className="rail-subtitle">
        Klik perintah untuk menyalin. Di chat pribadi, wajib diawali garis miring. Di grup, wajib tag bot terlebih dahulu sebelum garis miring (contoh: <code>@bot /s</code>).
      </p>

      <div className="cmd-table">
        {COMMANDS.map((item) => (
          <div className="cmd-row" key={item.syntax}>
            <button
              type="button"
              className="cmd-syntax"
              onClick={() => handleCopy(item.syntax)}
              title="Salin perintah"
            >
              {copiedCmd === item.syntax ? 'Tersalin' : item.syntax}
            </button>
            <span className="cmd-desc">{item.desc}</span>
          </div>
        ))}
      </div>

      <p className="watermark-note">
        Author watermark terkunci pada EXIF: <code>Mezuu.dev</code>
      </p>
    </section>
  );
}
