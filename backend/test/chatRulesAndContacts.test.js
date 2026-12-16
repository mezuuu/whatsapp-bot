import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AiConversationMemory } from '../src/aiMemory.js';
import {
  detectBrainrotContext,
  detectJomokContext,
  detectRoughGenZTone,
  generateAiReply
} from '../src/aiService.js';
import { GroupContactStore, parseAiDirectives } from '../src/groupContacts.js';
import { createMessageHandler } from '../src/messageHandler.js';

function createMockHarness({ nowRef, aiReplyFn, groupContacts, aiMemory, participants = [] }) {
  const sentMessages = [];
  let seq = 0;

  const sock = {
    user: { id: '628000000:1@s.whatsapp.net', lid: '999000@lid' },
    async sendPresenceUpdate() {},
    async groupMetadata() {
      return {
        participants: participants.map((p) => (typeof p === 'string' ? { id: p } : p))
      };
    },
    async sendMessage(jid, content, opts) {
      seq += 1;
      const id = `bot-msg-${seq}`;
      sentMessages.push({ id, jid, content, opts });
      return { key: { id, remoteJid: jid } };
    }
  };

  const handler = createMessageHandler({
    sock,
    config: { tmpDir: os.tmpdir(), defaultPackName: 'Mezuu Sticker' },
    log: () => {},
    sentMessageIds: new Set(),
    processedMessageIds: new Set(),
    recentCommandFingerprints: new Map(),
    aiMemory,
    groupContacts,
    aiSessionTimeoutMs: 180_000,
    mentionAllCooldownMs: 60_000,
    aiReplyFn,
    nowFn: () => nowRef.now
  });

  return { handler, sentMessages };
}

test('Private chat: 3-min sticky AI session, zero-waste command separation, and timeout', async () => {
  const nowRef = { now: 1_000_000 };
  const aiCalls = [];

  const { handler, sentMessages } = createMockHarness({
    nowRef,
    aiReplyFn: async ({ prompt }) => {
      aiCalls.push(prompt);
      return { text: `Balas: ${prompt}`, provider: 'gemini', model: 'gemini-3.1-flash-lite', usedFallback: false };
    }
  });

  const userJid = '628111111@s.whatsapp.net';

  // 1. Plain text before /ai is ignored (zero AI tokens spent)
  await handler({ key: { id: 'm1', remoteJid: userJid }, message: { conversation: 'halo dulu' } });
  assert.equal(aiCalls.length, 0);

  // 2. User activates /ai -> replies & starts 3-min session
  await handler({ key: { id: 'm2', remoteJid: userJid }, message: { conversation: '/ai halo bot' } });
  assert.deepEqual(aiCalls, ['halo bot']);

  // 3. 60s later, plain text continues AI without needing /ai
  nowRef.now += 60_000;
  await handler({ key: { id: 'm3', remoteJid: userJid }, message: { conversation: 'lanjut bahas dong' } });
  assert.deepEqual(aiCalls, ['halo bot', 'lanjut bahas dong']);

  // 4. Another slash command (/s) runs normal bot command, does NOT call AI, and does NOT kill AI session
  nowRef.now += 30_000;
  await handler({ key: { id: 'm4', remoteJid: userJid }, message: { conversation: '/s' } });
  assert.equal(aiCalls.length, 2, 'Non-AI command must not trigger AI call');
  assert.match(sentMessages.at(-1).content.text, /Panduan Penggunaan WhatsApp Bot/);

  // 5. 60s later (total 90s since last AI interaction < 180s), plain text still continues AI
  nowRef.now += 60_000;
  await handler({ key: { id: 'm5', remoteJid: userJid }, message: { conversation: 'oke lanjut yg tadi' } });
  assert.deepEqual(aiCalls, ['halo bot', 'lanjut bahas dong', 'oke lanjut yg tadi']);

  // 6. After > 3 minutes of AI inactivity, session times out and plain text is ignored
  nowRef.now += 180_001;
  await handler({ key: { id: 'm6', remoteJid: userJid }, message: { conversation: 'masih nyala ga?' } });
  assert.equal(aiCalls.length, 3);
});

test('Group chat: reply continuation restricted to initiator within 3 min, command separation, contact save, mention & mention-all security', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wabot-grp-'));
  t.after(async () => fs.rm(tmpDir, { recursive: true, force: true }));

  const nowRef = { now: 2_000_000 };
  const contactStore = new GroupContactStore({ contactsFile: path.join(tmpDir, 'contacts.json') });
  const aiMemory = new AiConversationMemory({ memoryFile: path.join(tmpDir, 'mem.json') });
  const groupJid = '1203630001@g.us';
  const userA = '628111111@s.whatsapp.net';
  const userB = '628222222@s.whatsapp.net';
  const userC = '628333333@s.whatsapp.net';
  const botJid = '628000000@s.whatsapp.net';

  const aiPrompts = [];
  let aiResponseOverride = null;

  const { handler, sentMessages } = createMockHarness({
    nowRef,
    participants: [botJid, userA, userB, userC],
    aiMemory: {
      getContext: (jid) => aiMemory.getContext('admin', jid),
      recordExchange: (jid, u, a, m) => aiMemory.recordExchange('admin', jid, u, a, m),
      clearChat: (jid) => aiMemory.clearChat('admin', jid)
    },
    groupContacts: {
      listContacts: (g) => contactStore.listContacts('admin', g),
      upsertContact: (g, c) => contactStore.upsertContact('admin', g, c)
    },
    aiReplyFn: async ({ prompt, extraSystemContext }) => {
      aiPrompts.push({ prompt, extraSystemContext });
      const text =
        typeof aiResponseOverride === 'function'
          ? aiResponseOverride(prompt, extraSystemContext)
          : `OK: ${prompt}`;
      return { text, provider: 'deepseek', model: 'deepseek-v4.1-flash-fast', usedFallback: false };
    }
  });

  // 1. User A introduces User B via mention & saves contact; fake JID injection must be rejected
  aiResponseOverride = () =>
    'Sip udah gue catet si Budi! [[SAVE_CONTACT:jid=628222222@s.whatsapp.net|name=Budi|note=ketua kelas]][[SAVE_CONTACT:jid=628999999@s.whatsapp.net|name=Hacker|note=fake]]';

  await handler({
    key: { id: 'g1', remoteJid: groupJid, participant: userA },
    message: {
      extendedTextMessage: {
        text: '@628000000 /ai kenalin nih @628222222 namanya Budi ketua kelas',
        contextInfo: { mentionedJid: [botJid, userB] }
      }
    }
  });

  const savedContacts = await contactStore.listContacts('admin', groupJid);
  assert.equal(savedContacts.length, 1, 'Only verified group/mentioned JID may be saved');
  assert.equal(savedContacts[0].name, 'Budi');
  assert.equal(savedContacts[0].note, 'ketua kelas');
  const firstBotReplyId = sentMessages.at(-1).id;
  assert.equal(sentMessages.at(-1).content.text.includes('SAVE_CONTACT'), false);

  // 2. User B (not initiator) replying to bot AI message is ignored (zero token waste)
  nowRef.now += 10_000;
  await handler({
    key: { id: 'g2', remoteJid: groupJid, participant: userB },
    message: {
      extendedTextMessage: {
        text: 'ikut nimbrung ah',
        contextInfo: { stanzaId: firstBotReplyId, participant: botJid }
      }
    }
  });
  assert.equal(aiPrompts.length, 1);

  // 3. User A runs another command (@bot /s) -> runs guide, does NOT invoke AI, keeps 3-min AI alive
  nowRef.now += 15_000;
  await handler({
    key: { id: 'g3', remoteJid: groupJid, participant: userA },
    message: {
      extendedTextMessage: {
        text: '@628000000 /s',
        contextInfo: { mentionedJid: [botJid] }
      }
    }
  });
  assert.equal(aiPrompts.length, 1);

  // 4. User A replies to bot AI message within 3 min asking to mention Budi -> verified mention sent!
  nowRef.now += 20_000;
  aiResponseOverride = (_p, extra) => {
    assert.match(extra, /Budi/);
    assert.match(extra, /628222222@s\.whatsapp\.net/);
    return 'Woy [[MENTION:628222222@s.whatsapp.net]] dipanggil tuh! [[MENTION:628999999@s.whatsapp.net]]';
  };
  await handler({
    key: { id: 'g4', remoteJid: groupJid, participant: userA },
    message: {
      extendedTextMessage: {
        text: 'coba tag Budi dong',
        contextInfo: { stanzaId: firstBotReplyId, participant: botJid }
      }
    }
  });
  assert.equal(aiPrompts.length, 2);
  const mentionReply = sentMessages.at(-1);
  assert.deepEqual(mentionReply.content.mentions, [userB]);
  assert.match(mentionReply.content.text, /@628222222/);

  // 5. User A replies asking to tag all members -> pings all real non-bot members & enforces 60s cooldown
  nowRef.now += 10_000;
  aiResponseOverride = () => 'Kumpul woy rapat! [[MENTION_ALL]]';
  await handler({
    key: { id: 'g5', remoteJid: groupJid, participant: userA },
    message: {
      extendedTextMessage: {
        text: 'tag semua member sekarang',
        contextInfo: { stanzaId: mentionReply.id, participant: botJid }
      }
    }
  });
  const tagAllReply = sentMessages.at(-1);
  assert.deepEqual(tagAllReply.content.mentions, [userA, userB, userC]);

  // Immediate second tag all within 60s is blocked by anti-spam cooldown
  nowRef.now += 10_000;
  await handler({
    key: { id: 'g6', remoteJid: groupJid, participant: userA },
    message: {
      extendedTextMessage: {
        text: 'tag semua lagi dong',
        contextInfo: { stanzaId: tagAllReply.id, participant: botJid }
      }
    }
  });
  const cooldownReply = sentMessages.at(-1);
  assert.equal(cooldownReply.content.mentions, undefined);
  assert.match(cooldownReply.content.text, /cooldown/i);

  // 6. After 3 minutes idle, User A replying to bot AI message times out
  nowRef.now += 180_001;
  const countBeforeTimeout = aiPrompts.length;
  await handler({
    key: { id: 'g7', remoteJid: groupJid, participant: userA },
    message: {
      extendedTextMessage: {
        text: 'eh masih nyambung?',
        contextInfo: { stanzaId: cooldownReply.id, participant: botJid }
      }
    }
  });
  assert.equal(aiPrompts.length, countBeforeTimeout);
});

test('Gen Z rough tone detection triggers only on rough user input and normalizes WA bold markdown', async () => {
  assert.equal(detectRoughGenZTone('Halo kak, tolong bantu buat kontrak kerja sebelum rapat'), false);
  assert.equal(detectRoughGenZTone('Anjir cok kodingan gua error mulu bgst'), true);

  let capturedSystemPolite = '';
  let capturedSystemRough = '';

  const polite = await generateAiReply({
    prompt: 'Halo, bantu jelasin async await dong',
    env: { GEMINI_API_KEYS: 'k1', AI_FALLBACK_ORDER: 'gemini' },
    callers: {
      async gemini({ systemPrompt }) {
        capturedSystemPolite = systemPrompt;
        return 'Ini **contoh tebal** buat WA.';
      }
    }
  });
  assert.equal(polite.allowRoughBanter, false);
  assert.equal(polite.text, 'Ini *contoh tebal* buat WA.');
  assert.equal(capturedSystemPolite.includes('Mode Tongkrongan Kasar'), false);

  const rough = await generateAiReply({
    prompt: 'Anjir cok error mulu nih kode bgst',
    env: { GEMINI_API_KEYS: 'k1', AI_FALLBACK_ORDER: 'gemini' },
    callers: {
      async gemini({ systemPrompt }) {
        capturedSystemRough = systemPrompt;
        return 'Santai cok, sini spill errornya!';
      }
    }
  });
  assert.equal(rough.allowRoughBanter, true);
  assert.equal(capturedSystemRough.includes('Mode Tongkrongan Kasar'), true);

  const parsed = parseAiDirectives('Halo [[MENTION:628123@s.whatsapp.net]] [[MENTION_ALL]]');
  assert.deepEqual(parsed.mentionTargets, ['628123@s.whatsapp.net']);
  assert.equal(parsed.mentionAll, true);
});

test('Persona prompt gates Brainrot & Jomok modes strictly by user context and enforces formatting', async () => {
  assert.equal(detectBrainrotContext('halo bang apa kabar'), false);
  assert.equal(detectJomokContext('halo bang apa kabar'), false);
  assert.equal(detectBrainrotContext('hush hush hush bang'), true);
  assert.equal(detectBrainrotContext('67'), true);
  assert.equal(detectJomokContext('kitab rongawi sama reza yahuditore gimana nih suki'), true);
  assert.equal(detectJomokContext('mas anton sama umi ladesh lagi di ngawi'), true);

  let normalPrompt = '';
  let brainrotPrompt = '';
  let jomokPrompt = '';

  await generateAiReply({
    prompt: 'halo, jelasin promise di js dong',
    env: {
      GEMINI_API_KEYS: 'k1',
      AI_FALLBACK_ORDER: 'gemini',
      AI_STYLE_NOTES: 'Hindari kata X'
    },
    callers: {
      async gemini({ systemPrompt }) {
        normalPrompt = systemPrompt;
        return 'ok';
      }
    }
  });
  assert.match(normalPrompt, /Cerminkan frekuensi user/);
  assert.match(normalPrompt, /DILARANG pakai \*tebal\* atau _miring_/);
  assert.equal(normalPrompt.includes('Mode Brainrot AKTIF'), false);
  assert.equal(normalPrompt.includes('Mode Meme Jomok AKTIF'), false);
  assert.match(normalPrompt, /Catatan gaya tambahan dari admin:\] Hindari kata X/);

  await generateAiReply({
    prompt: 'bang hush hush hush 67',
    env: { GEMINI_API_KEYS: 'k1', AI_FALLBACK_ORDER: 'gemini' },
    callers: {
      async gemini({ systemPrompt }) {
        brainrotPrompt = systemPrompt;
        return 'ok';
      }
    }
  });
  assert.equal(brainrotPrompt.includes('Mode Brainrot AKTIF'), true);
  assert.equal(brainrotPrompt.includes('Mode Meme Jomok AKTIF'), false);

  await generateAiReply({
    prompt: 'mas rusdi lagi baca kitab rongawi bareng umi ladesh suki',
    env: { GEMINI_API_KEYS: 'k1', AI_FALLBACK_ORDER: 'gemini' },
    callers: {
      async gemini({ systemPrompt }) {
        jomokPrompt = systemPrompt;
        return 'ok';
      }
    }
  });
  assert.equal(jomokPrompt.includes('Mode Meme Jomok AKTIF'), true);
  assert.equal(jomokPrompt.includes('Mode Brainrot AKTIF'), false);
});

test('Multi-key backup tries all keys on the fastest primary model before falling back to slower models', async () => {
  const attempts = [];
  const res = await generateAiReply({
    prompt: 'tes backup key',
    env: {
      GEMINI_API_KEYS: 'dead-key-1,healthy-key-2',
      GEMINI_DEFAULT_MODEL: 'gemini-3.1-flash-lite',
      GEMINI_FALLBACK_MODELS: 'gemini-3.5-flash',
      AI_FALLBACK_ORDER: 'gemini'
    },
    callers: {
      async gemini({ apiKey, model }) {
        attempts.push(`${apiKey}:${model}`);
        if (apiKey === 'dead-key-1') {
          throw new Error('Timeout');
        }
        return 'Berhasil pakai backup key!';
      }
    }
  });
  assert.equal(res.text, 'Berhasil pakai backup key!');
  assert.deepEqual(attempts, [
    'dead-key-1:gemini-3.1-flash-lite',
    'healthy-key-2:gemini-3.1-flash-lite'
  ]);
});

test('Personal mention resolves LID->PN canonical JID and auto-binds bare @digits and @ContactName', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wabot-lid-'));
  t.after(async () => fs.rm(tmpDir, { recursive: true, force: true }));

  const nowRef = { now: 3_000_000 };
  const contactStore = new GroupContactStore({ contactsFile: path.join(tmpDir, 'contacts.json') });
  const groupJid = '120363999@g.us';
  const botJid = '628000000@s.whatsapp.net';
  const userA = '628111111@s.whatsapp.net';
  const gustiPn = '6285155999999@s.whatsapp.net';
  const gustiLid = '116170359312486@lid';

  // Simulate legacy contact already stored as @lid (exact state from Ratel Cell)
  await contactStore.upsertContact('admin', groupJid, {
    jid: gustiLid,
    name: 'Gusti',
    note: 'mas gusti'
  });

  let nextAiText = '';
  const { handler, sentMessages } = createMockHarness({
    nowRef,
    participants: [
      { id: botJid },
      { id: userA },
      { id: gustiPn, lid: gustiLid }
    ],
    groupContacts: {
      listContacts: (g) => contactStore.listContacts('admin', g),
      upsertContact: (g, c) => contactStore.upsertContact('admin', g, c)
    },
    aiReplyFn: async () => ({
      text: nextAiText,
      provider: 'gemini',
      model: 'gemini-3.1-flash-lite',
      usedFallback: false
    })
  });

  // Case A: AI writes bare @116170359312486 (exact screenshot output without [[MENTION:...]])
  nextAiText = 'siap, gaskeun! @116170359312486 dipanggil nih sama lo.';
  await handler({
    key: { id: 'l1', remoteJid: groupJid, participant: userA },
    message: {
      extendedTextMessage: {
        text: '@628000000 /ai coba lu tag mas gusti',
        contextInfo: { mentionedJid: [botJid] }
      }
    }
  });
  const replyA = sentMessages.at(-1);
  assert.deepEqual(replyA.content.mentions, [gustiPn]);
  assert.equal(replyA.content.text, 'siap, gaskeun! @6285155999999 dipanggil nih sama lo.');

  // Case B: AI writes bare @Gusti -> auto-converted to canonical @user + mentions
  nowRef.now += 10_000;
  nextAiText = 'woy @Gusti dicariin nih!';
  await handler({
    key: { id: 'l2', remoteJid: groupJid, participant: userA },
    message: {
      extendedTextMessage: {
        text: 'tag lagi dong',
        contextInfo: { stanzaId: replyA.id, participant: botJid }
      }
    }
  });
  const replyB = sentMessages.at(-1);
  assert.deepEqual(replyB.content.mentions, [gustiPn]);
  assert.equal(replyB.content.text, 'woy @6285155999999 dicariin nih!');
});
