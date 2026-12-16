import { promises as fs } from 'fs';
import path from 'path';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { createMessageHandler } from './messageHandler.js';
import { patchStickerAudioProto } from './soundSticker.js';

export class WhatsAppBotManager {
  constructor({
    config,
    io,
    sessionId = 'admin',
    onState,
    onLog,
    getPolicy,
    onCommandExecuted,
    aiMemory,
    groupContacts
  }) {
    this.config = config;
    this.io = io;
    this.sessionId = sessionId;
    this.onState = onState;
    this.onLog = onLog;
    this.getPolicy = getPolicy;
    this.onCommandExecuted = onCommandExecuted;
    this.aiMemory = aiMemory;
    this.groupContacts = groupContacts;
    this.sock = null;
    this.reconnectTimer = null;
    this.isStarting = false;
    this.isStopped = false;
    this.sentMessageIds = new Set();
    this.processedMessageIds = new Set();
    this.recentCommandFingerprints = new Map();
    this.activeAiSessions = new Map();
    this.aiReplyMessageIds = new Set();
    this.state = {
      status: 'disconnected',
      qrDataUrl: null,
      pairingCode: null,
      user: null
    };
  }

  log(message, level = 'info') {
    const entry = {
      message,
      level,
      timestamp: new Date().toISOString()
    };
    console.log(`[${this.sessionId}][${entry.level.toUpperCase()}] ${entry.message}`);
    if (typeof this.onLog === 'function') {
      this.onLog(entry);
    } else if (this.io) {
      this.io.to(`session:${this.sessionId}`).emit('bot:log', entry);
    }
  }

  setState(patch) {
    this.state = { ...this.state, ...patch };
    if (typeof this.onState === 'function') {
      this.onState(this.state);
    } else if (this.io) {
      this.io.to(`session:${this.sessionId}`).emit('wa:state', this.state);
    }
  }

  getState() {
    return this.state;
  }

  async clearAuthDir() {
    await fs.mkdir(this.config.authDir, { recursive: true });
    const entries = await fs.readdir(this.config.authDir);
    for (const entry of entries) {
      if (this.sessionId === 'admin' && entry === 'sessions') continue;
      await fs.rm(path.join(this.config.authDir, entry), {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200
      });
    }
  }

  async start() {
    if (this.isStarting || this.isStopped) return;
    this.isStarting = true;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    try {
      if (this.sock) {
        const staleSock = this.sock;
        this.sock = null;
        try {
          staleSock.ev.removeAllListeners('creds.update');
          staleSock.ev.removeAllListeners('connection.update');
          staleSock.ev.removeAllListeners('messages.upsert');
          staleSock.end(undefined);
        } catch {
          // ignore cleanup errors on stale socket
        }
      }

      patchStickerAudioProto();
      await fs.mkdir(this.config.authDir, { recursive: true });
      await fs.mkdir(this.config.tmpDir, { recursive: true });

      this.setState({
        status: 'connecting',
        qrDataUrl: null,
        pairingCode: null,
        user: null
      });

      const { state, saveCreds } = await useMultiFileAuthState(this.config.authDir);
      const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));

      const sock = makeWASocket({
        ...(version ? { version } : {}),
        auth: state,
        logger: pino({ level: 'silent' }),
        browser: Browsers.ubuntu('Chrome'),
        printQRInTerminal: false,
        markOnlineOnConnect: false
      });

      this.sock = sock;

      const handleMessage = createMessageHandler({
        sock,
        config: this.config,
        log: (msg, level) => this.log(msg, level),
        sentMessageIds: this.sentMessageIds,
        processedMessageIds: this.processedMessageIds,
        recentCommandFingerprints: this.recentCommandFingerprints,
        getPolicy: this.getPolicy,
        onCommandExecuted: this.onCommandExecuted,
        aiMemory: this.aiMemory,
        groupContacts: this.groupContacts,
        activeAiSessions: this.activeAiSessions,
        aiReplyMessageIds: this.aiReplyMessageIds
      });

      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('connection.update', async (update) => {
        if (this.sock !== sock) return;

        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            const qrDataUrl = await QRCode.toDataURL(qr, { width: 320, margin: 2 });
            this.setState({
              status: 'qr',
              qrDataUrl
            });
            this.log('QR Code siap dipindai di Web Dashboard.', 'info');
          } catch (err) {
            this.log(`Gagal membuat gambar QR: ${err.message}`, 'error');
          }
        }

        if (connection === 'open') {
          this.setState({
            status: 'connected',
            qrDataUrl: null,
            pairingCode: null,
            user: sock.user || null
          });
          this.log(`WhatsApp terhubung sebagai ${sock.user?.name || sock.user?.id || 'User'}`, 'success');
        }

        if (connection === 'close') {
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const loggedOut = statusCode === DisconnectReason.loggedOut;

          this.setState({
            status: 'disconnected',
            qrDataUrl: null,
            user: null
          });

          if (loggedOut) {
            this.log('WhatsApp logout terdeteksi. Membersihkan sesi dan menyiapkan pairing baru...', 'warn');
            try {
              await this.clearAuthDir();
            } catch (err) {
              this.log(`Gagal membersihkan direktori sesi WhatsApp: ${err.message}`, 'error');
              return;
            }
            this.scheduleReconnect(1500);
          } else {
            this.log(`Koneksi terputus (code: ${statusCode ?? 'unknown'}). Mencoba reconnect...`, 'warn');
            this.scheduleReconnect(3000);
          }
        }
      });

      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (this.sock !== sock) return;
        if (type !== 'notify' || !Array.isArray(messages)) return;
        for (const msg of messages) {
          // Process sequentially per batch to avoid overloading FFmpeg on free-tier containers.
          await handleMessage(msg);
        }
      });
    } catch (err) {
      this.log(`Gagal memulai Baileys socket: ${err.message}`, 'error');
      this.scheduleReconnect(5000);
    } finally {
      this.isStarting = false;
    }
  }

  scheduleReconnect(delayMs) {
    if (this.isStopped) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      if (!this.isStopped) this.start();
    }, delayMs);
  }

  async stop({ destroyAuth = false } = {}) {
    this.isStopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      const currentSock = this.sock;
      this.sock = null;
      currentSock.ev.removeAllListeners('creds.update');
      currentSock.ev.removeAllListeners('connection.update');
      currentSock.ev.removeAllListeners('messages.upsert');
      try {
        if (destroyAuth && this.state.status === 'connected') {
          await currentSock.logout();
        }
      } catch {
        // ignore socket logout error on revoke
      }
      try {
        currentSock.end(undefined);
      } catch {
        // ignore socket close error
      }
    }
    if (destroyAuth) {
      await fs.rm(this.config.authDir, { recursive: true, force: true }).catch(() => { });
      await fs.rm(this.config.tmpDir, { recursive: true, force: true }).catch(() => { });
    }
  }

  async requestPairingCode(rawPhoneNumber) {
    const cleanPhone = String(rawPhoneNumber || '').replace(/\D/g, '');
    if (!cleanPhone || cleanPhone.length < 8) {
      throw new Error('Nomor HP tidak valid. Gunakan format kode negara, contoh: 6281234567890');
    }

    if (!this.sock) {
      throw new Error('Socket WhatsApp belum siap. Tunggu sebentar lalu coba lagi.');
    }

    if (this.state.status === 'connected') {
      throw new Error('WhatsApp sudah terhubung.');
    }

    const code = await this.sock.requestPairingCode(cleanPhone);
    const formatted = code?.match(/.{1,4}/g)?.join('-') || code;

    this.setState({
      status: 'pairing',
      pairingCode: formatted
    });
    this.log(`Pairing code dibuat untuk +${cleanPhone}: ${formatted}`, 'info');
    return formatted;
  }

  async reconnect() {
    this.isStopped = false;
    this.log('Memulai ulang koneksi WhatsApp secara manual...', 'info');
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      const currentSock = this.sock;
      this.sock = null;
      try {
        currentSock.ev.removeAllListeners('creds.update');
        currentSock.ev.removeAllListeners('connection.update');
        currentSock.ev.removeAllListeners('messages.upsert');
        currentSock.end(undefined);
      } catch {
        // ignore socket close errors
      }
    }
    await this.start();
  }

  async logout() {
    this.log('Memutuskan tautan WhatsApp dan menghapus sesi...', 'warn');
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      const currentSock = this.sock;
      this.sock = null;
      currentSock.ev.removeAllListeners('creds.update');
      currentSock.ev.removeAllListeners('connection.update');
      currentSock.ev.removeAllListeners('messages.upsert');
      try {
        await currentSock.logout();
      } catch (err) {
        this.log(`Logout WhatsApp melalui socket gagal: ${err.message}`, 'warn');
      }
      try {
        currentSock.end(undefined);
      } catch (err) {
        this.log(`Gagal menutup socket WhatsApp: ${err.message}`, 'warn');
      }
    }
    await this.clearAuthDir();
    this.setState({
      status: 'disconnected',
      qrDataUrl: null,
      pairingCode: null,
      user: null
    });
    await this.start();
  }
}
