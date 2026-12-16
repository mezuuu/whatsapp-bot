import { existsSync } from 'fs';
import path from 'path';
import { WhatsAppBotManager } from './bot.js';

export class SessionManager {
  constructor({
    baseAuthDir,
    baseTmpDir,
    defaultPackName,
    io,
    getPolicyForSession,
    onCommandExecuted,
    aiMemory,
    groupContacts
  }) {
    this.baseAuthDir = baseAuthDir;
    this.baseTmpDir = baseTmpDir;
    this.defaultPackName = defaultPackName;
    this.io = io;
    this.getPolicyForSession = getPolicyForSession;
    this.onCommandExecuted = onCommandExecuted;
    this.aiMemory = aiMemory;
    this.groupContacts = groupContacts;
    this.bots = new Map();
  }

  getAuthDirFor(sessionId) {
    // Keep 'admin' directly on baseAuthDir so existing Ratel Cell session stays linked seamlessly.
    if (sessionId === 'admin') return this.baseAuthDir;
    return path.join(this.baseAuthDir, 'sessions', sessionId);
  }

  getTmpDirFor(sessionId) {
    if (sessionId === 'admin') return this.baseTmpDir;
    return path.join(this.baseTmpDir, sessionId);
  }

  getOrCreate(sessionId) {
    if (this.bots.has(sessionId)) {
      return this.bots.get(sessionId);
    }
    const bot = new WhatsAppBotManager({
      sessionId,
      io: this.io,
      config: {
        authDir: this.getAuthDirFor(sessionId),
        tmpDir: this.getTmpDirFor(sessionId),
        defaultPackName: this.defaultPackName
      },
      getPolicy: this.getPolicyForSession ? () => this.getPolicyForSession(sessionId) : undefined,
      onCommandExecuted: this.onCommandExecuted
        ? () => this.onCommandExecuted(sessionId)
        : undefined,
      aiMemory: this.aiMemory
        ? {
            getContext: (jid) => this.aiMemory.getContext(sessionId, jid),
            recordExchange: (jid, userText, assistantText, meta) =>
              this.aiMemory.recordExchange(sessionId, jid, userText, assistantText, meta),
            clearChat: (jid) => this.aiMemory.clearChat(sessionId, jid)
          }
        : undefined,
      groupContacts: this.groupContacts
        ? {
            listContacts: (groupJid) => this.groupContacts.listContacts(sessionId, groupJid),
            upsertContact: (groupJid, contact) =>
              this.groupContacts.upsertContact(sessionId, groupJid, contact)
          }
        : undefined
    });
    this.bots.set(sessionId, bot);
    return bot;
  }

  ensureStarted(sessionId) {
    const bot = this.getOrCreate(sessionId);
    bot.isStopped = false;
    if (!bot.sock && !bot.isStarting) {
      bot.start();
    }
    return bot;
  }

  getState(sessionId) {
    return this.getOrCreate(sessionId).getState();
  }

  hasSavedCreds(sessionId) {
    return existsSync(path.join(this.getAuthDirFor(sessionId), 'creds.json'));
  }

  startSavedSessions(tokenRecords = []) {
    // Always start the Admin session on boot.
    this.ensureStarted('admin');
    // Auto-resume only active, non-expired user sessions with saved credentials.
    for (const rec of tokenRecords) {
      const isExpired =
        rec?.expiryMode === 'expires_at' &&
        rec?.expiresAt &&
        Date.now() > Date.parse(rec.expiresAt);
      if (rec && !rec.suspended && !isExpired && rec.sessionId && this.hasSavedCreds(rec.sessionId)) {
        this.ensureStarted(rec.sessionId);
      }
    }
  }

  async suspendSession(sessionId) {
    if (sessionId === 'admin') return;
    const bot = this.bots.get(sessionId);
    if (bot) {
      await bot.stop({ destroyAuth: false });
      bot.setState({ status: 'disconnected', qrDataUrl: null, pairingCode: null, user: null });
    }
  }

  async destroySession(sessionId) {
    if (sessionId === 'admin') return;
    const bot = this.bots.get(sessionId);
    if (bot) {
      this.bots.delete(sessionId);
      await bot.stop({ destroyAuth: true });
    } else {
      const { promises: fs } = await import('fs');
      await fs.rm(this.getAuthDirFor(sessionId), { recursive: true, force: true }).catch(() => {});
      await fs.rm(this.getTmpDirFor(sessionId), { recursive: true, force: true }).catch(() => {});
    }
    await this.aiMemory?.clearSession(sessionId);
    await this.groupContacts?.clearSession(sessionId);
  }

  getSummary() {
    let connectedCount = 0;
    const activeSessions = [];
    for (const [sessionId, bot] of this.bots.entries()) {
      const st = bot.getState();
      if (st.status === 'connected') connectedCount += 1;
      activeSessions.push({
        sessionId,
        status: st.status,
        user: st.user ? { id: st.user.id, name: st.user.name || null } : null
      });
    }
    return {
      adminStatus: this.getState('admin').status,
      connectedCount,
      activeSessions
    };
  }
}
