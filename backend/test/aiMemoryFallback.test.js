import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AiConversationMemory } from '../src/aiMemory.js';
import { generateAiReply, parseAiCommand, resetAiCooldowns } from '../src/aiService.js';

test('AiConversationMemory isolates sessions/chats and rolls older turns into summary', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wabot-aimem-'));
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const memFile = path.join(tmpDir, 'ai-memory.json');
  const mem = new AiConversationMemory({ memoryFile: memFile });

  await mem.recordExchange('admin', '628111@s.whatsapp.net', 'Nama proyekku Ratel', 'Dicatat: Ratel.', {
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite'
  });
  await mem.recordExchange('usr_1', '628111@s.whatsapp.net', 'Rahasia user 1', 'Siap user 1.', {
    provider: 'deepseek',
    model: 'deepseek-v4.1-flash-1017'
  });

  const adminCtx = await mem.getContext('admin', '628111@s.whatsapp.net');
  const userCtx = await mem.getContext('usr_1', '628111@s.whatsapp.net');
  assert.equal(adminCtx.history.length, 2);
  assert.equal(userCtx.history.length, 2);
  assert.equal(adminCtx.history[0].content, 'Nama proyekku Ratel');
  assert.equal(userCtx.history[0].content, 'Rahasia user 1');

  // Verify persistence across reload and rolling summary past 8 pairs (16 turns)
  for (let i = 2; i <= 10; i += 1) {
    await mem.recordExchange('admin', '628111@s.whatsapp.net', `Tanya #${i}`, `Jawab #${i}`);
  }
  const reloaded = new AiConversationMemory({ memoryFile: memFile });
  const afterReload = await reloaded.getContext('admin', '628111@s.whatsapp.net');
  assert.equal(afterReload.history.length, 16);
  assert.match(afterReload.summary, /Nama proyekku Ratel/);
});

test('generateAiReply preserves full history & summary when Gemini exhausts/fails and falls back to DeepSeek', async () => {
  resetAiCooldowns();
  const receivedCalls = [];

  const result = await generateAiReply({
    prompt: 'Apa warna kesukaan saya tadi?',
    summary: '- User: Saya tinggal di Solo | Bot: Dicatat.',
    history: [
      { role: 'user', content: 'Ingat ya, warna favorit saya hijau botol.' },
      { role: 'assistant', content: 'Baik, saya ingat warna favoritmu hijau botol.' }
    ],
    env: {
      GEMINI_API_KEYS: 'gem-key-1',
      GEMINI_DEFAULT_MODEL: 'gemini-3.5-flash-lite',
      GEMINI_FALLBACK_MODELS: 'gemini-3.5-flash',
      DEEPSEEK_API_KEYS: 'sk-deepseek-test',
      DEEPSEEK_BASE_URL: 'https://api.mnemonic.my.id/v1',
      DEEPSEEK_DEFAULT_MODEL: 'deepseek-v4.1-flash-1017',
      AI_FALLBACK_ORDER: 'gemini,deepseek'
    },
    callers: {
      async gemini({ model }) {
        receivedCalls.push({ provider: 'gemini', model });
        throw new Error('Quota exceeded');
      },
      async openai({ providerId, baseUrl, model, prompt, history, systemPrompt }) {
        receivedCalls.push({ provider: providerId, baseUrl, model, prompt, history, systemPrompt });
        return 'Warna favoritmu adalah hijau botol.';
      }
    }
  });

  assert.equal(result.provider, 'deepseek');
  assert.equal(result.model, 'deepseek-v4.1-flash-1017');
  assert.equal(result.usedFallback, true);
  assert.equal(result.text, 'Warna favoritmu adalah hijau botol.');

  // Gemini tried both primary & fallback models before failing over to DeepSeek
  assert.deepEqual(
    receivedCalls.map((c) => `${c.provider}:${c.model}`),
    [
      'gemini:gemini-3.5-flash-lite',
      'gemini:gemini-3.5-flash',
      'deepseek:deepseek-v4.1-flash-1017'
    ]
  );

  const deepseekCall = receivedCalls[2];
  assert.equal(deepseekCall.baseUrl, 'https://api.mnemonic.my.id/v1/chat/completions');
  assert.equal(deepseekCall.history.length, 2);
  assert.match(deepseekCall.history[0].content, /hijau botol/);
  assert.match(deepseekCall.systemPrompt, /tinggal di Solo/);
});

test('cooldown skips transiently overloaded models on subsequent requests and supports deepsheek alias', async () => {
  resetAiCooldowns();
  const parsedTypo = parseAiCommand('/ai.deepsheek halo bro');
  assert.equal(parsedTypo?.provider, 'deepseek');
  assert.equal(parsedTypo?.prompt, 'halo bro');

  const calls = [];
  const env = {
    GEMINI_API_KEYS: 'gem-key-1',
    GEMINI_DEFAULT_MODEL: 'gemini-3.5-flash',
    GEMINI_FALLBACK_MODELS: 'gemini-3.1-flash-lite',
    AI_FALLBACK_ORDER: 'gemini'
  };

  // First call: primary hits high demand -> falls back to 3.1-flash-lite
  await generateAiReply({
    prompt: 'Halo 1',
    env,
    callers: {
      async gemini({ model }) {
        calls.push(model);
        if (model === 'gemini-3.5-flash') {
          const e = new Error('This model is currently experiencing high demand.');
          e.status = 503;
          throw e;
        }
        return 'Gas!';
      }
    }
  });

  // Second call: overloaded model is skipped immediately (zero wasted latency)
  await generateAiReply({
    prompt: 'Halo 2',
    env,
    callers: {
      async gemini({ model }) {
        calls.push(model);
        return 'Sat-set!';
      }
    }
  });

  assert.deepEqual(calls, ['gemini-3.5-flash', 'gemini-3.1-flash-lite', 'gemini-3.1-flash-lite']);

  // Requesting unconfigured DeepSeek explicitly flags requestedUnconfigured
  const fallbackRes = await generateAiReply({
    prompt: 'Tes deepseek',
    requestedProvider: 'deepseek',
    env,
    callers: {
      async gemini() {
        return 'Dialihkan!';
      }
    }
  });
  assert.equal(fallbackRes.requestedUnconfigured, true);
  assert.equal(fallbackRes.provider, 'gemini');
});

test('maxAttemptsPerProvider caps slow Gemini retries so DeepSeek fallback executes quickly', async () => {
  resetAiCooldowns();
  const calls = [];
  const res = await generateAiReply({
    prompt: 'cepat fallback',
    env: {
      GEMINI_API_KEYS: 'k1,k2,k3,k4',
      GEMINI_DEFAULT_MODEL: 'gemini-3.1-flash-lite',
      GEMINI_FALLBACK_MODELS: 'gemini-3.5-flash-lite,gemini-3.5-flash',
      DEEPSEEK_API_KEYS: 'ds1',
      DEEPSEEK_DEFAULT_MODEL: 'deepseek-v4.1-flash-fast',
      AI_FALLBACK_ORDER: 'gemini,deepseek',
      AI_MAX_ATTEMPTS_PER_PROVIDER: '2'
    },
    callers: {
      async gemini({ apiKey, model }) {
        calls.push(`gemini:${apiKey}:${model}`);
        throw new Error('Timeout');
      },
      async openai({ providerId, model }) {
        calls.push(`${providerId}:${model}`);
        return 'Cepat via DeepSeek!';
      }
    }
  });

  assert.equal(res.provider, 'deepseek');
  assert.equal(res.text, 'Cepat via DeepSeek!');
  assert.deepEqual(calls, [
    'gemini:k1:gemini-3.1-flash-lite',
    'gemini:k2:gemini-3.1-flash-lite',
    'deepseek:deepseek-v4.1-flash-fast'
  ]);
});
