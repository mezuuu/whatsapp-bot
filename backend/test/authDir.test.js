import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WhatsAppBotManager } from '../src/bot.js';

test('clearAuthDir removes session contents but preserves the configured directory', async (t) => {
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'wa-auth-test-'));
  const authDir = path.join(temporaryDirectory, 'auth_info');
  const nestedSessionFile = path.join(authDir, 'nested', 'creds.json');
  await fs.mkdir(path.dirname(nestedSessionFile), { recursive: true });
  await fs.writeFile(nestedSessionFile, '{}');
  t.after(() => fs.rm(temporaryDirectory, { recursive: true, force: true }));

  const manager = new WhatsAppBotManager({
    config: { authDir },
    io: { emit() {} }
  });

  await manager.clearAuthDir();

  assert.deepEqual(await fs.readdir(authDir), []);
});
