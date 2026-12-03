import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createAdminPasswordHash,
  parseAdminPasswordHash,
  verifyAdminPassword
} from '../src/passwordHash.js';

test('admin password hashes verify without storing plaintext', async () => {
  const hash = await createAdminPasswordHash('test-password-123');
  const parsedHash = parseAdminPasswordHash(hash);

  assert.notEqual(hash, 'test-password-123');
  assert.equal(await verifyAdminPassword('test-password-123', parsedHash), true);
  assert.equal(await verifyAdminPassword('wrong-password', parsedHash), false);
});

test('malformed admin password hashes are rejected', () => {
  assert.throws(() => parseAdminPasswordHash('plaintext-password'));
  assert.throws(() => parseAdminPasswordHash('scrypt:bad:bad'));
});
