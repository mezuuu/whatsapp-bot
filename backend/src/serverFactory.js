import http from 'http';
import path from 'path';
import cors from 'cors';
import express from 'express';
import { Server } from 'socket.io';
import { getConfiguredAiProviders } from './aiService.js';
import { AiConversationMemory } from './aiMemory.js';
import { GroupContactStore } from './groupContacts.js';
import { SessionManager } from './sessionManager.js';
import { LoginRateLimiter, TokenStore, extractRequestToken } from './tokenAuth.js';

function getClientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket?.remoteAddress || 'unknown';
}

export function createBackendServer({
  corsOrigin = process.env.CORS_ORIGIN,
  envAdminTokenId = process.env.ADMIN_TOKEN_ID || 'admin',
  envAdminPasswordHash = process.env.ADMIN_TOKEN_HASH || process.env.ADMIN_PASSWORD_HASH || '',
  envAdminPasswordPlain = process.env.ADMIN_TOKEN_PASSWORD || '',
  defaultPackName = process.env.DEFAULT_PACK_NAME || 'Mezuu Sticker',
  authDir = path.resolve(process.cwd(), process.env.AUTH_DIR || './auth_info'),
  tmpDir = path.resolve(process.cwd(), process.env.TMP_DIR || './tmp'),
  tokensFile = path.resolve(process.cwd(), process.env.TOKENS_FILE || './data/panel-tokens.json'),
  enableAutoBoot = true
} = {}) {
  if (!corsOrigin?.trim()) {
    throw new Error('CORS_ORIGIN environment variable is required.');
  }

  const allowedOrigins =
    corsOrigin === '*'
      ? '*'
      : corsOrigin.split(',').map((item) => item.trim()).filter(Boolean);

  const tokenStore = new TokenStore({
    tokensFile,
    envAdminTokenId,
    envAdminPasswordHash,
    envAdminPasswordPlain
  });
  const loginLimiter = new LoginRateLimiter({ maxAttempts: 15, windowMs: 15 * 60 * 1000 });

  const app = express();
  app.use(
    cors({
      origin: allowedOrigins,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
    })
  );
  app.use(express.json());

  const server = http.createServer(app);
  const io = new Server(server, {
    cors: {
      origin: allowedOrigins,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
    }
  });

  const aiMemory = new AiConversationMemory({
    memoryFile: path.join(path.dirname(tokensFile), 'ai-memory.json')
  });
  const groupContacts = new GroupContactStore({
    contactsFile: path.join(path.dirname(tokensFile), 'group-contacts.json')
  });

  const sessionManager = new SessionManager({
    baseAuthDir: authDir,
    baseTmpDir: tmpDir,
    defaultPackName,
    io,
    getPolicyForSession: (sessionId) => tokenStore.getSessionPolicy(sessionId),
    onCommandExecuted: (sessionId) => tokenStore.recordCommandUsage(sessionId),
    aiMemory,
    groupContacts
  });

  function disconnectSocketsForSession(sessionId) {
    for (const sock of io.sockets.sockets.values()) {
      if (sock.data?.auth?.sessionId === sessionId) {
        sock.disconnect(true);
      }
    }
  }

  io.use(async (socket, next) => {
    try {
      const rawToken = socket.handshake.auth?.token;
      const auth = await tokenStore.authenticateSession(rawToken);
      if (!auth) {
        return next(new Error('Sesi panel tidak valid, kedaluwarsa, atau sudah dicabut.'));
      }
      socket.data.auth = auth;
      return next();
    } catch (err) {
      return next(err);
    }
  });

  io.on('connection', (socket) => {
    const { sessionId, role, label, tokenId } = socket.data.auth;
    socket.join(`session:${sessionId}`);
    const bot = enableAutoBoot
      ? sessionManager.ensureStarted(sessionId)
      : sessionManager.getOrCreate(sessionId);
    socket.emit('wa:state', bot.getState());
    socket.emit('bot:log', {
      message: `Terhubung sebagai ${role === 'admin' ? `Admin (${tokenId})` : `${label} (${tokenId})`}`,
      level: 'info',
      timestamp: new Date().toISOString()
    });
  });

  // Periodically kick expired Socket.IO sessions & stop expired WA runtimes.
  const expiryTimer = setInterval(async () => {
    try {
      for (const sock of io.sockets.sockets.values()) {
        const auth = sock.data?.auth;
        if (!auth || auth.role === 'admin') continue;
        const policy = await tokenStore.getSessionPolicy(auth.sessionId);
        if (!policy.allowed) {
          sock.emit('bot:log', {
            message: `Sesi diputus: ${policy.reason}`,
            level: 'warn',
            timestamp: new Date().toISOString()
          });
          sock.disconnect(true);
          await sessionManager.suspendSession(auth.sessionId);
        }
      }
    } catch {
      // ignore background sweep errors
    }
  }, 60_000);
  expiryTimer.unref();

  async function requirePanelAuth(req, res, next) {
    try {
      const auth = await tokenStore.authenticateSession(extractRequestToken(req));
      if (!auth) {
        return res.status(401).json({ error: 'Sesi panel tidak valid, silakan login ulang.' });
      }
      req.auth = auth;
      return next();
    } catch (err) {
      return next(err);
    }
  }

  function requireAdminRole(req, res, next) {
    if (req.auth?.role !== 'admin') {
      return res.status(403).json({ error: 'Akses ditolak: hanya Admin yang diizinkan.' });
    }
    return next();
  }

  // Public health check (no sensitive token/URL info exposed)
  app.get('/', (_req, res) => {
    const summary = sessionManager.getSummary();
    res.json({
      service: 'whatsapp-sticker-bot-backend',
      status: 'ok',
      whatsapp: summary.adminStatus,
      connected_sessions: summary.connectedCount
    });
  });

  app.get('/health', (_req, res) => {
    res.status(200).send('ok');
  });

  // Token + Password Login
  app.post('/api/auth/login', async (req, res) => {
    const ip = getClientIp(req);
    const rate = loginLimiter.check(ip);
    if (!rate.allowed) {
      return res.status(429).json({
        error: `Terlalu banyak percobaan login. Coba lagi dalam ${rate.retryAfterSec} detik.`
      });
    }

    try {
      const tokenId = req.body?.tokenId ?? req.body?.token;
      const password = req.body?.password;
      const result = await tokenStore.loginWithCredentials(tokenId, password, { ip });
      if (!result.ok) {
        loginLimiter.recordFailure(ip);
        return res.status(result.status).json({ error: result.error });
      }
      loginLimiter.reset(ip);
      return res.json({
        ok: true,
        sessionToken: result.sessionToken,
        auth: result.auth
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/auth/me', requirePanelAuth, (req, res) => {
    res.json({
      ok: true,
      ...req.auth
    });
  });

  app.get('/api/whatsapp/status', requirePanelAuth, (req, res) => {
    res.json(sessionManager.getState(req.auth.sessionId));
  });

  app.get('/api/ai/providers', requirePanelAuth, (_req, res) => {
    res.json({ providers: getConfiguredAiProviders() });
  });

  app.post('/api/whatsapp/pairing-code', requirePanelAuth, async (req, res) => {
    try {
      const bot = sessionManager.ensureStarted(req.auth.sessionId);
      const pairingCode = await bot.requestPairingCode(req.body?.phoneNumber);
      res.json({ pairingCode });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/whatsapp/reconnect', requirePanelAuth, async (req, res) => {
    try {
      const bot = sessionManager.ensureStarted(req.auth.sessionId);
      await bot.reconnect();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/whatsapp/logout', requirePanelAuth, async (req, res) => {
    try {
      const bot = sessionManager.getOrCreate(req.auth.sessionId);
      await bot.logout();
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Admin Full Control Endpoints
  app.get('/api/admin/overview', requirePanelAuth, requireAdminRole, async (_req, res) => {
    try {
      const { adminConfig, tokens, auditLogs } = await tokenStore.getAdminSnapshot();
      const enrichedTokens = tokens.map((t) => {
        const st = sessionManager.getState(t.sessionId);
        return {
          ...t,
          waStatus: st.status,
          waPhone: st.user?.id ? st.user.id.split(':')[0] : null,
          waName: st.user?.name || null
        };
      });

      const adminSt = sessionManager.getState('admin');
      const connectedWaCount =
        (adminSt.status === 'connected' ? 1 : 0) +
        enrichedTokens.filter((t) => t.waStatus === 'connected').length;

      res.json({
        ok: true,
        adminConfig,
        adminSession: {
          sessionId: 'admin',
          waStatus: adminSt.status,
          waPhone: adminSt.user?.id ? adminSt.user.id.split(':')[0] : null,
          waName: adminSt.user?.name || null
        },
        stats: {
          totalTokens: enrichedTokens.length,
          activeTokens: enrichedTokens.filter((t) => t.status === 'active').length,
          suspendedTokens: enrichedTokens.filter((t) => t.status === 'suspended').length,
          expiredTokens: enrichedTokens.filter((t) => t.status === 'expired').length,
          connectedWaCount,
          todayCommandsTotal: enrichedTokens.reduce(
            (sum, t) => sum + Number(t.usage?.todayCount || 0),
            0
          )
        },
        tokens: enrichedTokens,
        auditLogs
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/admin/tokens', requirePanelAuth, requireAdminRole, async (req, res) => {
    try {
      const record = await tokenStore.createUserToken({
        tokenId: req.body?.tokenId,
        password: req.body?.password,
        label: req.body?.label,
        expiryMode: req.body?.expiryMode,
        expiresAt: req.body?.expiresAt,
        aiEnabled: req.body?.aiEnabled,
        dailyQuota: req.body?.dailyQuota,
        actor: req.auth.tokenId,
        ip: getClientIp(req)
      });
      res.status(201).json({ ok: true, record });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message });
    }
  });

  app.patch('/api/admin/tokens/:id', requirePanelAuth, requireAdminRole, async (req, res) => {
    try {
      const updated = await tokenStore.updateUserToken(req.params.id, req.body || {}, {
        actor: req.auth.tokenId,
        ip: getClientIp(req)
      });
      if (!updated) {
        return res.status(404).json({ error: 'Token tidak ditemukan.' });
      }
      if (updated.shouldKickSockets) {
        disconnectSocketsForSession(updated.record.sessionId);
      }
      if (updated.suspendedNow || updated.record.expired) {
        await sessionManager.suspendSession(updated.record.sessionId);
      } else if (
        req.body?.suspended === false &&
        enableAutoBoot &&
        sessionManager.hasSavedCreds(updated.record.sessionId)
      ) {
        sessionManager.ensureStarted(updated.record.sessionId);
      }
      return res.json({ ok: true, record: updated.record });
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.message });
    }
  });

  app.post(
    '/api/admin/tokens/:id/wa/:action',
    requirePanelAuth,
    requireAdminRole,
    async (req, res) => {
      try {
        const action = String(req.params.action || '');
        if (action !== 'reconnect' && action !== 'logout') {
          return res.status(400).json({ error: 'Aksi WA tidak dikenal.' });
        }
        const tokens = await tokenStore.listTokens();
        const target = tokens.find((t) => t.id === req.params.id);
        if (!target) {
          return res.status(404).json({ error: 'Token tidak ditemukan.' });
        }
        const bot = sessionManager.getOrCreate(target.sessionId);
        if (action === 'reconnect') {
          bot.isStopped = false;
          await bot.reconnect();
        } else {
          await bot.logout();
        }
        await tokenStore.recordAdminAudit({
          action: action === 'reconnect' ? 'wa_reconnect' : 'wa_force_logout',
          actor: req.auth.tokenId,
          target: target.tokenId,
          detail: `Admin menjalankan ${action} pada WA user`,
          ip: getClientIp(req)
        });
        return res.json({ ok: true });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    }
  );

  app.delete('/api/admin/tokens/:id', requirePanelAuth, requireAdminRole, async (req, res) => {
    try {
      const removed = await tokenStore.deleteUserToken(req.params.id, {
        actor: req.auth.tokenId,
        ip: getClientIp(req)
      });
      if (!removed) {
        return res.status(404).json({ error: 'Token tidak ditemukan.' });
      }
      disconnectSocketsForSession(removed.sessionId);
      await sessionManager.destroySession(removed.sessionId);
      return res.json({ ok: true, deleted: removed.id });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  app.put('/api/admin/credentials', requirePanelAuth, requireAdminRole, async (req, res) => {
    try {
      const result = await tokenStore.updateAdminCredentials(
        {
          currentPassword: req.body?.currentPassword,
          newTokenId: req.body?.newTokenId,
          newPassword: req.body?.newPassword
        },
        { ip: getClientIp(req) }
      );
      return res.json({ ok: true, ...result });
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.message });
    }
  });

  return { app, server, io, tokenStore, sessionManager };
}
