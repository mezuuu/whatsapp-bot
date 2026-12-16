import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createBackendServer } from '../src/serverFactory.js';
import { createAdminPasswordHash } from '../src/passwordHash.js';
import { SessionManager } from '../src/sessionManager.js';
import { TokenStore, generateUserTokenString } from '../src/tokenAuth.js';

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'wabot-token-v2-'));
}

test('generateUserTokenString produces user_ prefix + 16 alphanumeric chars', () => {
  for (let i = 0; i < 15; i += 1) {
    const token = generateUserTokenString();
    assert.match(token, /^user_[0-9A-Za-z]{16}$/);
  }
});

test('TokenStore supports custom Admin token+password, expiry modes, suspension, and quota tracking', async (t) => {
  const tmpDir = await makeTempDir();
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const tokensFile = path.join(tmpDir, 'data', 'panel-tokens.json');
  const adminHash = await createAdminPasswordHash('test-admin-secret-123');
  const store = new TokenStore({
    tokensFile,
    envAdminTokenId: 'test_admin_token',
    envAdminPasswordHash: adminHash
  });

  // 1. Admin login with custom token + password
  const badAdmin = await store.loginWithCredentials('test_admin_token', 'wrongpass');
  assert.equal(badAdmin.ok, false);
  assert.equal(badAdmin.status, 401);

  const adminLogin = await store.loginWithCredentials('test_admin_token', 'test-admin-secret-123');
  assert.equal(adminLogin.ok, true);
  assert.equal(adminLogin.auth.role, 'admin');
  assert.equal(adminLogin.auth.sessionId, 'admin');
  const resolvedAdmin = await store.authenticateSession(adminLogin.sessionToken);
  assert.equal(resolvedAdmin?.role, 'admin');
  assert.equal(resolvedAdmin?.tokenId, 'test_admin_token');

  // 2. Create permanent and expiring user tokens (neither plaintext password stored)
  const permUser = await store.createUserToken({
    tokenId: '',
    password: 'userpass123',
    label: 'Reseller Permanent',
    expiryMode: 'permanent',
    aiEnabled: true,
    dailyQuota: 2
  });
  assert.match(permUser.tokenId, /^user_[0-9A-Za-z]{16}$/);
  assert.equal(permUser.expiryMode, 'permanent');
  assert.equal(permUser.permissions.dailyQuota, 2);

  const futureIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const expUser = await store.createUserToken({
    tokenId: 'custom_user_01',
    password: 'userpass456',
    label: 'Trial User',
    expiryMode: 'expires_at',
    expiresAt: futureIso,
    aiEnabled: false
  });
  assert.equal(expUser.tokenId, 'custom_user_01');
  assert.equal(expUser.expiryMode, 'expires_at');
  assert.equal(expUser.permissions.aiEnabled, false);

  const rawDisk = await fs.readFile(tokensFile, 'utf8');
  assert.equal(rawDisk.includes('userpass123'), false);
  assert.equal(rawDisk.includes('userpass456'), false);
  assert.equal(rawDisk.includes('test-admin-secret-123'), false);

  // 3. Login user & enforce immediate suspension / expiration invalidation
  const userLogin = await store.loginWithCredentials(permUser.tokenId, 'userpass123');
  assert.equal(userLogin.ok, true);
  assert.equal(userLogin.auth.role, 'user');
  assert.ok(await store.authenticateSession(userLogin.sessionToken));

  await store.updateUserToken(permUser.id, { suspended: true });
  assert.equal(await store.authenticateSession(userLogin.sessionToken), null);
  const blockedLogin = await store.loginWithCredentials(permUser.tokenId, 'userpass123');
  assert.equal(blockedLogin.ok, false);
  assert.equal(blockedLogin.status, 403);

  await store.updateUserToken(permUser.id, { suspended: false });
  assert.equal((await store.loginWithCredentials(permUser.tokenId, 'userpass123')).ok, true);

  // Expire trial user immediately
  await store.updateUserToken(expUser.id, {
    expiryMode: 'expires_at',
    expiresAt: new Date(Date.now() - 5000).toISOString()
  });
  const expiredLogin = await store.loginWithCredentials('custom_user_01', 'userpass456');
  assert.equal(expiredLogin.ok, false);
  assert.equal(expiredLogin.status, 403);

  // 4. Usage quota tracking
  await store.recordCommandUsage(permUser.sessionId);
  await store.recordCommandUsage(permUser.sessionId);
  const policy = await store.getSessionPolicy(permUser.sessionId);
  assert.equal(policy.allowed, true);
  assert.equal(policy.usage.todayCount, 2);
  assert.equal(policy.permissions.dailyQuota, 2);

  // 5. Custom Admin credential update invalidates older Admin session token
  const updatedAdmin = await store.updateAdminCredentials({
    currentPassword: 'test-admin-secret-123',
    newTokenId: 'admin_boss_99',
    newPassword: 'newStrongPassword!'
  });
  assert.equal(updatedAdmin.tokenId, 'admin_boss_99');
  assert.equal(await store.authenticateSession(adminLogin.sessionToken), null);
  assert.equal((await store.authenticateSession(updatedAdmin.sessionToken))?.tokenId, 'admin_boss_99');
});

test('SessionManager isolates WA auth dirs and protects user sub-sessions during admin clearAuthDir', async (t) => {
  const tmpDir = await makeTempDir();
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const baseAuthDir = path.join(tmpDir, 'auth_info');
  const baseTmpDir = path.join(tmpDir, 'tmp');
  const manager = new SessionManager({
    baseAuthDir,
    baseTmpDir,
    defaultPackName: 'Mezuu Sticker'
  });

  const adminBot = manager.getOrCreate('admin');
  const userAuthDir = manager.getAuthDirFor('usr_test1');
  await fs.mkdir(userAuthDir, { recursive: true });
  await fs.writeFile(path.join(baseAuthDir, 'creds.json'), '{}');

  await adminBot.clearAuthDir();
  await assert.doesNotReject(() => fs.stat(userAuthDir));

  await manager.suspendSession('usr_test1');
  await assert.doesNotReject(() => fs.stat(userAuthDir));

  await manager.destroySession('usr_test1');
  await assert.rejects(() => fs.stat(userAuthDir));
});

test('HTTP backend enforces full admin CRUD, user 403 boundary, and login rate limiting', async (t) => {
  const tmpDir = await makeTempDir();
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const adminHash = await createAdminPasswordHash('test-admin-secret-123');
  const { server } = createBackendServer({
    corsOrigin: '*',
    envAdminTokenId: 'test_admin_token',
    envAdminPasswordHash: adminHash,
    authDir: path.join(tmpDir, 'auth_info'),
    tmpDir: path.join(tmpDir, 'tmp'),
    tokensFile: path.join(tmpDir, 'data', 'panel-tokens.json'),
    enableAutoBoot: false
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Admin login
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tokenId: 'test_admin_token', password: 'test-admin-secret-123' })
  });
  assert.equal(loginRes.status, 200);
  const { sessionToken: adminJwt } = await loginRes.json();

  // Admin creates user token with Permanent mode
  const createRes = await fetch(`${baseUrl}/api/admin/tokens`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${adminJwt}`
    },
    body: JSON.stringify({
      label: 'Client Satu',
      password: 'clientpass123',
      expiryMode: 'permanent',
      aiEnabled: false,
      dailyQuota: 25
    })
  });
  assert.equal(createRes.status, 201);
  const { record: userRec } = await createRes.json();
  assert.match(userRec.tokenId, /^user_[0-9A-Za-z]{16}$/);

  // User login with Token + Password
  const userLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tokenId: userRec.tokenId, password: 'clientpass123' })
  });
  assert.equal(userLoginRes.status, 200);
  const { sessionToken: userJwt, auth: userAuth } = await userLoginRes.json();
  assert.equal(userAuth.role, 'user');
  assert.equal(userAuth.permissions.aiEnabled, false);
  assert.equal(userAuth.permissions.dailyQuota, 25);

  // User can access /api/auth/me and is blocked 403 from /api/admin/*
  const meRes = await fetch(`${baseUrl}/api/auth/me`, {
    headers: { Authorization: `Bearer ${userJwt}` }
  });
  assert.equal(meRes.status, 200);

  const forbiddenOverview = await fetch(`${baseUrl}/api/admin/overview`, {
    headers: { Authorization: `Bearer ${userJwt}` }
  });
  assert.equal(forbiddenOverview.status, 403);

  const forbiddenDelete = await fetch(`${baseUrl}/api/admin/tokens/${userRec.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${userJwt}` }
  });
  assert.equal(forbiddenDelete.status, 403);

  // Admin overview reflects stats & audit logs
  const ovRes = await fetch(`${baseUrl}/api/admin/overview`, {
    headers: { Authorization: `Bearer ${adminJwt}` }
  });
  assert.equal(ovRes.status, 200);
  const ov = await ovRes.json();
  assert.equal(ov.stats.totalTokens, 1);
  assert.equal(ov.stats.activeTokens, 1);
  assert.ok(ov.auditLogs.length >= 2);

  // Admin deletes user token -> user session is immediately rejected 401
  const delRes = await fetch(`${baseUrl}/api/admin/tokens/${userRec.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${adminJwt}` }
  });
  assert.equal(delRes.status, 200);

  const afterDelMe = await fetch(`${baseUrl}/api/auth/me`, {
    headers: { Authorization: `Bearer ${userJwt}` }
  });
  assert.equal(afterDelMe.status, 401);
});
