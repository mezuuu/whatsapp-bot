import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'crypto';
import { promisify } from 'util';

const scrypt = promisify(scryptCallback);
const SALT_BYTES = 16;
const KEY_BYTES = 64;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function parseAdminPasswordHash(encodedHash) {
  const [algorithm, saltText, keyText, extra] = String(encodedHash || '').split(':');
  if (algorithm !== 'scrypt' || !saltText || !keyText || extra !== undefined) {
    throw new Error('ADMIN_PASSWORD_HASH must use the generated scrypt format.');
  }

  const salt = Buffer.from(saltText, 'base64url');
  const key = Buffer.from(keyText, 'base64url');
  if (
    salt.length !== SALT_BYTES ||
    key.length !== KEY_BYTES ||
    salt.toString('base64url') !== saltText ||
    key.toString('base64url') !== keyText
  ) {
    throw new Error('ADMIN_PASSWORD_HASH is malformed.');
  }

  return { salt, key };
}

export async function createAdminPasswordHash(password) {
  if (typeof password !== 'string' || password.length === 0) {
    throw new Error('Password must not be empty.');
  }

  const salt = randomBytes(SALT_BYTES);
  const key = await scrypt(password, salt, KEY_BYTES, SCRYPT_OPTIONS);
  return `scrypt:${salt.toString('base64url')}:${key.toString('base64url')}`;
}

export async function verifyAdminPassword(password, passwordHash) {
  if (typeof password !== 'string') return false;
  const candidate = await scrypt(password, passwordHash.salt, KEY_BYTES, SCRYPT_OPTIONS);
  return timingSafeEqual(candidate, passwordHash.key);
}
