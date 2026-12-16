import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import { createAdminPasswordHash, parseAdminPasswordHash, verifyAdminPassword } from './passwordHash.js';

const TOKEN_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const USER_TOKEN_PREFIX = 'user_';
const USER_SECRET_LEN = 16;
const TOKEN_ID_REGEX = /^[A-Za-z0-9_.-]{3,64}$/;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_AUDIT_LOGS = 250;

// Dummy scrypt hash used to equalize timing when a submitted tokenId does not exist.
let dummyParsedHashPromise = null;
function getDummyParsedHash() {
  if (!dummyParsedHashPromise) {
    dummyParsedHashPromise = createAdminPasswordHash('dummy-constant-time-secret').then(
      parseAdminPasswordHash
    );
  }
  return dummyParsedHashPromise;
}

function safeDigestEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const da = createHash('sha256').update(a, 'utf8').digest();
  const db = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(da, db);
}

function todayDateKey() {
  // Use Asia/Jakarta (WIB, UTC+7) date key for consistent daily quota resets.
  return new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function generateUserTokenString() {
  let suffix = '';
  for (let i = 0; i < USER_SECRET_LEN; i += 1) {
    suffix += TOKEN_ALPHABET[randomInt(0, TOKEN_ALPHABET.length)];
  }
  return `${USER_TOKEN_PREFIX}${suffix}`;
}

export function extractRequestToken(req) {
  const authHeader = String(req?.headers?.authorization || '');
  if (authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  return String(
    req?.headers?.['x-session-token'] ||
      req?.headers?.['x-panel-token'] ||
      ''
  ).trim();
}

export class LoginRateLimiter {
  constructor({ maxAttempts = 15, windowMs = 15 * 60 * 1000 } = {}) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
    this.entries = new Map();
  }

  check(ip = 'unknown') {
    const now = Date.now();
    const rec = this.entries.get(ip);
    if (!rec) return { allowed: true };
    if (now > rec.resetAt) {
      this.entries.delete(ip);
      return { allowed: true };
    }
    if (rec.count >= this.maxAttempts) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((rec.resetAt - now) / 1000))
      };
    }
    return { allowed: true };
  }

  recordFailure(ip = 'unknown') {
    const now = Date.now();
    if (this.entries.size >= 2000) {
      for (const [key, val] of this.entries) {
        if (now > val.resetAt) this.entries.delete(key);
      }
      if (this.entries.size >= 2000) {
        this.entries.delete(this.entries.keys().next().value);
      }
    }
    const existing = this.entries.get(ip);
    if (!existing || now > existing.resetAt) {
      this.entries.set(ip, { count: 1, resetAt: now + this.windowMs });
    } else {
      existing.count += 1;
    }
  }

  reset(ip = 'unknown') {
    this.entries.delete(ip);
  }
}

export class TokenStore {
  /**
   * @param {{
   *   tokensFile: string,
   *   envAdminTokenId?: string,
   *   envAdminPasswordHash?: string,
   *   envAdminPasswordPlain?: string
   * }} opts
   */
  constructor({
    tokensFile,
    envAdminTokenId = 'admin',
    envAdminPasswordHash = '',
    envAdminPasswordPlain = ''
  }) {
    this.tokensFile = tokensFile;
    this.envAdminTokenId = String(envAdminTokenId || 'admin').trim() || 'admin';
    this.envAdminPasswordHash = envAdminPasswordHash
      ? parseAdminPasswordHash(envAdminPasswordHash)
      : null;
    this.envAdminPasswordPlain = String(envAdminPasswordPlain || '').trim();
    this.writeQueue = Promise.resolve();

    if (!this.envAdminPasswordHash && !this.envAdminPasswordPlain) {
      throw new Error('ADMIN_TOKEN_HASH or ADMIN_PASSWORD_HASH must be configured.');
    }
  }

  runSerialized(fn) {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.catch(() => {});
    return run;
  }

  async readStore() {
    let raw = '';
    try {
      raw = await fs.readFile(this.tokensFile, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        const fresh = {
          sessionSecret: randomBytes(32).toString('hex'),
          admin: null,
          tokens: [],
          auditLogs: []
        };
        await this.writeStore(fresh);
        return fresh;
      }
      throw err;
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }

    if (Array.isArray(parsed)) {
      const migrated = {
        sessionSecret: randomBytes(32).toString('hex'),
        admin: null,
        tokens: parsed.filter((item) => item && typeof item === 'object' && item.tokenId),
        auditLogs: []
      };
      await this.writeStore(migrated);
      return migrated;
    }

    const store = {
      sessionSecret:
        typeof parsed?.sessionSecret === 'string' && parsed.sessionSecret.length >= 32
          ? parsed.sessionSecret
          : randomBytes(32).toString('hex'),
      admin: parsed?.admin && typeof parsed.admin === 'object' ? parsed.admin : null,
      tokens: Array.isArray(parsed?.tokens) ? parsed.tokens : [],
      auditLogs: Array.isArray(parsed?.auditLogs) ? parsed.auditLogs : []
    };

    if (!parsed?.sessionSecret) {
      await this.writeStore(store);
    }
    return store;
  }

  async writeStore(store) {
    await fs.mkdir(path.dirname(this.tokensFile), { recursive: true });
    const tmpPath = `${this.tokensFile}.${process.pid}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(store, null, 2) + '\n', {
      encoding: 'utf8',
      mode: 0o600
    });
    await fs.rename(tmpPath, this.tokensFile);
    try {
      await fs.chmod(this.tokensFile, 0o600);
    } catch {
      // Ignore on platforms without POSIX chmod.
    }
  }

  appendAudit(store, { action, actor, target = '', detail = '', ip = '' }) {
    store.auditLogs.unshift({
      id: randomBytes(6).toString('hex'),
      timestamp: new Date().toISOString(),
      action,
      actor,
      target,
      detail,
      ip: ip || undefined
    });
    if (store.auditLogs.length > MAX_AUDIT_LOGS) {
      store.auditLogs.length = MAX_AUDIT_LOGS;
    }
  }

  getActiveAdminConfig(store) {
    if (store.admin?.tokenId && store.admin?.passwordHash) {
      return {
        source: 'custom',
        tokenId: store.admin.tokenId,
        parsedHash: parseAdminPasswordHash(store.admin.passwordHash),
        plainPassword: null,
        tokenVersion: Number(store.admin.tokenVersion || 1),
        updatedAt: store.admin.updatedAt || null
      };
    }
    return {
      source: 'env',
      tokenId: this.envAdminTokenId,
      parsedHash: this.envAdminPasswordHash,
      plainPassword: this.envAdminPasswordPlain || null,
      tokenVersion: 1,
      updatedAt: null
    };
  }

  normalizeUsage(usage) {
    const today = todayDateKey();
    const prev = usage && typeof usage === 'object' ? usage : {};
    return {
      date: today,
      todayCount: prev.date === today ? Number(prev.todayCount || 0) : 0,
      totalCount: Number(prev.totalCount || 0)
    };
  }

  isExpiredRecord(rec) {
    if (rec.expiryMode !== 'expires_at' || !rec.expiresAt) return false;
    const expMs = Date.parse(rec.expiresAt);
    return Number.isFinite(expMs) && Date.now() > expMs;
  }

  sanitizeUserRecord(rec) {
    const expired = this.isExpiredRecord(rec);
    const status = rec.suspended ? 'suspended' : expired ? 'expired' : 'active';
    return {
      id: rec.id,
      tokenId: rec.tokenId,
      sessionId: rec.sessionId,
      label: rec.label || rec.tokenId,
      expiryMode: rec.expiryMode === 'expires_at' ? 'expires_at' : 'permanent',
      expiresAt: rec.expiryMode === 'expires_at' ? rec.expiresAt : null,
      suspended: Boolean(rec.suspended),
      expired,
      status,
      permissions: {
        aiEnabled: rec.permissions?.aiEnabled !== false,
        dailyQuota:
          Number.isFinite(rec.permissions?.dailyQuota) && rec.permissions.dailyQuota > 0
            ? Number(rec.permissions.dailyQuota)
            : null
      },
      usage: this.normalizeUsage(rec.usage),
      lastLoginAt: rec.lastLoginAt || null,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt || rec.createdAt
    };
  }

  signSessionToken(store, payload) {
    const headerOrBody = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = createHmac('sha256', store.sessionSecret)
      .update(`v1.${headerOrBody}`)
      .digest('base64url');
    return `v1.${headerOrBody}.${sig}`;
  }

  verifySignedPayload(store, rawToken) {
    if (typeof rawToken !== 'string' || !rawToken.startsWith('v1.')) return null;
    const parts = rawToken.split('.');
    if (parts.length !== 3) return null;
    const [, bodyB64, sigB64] = parts;
    const expectedSig = createHmac('sha256', store.sessionSecret)
      .update(`v1.${bodyB64}`)
      .digest();
    let providedSig;
    try {
      providedSig = Buffer.from(sigB64, 'base64url');
    } catch {
      return null;
    }
    if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
      return null;
    }
    try {
      const payload = JSON.parse(Buffer.from(bodyB64, 'base64url').toString('utf8'));
      if (!payload || typeof payload !== 'object' || Date.now() > Number(payload.exp || 0)) {
        return null;
      }
      return payload;
    } catch {
      return null;
    }
  }

  /**
   * Authenticates a `(tokenId, password)` login attempt for either Admin or User,
   * checks expiry & suspension, records audit log, and issues a signed session token.
   */
  async loginWithCredentials(rawTokenId, rawPassword, { ip = '' } = {}) {
    const tokenId = String(rawTokenId || '').trim();
    const password = String(rawPassword || '');
    if (!tokenId || !password) {
      return { ok: false, status: 400, error: 'Token dan password wajib diisi.' };
    }

    return this.runSerialized(async () => {
      const store = await this.readStore();
      const adminCfg = this.getActiveAdminConfig(store);

      // Check Admin credentials first
      if (safeDigestEqual(tokenId, adminCfg.tokenId)) {
        let validAdminPass = false;
        if (adminCfg.parsedHash) {
          validAdminPass = await verifyAdminPassword(password, adminCfg.parsedHash);
        }
        if (!validAdminPass && adminCfg.plainPassword) {
          validAdminPass = safeDigestEqual(password, adminCfg.plainPassword);
        }
        if (!validAdminPass) {
          this.appendAudit(store, {
            action: 'login_failed',
            actor: tokenId,
            detail: 'Password admin salah',
            ip
          });
          await this.writeStore(store);
          return { ok: false, status: 401, error: 'Token atau password tidak valid.' };
        }

        const now = Date.now();
        const sessionPayload = {
          role: 'admin',
          sub: adminCfg.tokenId,
          sid: 'admin',
          ver: adminCfg.tokenVersion,
          iat: now,
          exp: now + SESSION_TTL_MS
        };
        const sessionToken = this.signSessionToken(store, sessionPayload);
        this.appendAudit(store, {
          action: 'login_success',
          actor: adminCfg.tokenId,
          detail: 'Admin masuk ke panel',
          ip
        });
        await this.writeStore(store);
        return {
          ok: true,
          sessionToken,
          auth: {
            role: 'admin',
            tokenId: adminCfg.tokenId,
            sessionId: 'admin',
            label: 'Admin',
            expiryMode: 'permanent',
            expiresAt: null,
            permissions: { aiEnabled: true, dailyQuota: null },
            usage: this.normalizeUsage(null)
          }
        };
      }

      // Check User tokens
      const matched = store.tokens.find((entry) => safeDigestEqual(tokenId, entry.tokenId));
      if (!matched) {
        await verifyAdminPassword(password, await getDummyParsedHash());
        this.appendAudit(store, {
          action: 'login_failed',
          actor: tokenId,
          detail: 'Token tidak ditemukan',
          ip
        });
        await this.writeStore(store);
        return { ok: false, status: 401, error: 'Token atau password tidak valid.' };
      }

      const validUserPass = await verifyAdminPassword(
        password,
        parseAdminPasswordHash(matched.passwordHash)
      );
      if (!validUserPass) {
        this.appendAudit(store, {
          action: 'login_failed',
          actor: matched.tokenId,
          detail: 'Password user salah',
          ip
        });
        await this.writeStore(store);
        return { ok: false, status: 401, error: 'Token atau password tidak valid.' };
      }

      if (matched.suspended) {
        this.appendAudit(store, {
          action: 'login_blocked',
          actor: matched.tokenId,
          detail: 'Token sedang disuspend admin',
          ip
        });
        await this.writeStore(store);
        return { ok: false, status: 403, error: 'Token ini sedang dinonaktifkan oleh Admin.' };
      }

      if (this.isExpiredRecord(matched)) {
        this.appendAudit(store, {
          action: 'login_blocked',
          actor: matched.tokenId,
          detail: 'Token sudah melewati tanggal kedaluwarsa',
          ip
        });
        await this.writeStore(store);
        return { ok: false, status: 403, error: 'Masa aktif token ini sudah habis (Expired).' };
      }

      matched.lastLoginAt = new Date().toISOString();
      const now = Date.now();
      let exp = now + SESSION_TTL_MS;
      if (matched.expiryMode === 'expires_at' && matched.expiresAt) {
        const tokenExpMs = Date.parse(matched.expiresAt);
        if (Number.isFinite(tokenExpMs)) {
          exp = Math.min(exp, tokenExpMs);
        }
      }

      const sessionPayload = {
        role: 'user',
        sub: matched.tokenId,
        sid: matched.sessionId,
        ver: Number(matched.tokenVersion || 1),
        iat: now,
        exp
      };
      const sessionToken = this.signSessionToken(store, sessionPayload);
      this.appendAudit(store, {
        action: 'login_success',
        actor: matched.tokenId,
        detail: `User masuk (${matched.label || matched.tokenId})`,
        ip
      });
      await this.writeStore(store);

      const sanitized = this.sanitizeUserRecord(matched);
      return {
        ok: true,
        sessionToken,
        auth: {
          role: 'user',
          tokenId: sanitized.tokenId,
          sessionId: sanitized.sessionId,
          label: sanitized.label,
          expiryMode: sanitized.expiryMode,
          expiresAt: sanitized.expiresAt,
          permissions: sanitized.permissions,
          usage: sanitized.usage
        }
      };
    });
  }

  /**
   * Resolves and verifies a signed session token against live TokenStore state
   * so suspensions, deletions, password changes, and expirations take effect immediately.
   */
  async authenticateSession(rawToken) {
    const store = await this.readStore();
    const payload = this.verifySignedPayload(store, rawToken);
    if (!payload) return null;

    if (payload.role === 'admin') {
      const adminCfg = this.getActiveAdminConfig(store);
      if (
        !safeDigestEqual(payload.sub, adminCfg.tokenId) ||
        Number(payload.ver) !== adminCfg.tokenVersion
      ) {
        return null;
      }
      return {
        role: 'admin',
        tokenId: adminCfg.tokenId,
        sessionId: 'admin',
        label: 'Admin',
        expiryMode: 'permanent',
        expiresAt: null,
        permissions: { aiEnabled: true, dailyQuota: null },
        usage: this.normalizeUsage(null)
      };
    }

    if (payload.role === 'user') {
      const rec = store.tokens.find((entry) => entry.sessionId === payload.sid);
      if (!rec) return null;
      if (
        !safeDigestEqual(payload.sub, rec.tokenId) ||
        Number(payload.ver) !== Number(rec.tokenVersion || 1)
      ) {
        return null;
      }
      if (rec.suspended || this.isExpiredRecord(rec)) {
        return null;
      }
      const sanitized = this.sanitizeUserRecord(rec);
      return {
        role: 'user',
        id: sanitized.id,
        tokenId: sanitized.tokenId,
        sessionId: sanitized.sessionId,
        label: sanitized.label,
        expiryMode: sanitized.expiryMode,
        expiresAt: sanitized.expiresAt,
        permissions: sanitized.permissions,
        usage: sanitized.usage
      };
    }

    return null;
  }

  async getSessionPolicy(sessionId) {
    if (sessionId === 'admin') {
      return {
        allowed: true,
        reason: null,
        permissions: { aiEnabled: true, dailyQuota: null },
        usage: this.normalizeUsage(null)
      };
    }
    const store = await this.readStore();
    const rec = store.tokens.find((entry) => entry.sessionId === sessionId);
    if (!rec) {
      return { allowed: false, reason: 'Token telah dihapus Admin.', permissions: { aiEnabled: false, dailyQuota: 0 } };
    }
    if (rec.suspended) {
      return { allowed: false, reason: 'Token sedang dinonaktifkan oleh Admin.', permissions: { aiEnabled: false, dailyQuota: 0 } };
    }
    if (this.isExpiredRecord(rec)) {
      return { allowed: false, reason: 'Masa aktif token telah habis (Expired).', permissions: { aiEnabled: false, dailyQuota: 0 } };
    }
    const sanitized = this.sanitizeUserRecord(rec);
    return {
      allowed: true,
      reason: null,
      permissions: sanitized.permissions,
      usage: sanitized.usage
    };
  }

  async recordCommandUsage(sessionId) {
    if (sessionId === 'admin') return;
    await this.runSerialized(async () => {
      const store = await this.readStore();
      const rec = store.tokens.find((entry) => entry.sessionId === sessionId);
      if (!rec) return;
      const usage = this.normalizeUsage(rec.usage);
      usage.todayCount += 1;
      usage.totalCount += 1;
      rec.usage = usage;
      await this.writeStore(store);
    });
  }

  async createUserToken({
    tokenId = '',
    password = '',
    label = '',
    expiryMode = 'permanent',
    expiresAt = null,
    aiEnabled = true,
    dailyQuota = null,
    actor = 'admin',
    ip = ''
  }) {
    const cleanPassword = String(password || '');
    if (cleanPassword.length < 6 || cleanPassword.length > 128) {
      const err = new Error('Password user harus antara 6 sampai 128 karakter.');
      err.status = 400;
      throw err;
    }

    return this.runSerialized(async () => {
      const store = await this.readStore();
      const adminCfg = this.getActiveAdminConfig(store);

      let finalTokenId = String(tokenId || '').trim();
      if (!finalTokenId) {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const candidate = generateUserTokenString();
          const exists =
            safeDigestEqual(candidate, adminCfg.tokenId) ||
            store.tokens.some((t) => safeDigestEqual(t.tokenId, candidate));
          if (!exists) {
            finalTokenId = candidate;
            break;
          }
        }
      }

      if (!TOKEN_ID_REGEX.test(finalTokenId)) {
        const err = new Error(
          'Format Token harus 3-64 karakter (huruf, angka, _, ., atau - tanpa spasi).'
        );
        err.status = 400;
        throw err;
      }

      if (
        safeDigestEqual(finalTokenId, adminCfg.tokenId) ||
        store.tokens.some((t) => safeDigestEqual(t.tokenId, finalTokenId))
      ) {
        const err = new Error(`Token "${finalTokenId}" sudah digunakan. Pilih nama token lain.`);
        err.status = 409;
        throw err;
      }

      const mode = expiryMode === 'expires_at' ? 'expires_at' : 'permanent';
      let validExpiresAt = null;
      if (mode === 'expires_at') {
        const parsedMs = Date.parse(String(expiresAt || ''));
        if (!Number.isFinite(parsedMs) || parsedMs <= Date.now()) {
          const err = new Error('Tanggal kedaluwarsa harus valid dan berada di masa depan.');
          err.status = 400;
          throw err;
        }
        validExpiresAt = new Date(parsedMs).toISOString();
      }

      const parsedQuota =
        dailyQuota !== null && dailyQuota !== '' && Number(dailyQuota) > 0
          ? Math.floor(Number(dailyQuota))
          : null;

      const id = randomBytes(8).toString('hex');
      const nowIso = new Date().toISOString();
      const record = {
        id,
        tokenId: finalTokenId,
        passwordHash: await createAdminPasswordHash(cleanPassword),
        tokenVersion: 1,
        sessionId: `usr_${id}`,
        label: String(label || '').trim().slice(0, 64) || finalTokenId,
        expiryMode: mode,
        expiresAt: validExpiresAt,
        suspended: false,
        permissions: {
          aiEnabled: aiEnabled !== false,
          dailyQuota: parsedQuota
        },
        usage: { date: todayDateKey(), todayCount: 0, totalCount: 0 },
        lastLoginAt: null,
        createdAt: nowIso,
        updatedAt: nowIso
      };

      store.tokens.push(record);
      this.appendAudit(store, {
        action: 'token_created',
        actor,
        target: record.tokenId,
        detail: `${mode === 'permanent' ? 'Permanent' : `Exp ${record.expiresAt}`}, AI: ${record.permissions.aiEnabled ? 'On' : 'Off'}`,
        ip
      });
      await this.writeStore(store);

      return this.sanitizeUserRecord(record);
    });
  }

  async updateUserToken(id, patch = {}, { actor = 'admin', ip = '' } = {}) {
    return this.runSerialized(async () => {
      const store = await this.readStore();
      const rec = store.tokens.find((entry) => entry.id === id);
      if (!rec) return null;

      const changes = [];
      let shouldKickSockets = false;

      if (typeof patch.label === 'string') {
        rec.label = patch.label.trim().slice(0, 64) || rec.tokenId;
        changes.push('label');
      }

      if (typeof patch.password === 'string' && patch.password.length > 0) {
        if (patch.password.length < 6 || patch.password.length > 128) {
          const err = new Error('Password baru harus antara 6 sampai 128 karakter.');
          err.status = 400;
          throw err;
        }
        rec.passwordHash = await createAdminPasswordHash(patch.password);
        rec.tokenVersion = Number(rec.tokenVersion || 1) + 1;
        shouldKickSockets = true;
        changes.push('password');
      }

      if (patch.expiryMode === 'permanent') {
        rec.expiryMode = 'permanent';
        rec.expiresAt = null;
        changes.push('permanent');
      } else if (patch.expiryMode === 'expires_at') {
        const parsedMs = Date.parse(String(patch.expiresAt || ''));
        if (!Number.isFinite(parsedMs)) {
          const err = new Error('Tanggal kedaluwarsa tidak valid.');
          err.status = 400;
          throw err;
        }
        rec.expiryMode = 'expires_at';
        rec.expiresAt = new Date(parsedMs).toISOString();
        if (parsedMs <= Date.now()) shouldKickSockets = true;
        changes.push(`exp:${rec.expiresAt}`);
      }

      if (typeof patch.suspended === 'boolean') {
        rec.suspended = patch.suspended;
        if (patch.suspended) shouldKickSockets = true;
        changes.push(patch.suspended ? 'suspended' : 'activated');
      }

      if (typeof patch.aiEnabled === 'boolean') {
        rec.permissions = rec.permissions || {};
        rec.permissions.aiEnabled = patch.aiEnabled;
        changes.push(`ai:${patch.aiEnabled ? 'on' : 'off'}`);
      }

      if (patch.dailyQuota !== undefined) {
        rec.permissions = rec.permissions || {};
        rec.permissions.dailyQuota =
          patch.dailyQuota !== null && patch.dailyQuota !== '' && Number(patch.dailyQuota) > 0
            ? Math.floor(Number(patch.dailyQuota))
            : null;
        changes.push(`quota:${rec.permissions.dailyQuota ?? 'unlimited'}`);
      }

      rec.updatedAt = new Date().toISOString();
      this.appendAudit(store, {
        action:
          typeof patch.suspended === 'boolean' && changes.length === 1
            ? patch.suspended
              ? 'token_suspended'
              : 'token_activated'
            : 'token_updated',
        actor,
        target: rec.tokenId,
        detail: changes.join(', ') || 'updated',
        ip
      });
      await this.writeStore(store);

      return {
        record: this.sanitizeUserRecord(rec),
        shouldKickSockets,
        suspendedNow: Boolean(rec.suspended)
      };
    });
  }

  async deleteUserToken(id, { actor = 'admin', ip = '' } = {}) {
    return this.runSerialized(async () => {
      const store = await this.readStore();
      const idx = store.tokens.findIndex((entry) => entry.id === id);
      if (idx === -1) return null;
      const [removed] = store.tokens.splice(idx, 1);
      this.appendAudit(store, {
        action: 'token_deleted',
        actor,
        target: removed.tokenId,
        detail: `Menghapus token & sesi WA (${removed.label || removed.tokenId})`,
        ip
      });
      await this.writeStore(store);
      return removed;
    });
  }

  async updateAdminCredentials(
    { currentPassword, newTokenId, newPassword },
    { ip = '' } = {}
  ) {
    const currPass = String(currentPassword || '');
    const nextTokenId = String(newTokenId || '').trim();
    const nextPass = String(newPassword || '');

    if (!currPass) {
      const err = new Error('Password Admin saat ini wajib diisi untuk verifikasi.');
      err.status = 400;
      throw err;
    }

    return this.runSerialized(async () => {
      const store = await this.readStore();
      const adminCfg = this.getActiveAdminConfig(store);

      let validCurrent = false;
      if (adminCfg.parsedHash) {
        validCurrent = await verifyAdminPassword(currPass, adminCfg.parsedHash);
      }
      if (!validCurrent && adminCfg.plainPassword) {
        validCurrent = safeDigestEqual(currPass, adminCfg.plainPassword);
      }
      if (!validCurrent) {
        const err = new Error('Password Admin saat ini tidak sesuai.');
        err.status = 401;
        throw err;
      }

      const finalAdminTokenId = nextTokenId || adminCfg.tokenId;
      if (!TOKEN_ID_REGEX.test(finalAdminTokenId)) {
        const err = new Error(
          'Format Custom Token Admin harus 3-64 karakter (huruf, angka, _, ., atau -).'
        );
        err.status = 400;
        throw err;
      }
      if (store.tokens.some((t) => safeDigestEqual(t.tokenId, finalAdminTokenId))) {
        const err = new Error('Token Admin tidak boleh sama dengan token User yang ada.');
        err.status = 409;
        throw err;
      }

      let finalHashStr =
        store.admin?.passwordHash ||
        (process.env.ADMIN_TOKEN_HASH || process.env.ADMIN_PASSWORD_HASH || '').trim();
      if (nextPass) {
        if (nextPass.length < 6 || nextPass.length > 128) {
          const err = new Error('Password Admin baru harus antara 6 sampai 128 karakter.');
          err.status = 400;
          throw err;
        }
        finalHashStr = await createAdminPasswordHash(nextPass);
      } else if (!finalHashStr && adminCfg.plainPassword) {
        finalHashStr = await createAdminPasswordHash(adminCfg.plainPassword);
      }

      const nextVersion = adminCfg.tokenVersion + 1;
      store.admin = {
        tokenId: finalAdminTokenId,
        passwordHash: finalHashStr,
        tokenVersion: nextVersion,
        updatedAt: new Date().toISOString()
      };

      const now = Date.now();
      const freshSessionToken = this.signSessionToken(store, {
        role: 'admin',
        sub: finalAdminTokenId,
        sid: 'admin',
        ver: nextVersion,
        iat: now,
        exp: now + SESSION_TTL_MS
      });

      this.appendAudit(store, {
        action: 'admin_credentials_updated',
        actor: finalAdminTokenId,
        target: finalAdminTokenId,
        detail: nextPass ? 'Token Admin & Password diperbarui' : 'Token Admin diperbarui',
        ip
      });
      await this.writeStore(store);

      return {
        tokenId: finalAdminTokenId,
        sessionToken: freshSessionToken,
        updatedAt: store.admin.updatedAt
      };
    });
  }

  async listTokens() {
    const store = await this.readStore();
    return store.tokens.map((rec) => this.sanitizeUserRecord(rec));
  }

  async getAdminSnapshot() {
    const store = await this.readStore();
    const adminCfg = this.getActiveAdminConfig(store);
    return {
      adminConfig: {
        tokenId: adminCfg.tokenId,
        source: adminCfg.source,
        updatedAt: adminCfg.updatedAt
      },
      tokens: store.tokens.map((rec) => this.sanitizeUserRecord(rec)),
      auditLogs: store.auditLogs
    };
  }

  async recordAdminAudit(entry) {
    await this.runSerialized(async () => {
      const store = await this.readStore();
      this.appendAudit(store, entry);
      await this.writeStore(store);
    });
  }
}
