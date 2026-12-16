import { createHash } from 'crypto';
import { downloadMediaMessage, extractMessageContent, isJidGroup, jidDecode } from '@whiskeysockets/baileys';
import {
  generateAiReply,
  getConfiguredAiProviders,
  parseAiCommand
} from './aiService.js';
import { parseAiDirectives } from './groupContacts.js';
import {
  convertImageToSticker,
  convertVideoToSticker,
  extractVideoAudioOpus
} from './stickerConverter.js';
import { sendNativeSoundSticker } from './soundSticker.js';

const COMMAND_REGEX = /^\/(sa|s)(?:\.(.*))?$/i;
const DUPLICATE_COMMAND_WINDOW_MS = 10_000;
const MAX_RECENT_COMMAND_FINGERPRINTS = 1000;
const DEFAULT_AI_SESSION_TIMEOUT_MS = 3 * 60 * 1000;
const MENTION_ALL_COOLDOWN_MS = 60_000;
const GROUP_META_CACHE_TTL_MS = 60_000;
const MAX_ACTIVE_AI_SESSIONS = 1000;
const MAX_AI_REPLY_IDS = 500;
const MAX_CONTACTS_IN_PROMPT = 50;

function buildUsageGuide(defaultPackName) {
  return [
    '*Panduan Penggunaan WhatsApp Bot*',
    '',
    '*1. Fitur Sticker (kirim Gambar/Video + caption):*',
    '• `/s` — Buat sticker gambar / sticker video (tanpa suara)',
    '• `/s.NamaSticker` — Buat sticker dengan nama pack kustom',
    '• `/sa` — Buat *Sound Sticker* (sticker video dengan audio)',
    '• `/sa.NamaSticker` — Buat *Sound Sticker* dengan nama pack kustom',
    '',
    '*2. Fitur Chatbot AI (Aktif 3 Menit):*',
    '• `/ai <pertanyaan>` — Tanya AI (otomatis fallback & ingat konteks)',
    '• Di chat pribadi: cukup `/ai` sekali, lanjut chat biasa selama 3 menit (timeout jika diam > 3 menit)',
    '• Di grup: tag `@bot /ai <pesan>` sekali, lalu cukup *reply* chat AI dalam 3 menit untuk lanjut ngobrol',
    '• `/ai.deepseek <pertanyaan>` / `/ai.gemini <pertanyaan>` — Pilih provider spesifik',
    '• `/ai reset` — Reset memori konteks chat | `/ai stop` — Akhiri sesi AI aktif',
    '',
    `Default Pack: *${defaultPackName}* | Author: *Mezuu.dev*`,
    '_Catatan: Perintah lain seperti `/s` atau `/sa` tetap berjalan normal tanpa mematikan sesi AI 3 menit._'
  ].join('\n');
}

function buildAiGuide() {
  const configured = getConfiguredAiProviders();
  const activeText = configured.length
    ? configured.map((p) => `• \`${p.id}\` (${p.defaultModel}, ${p.keyCount} key)`).join('\n')
    : '• _Belum ada API key AI yang dikonfigurasi di backend._';

  return [
    '*Panduan Fitur AI Chatbot (Gen Z Adaptive)*',
    '',
    '• `/ai <pertanyaan>` — Auto provider + backup fallback (sesi aktif 3 menit)',
    '• Di grup: setelah `@bot /ai`, cukup *reply* balasan bot dalam 3 menit untuk lanjut',
    '• Di chat pribadi: setelah `/ai`, langsung kirim pesan biasa dalam 3 menit',
    '• Kenalkan member grup dengan mention (`@nama`) agar bot menyimpan kontaknya & bisa memanggilnya lagi',
    '• `/ai reset` — Hapus memori konteks | `/ai stop` — Akhiri sesi 3 menit',
    '• `/ai.deepseek <pertanyaan>` / `/ai.gemini <pertanyaan>` — Pilih provider spesifik',
    '',
    '*Provider Aktif di Server:*',
    activeText
  ].join('\n');
}

/**
 * Extracts readable text or media caption from any normalized WhatsApp message.
 * @param {import('@whiskeysockets/baileys').proto.IMessage | null | undefined} content
 * @returns {string}
 */
function extractTextOrCaption(content) {
  if (!content) return '';
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentWithCaptionMessage?.message?.documentMessage?.caption ||
    ''
  ).trim();
}

function extractContextInfo(content) {
  return (
    content?.extendedTextMessage?.contextInfo ||
    content?.imageMessage?.contextInfo ||
    content?.videoMessage?.contextInfo ||
    content?.documentWithCaptionMessage?.message?.documentMessage?.contextInfo ||
    null
  );
}

/**
 * Extracts the slash command from a message:
 * - Private chat: text must start with "/".
 * - Group chat: bot must be tagged in mentionedJid and text after the bot tag must start with "/".
 * Returns null if the message should be ignored.
 */
function extractCommandText(text, normalizedContent, jid, botUser) {
  if (!isJidGroup(jid)) {
    return text.startsWith('/') ? text : null;
  }

  const botIds = [
    jidDecode(botUser?.id)?.user,
    jidDecode(botUser?.lid)?.user
  ].filter(Boolean);

  if (botIds.length === 0) return null;

  const contextInfo = extractContextInfo(normalizedContent);
  const mentionedJids = Array.isArray(contextInfo?.mentionedJid) ? contextInfo.mentionedJid : [];
  const isBotMentioned = mentionedJids.some((mJid) => botIds.includes(jidDecode(mJid)?.user));

  if (!isBotMentioned) {
    return null;
  }

  const escapedIds = botIds.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const mentionPattern = new RegExp(`@(?:${escapedIds.join('|')})\\b([\\s\\S]*)`);
  const match = text.match(mentionPattern);
  if (!match) {
    return null;
  }

  const afterTag = match[1].trim();
  return afterTag.startsWith('/') ? afterTag : null;
}

/**
 * Resolves the target media message (image or video) either directly from the incoming
 * message or from a quoted message when the user replies with a slash command.
 * @param {import('@whiskeysockets/baileys').WAMessage} rawMsg
 * @param {import('@whiskeysockets/baileys').proto.IMessage} normalizedContent
 * @returns {{ kind: 'image' | 'video', downloadTarget: import('@whiskeysockets/baileys').WAMessage } | null}
 */
function resolveMediaTarget(rawMsg, normalizedContent) {
  if (normalizedContent?.imageMessage) {
    return { kind: 'image', downloadTarget: rawMsg };
  }
  if (normalizedContent?.videoMessage) {
    return { kind: 'video', downloadTarget: rawMsg };
  }

  const contextInfo = extractContextInfo(normalizedContent);

  if (contextInfo?.quotedMessage) {
    const quotedNormalized = extractMessageContent(contextInfo.quotedMessage);
    if (quotedNormalized?.imageMessage || quotedNormalized?.videoMessage) {
      const kind = quotedNormalized.imageMessage ? 'image' : 'video';
      const quotedAsMessage = {
        key: {
          remoteJid: rawMsg.key.remoteJid,
          id: contextInfo.stanzaId || rawMsg.key.id,
          participant: contextInfo.participant
        },
        message: quotedNormalized
      };
      return { kind, downloadTarget: quotedAsMessage };
    }
  }

  return null;
}

/**
 * Creates a message handler bound to the current socket, logger, and runtime config.
 */
export function createMessageHandler({
  sock,
  config,
  log,
  sentMessageIds,
  processedMessageIds,
  recentCommandFingerprints,
  getPolicy,
  onCommandExecuted,
  aiMemory,
  groupContacts,
  activeAiSessions = new Map(),
  aiReplyMessageIds = new Set(),
  aiSessionTimeoutMs = DEFAULT_AI_SESSION_TIMEOUT_MS,
  mentionAllCooldownMs = MENTION_ALL_COOLDOWN_MS,
  aiReplyFn = generateAiReply,
  nowFn = () => Date.now()
}) {
  const { tmpDir, defaultPackName } = config;
  const guideText = buildUsageGuide(defaultPackName);
  const groupMetaCache = new Map();
  const mentionAllLastAt = new Map();

  function trackBoundedId(set, id, max = 500) {
    if (!id) return;
    if (set.size >= max) {
      const first = set.values().next().value;
      set.delete(first);
    }
    set.add(id);
  }

  function getBotUserIds() {
    return [
      jidDecode(sock.user?.id)?.user,
      jidDecode(sock.user?.lid)?.user
    ].filter(Boolean);
  }

  function setActiveAiSession(sessionKey, data) {
    if (!activeAiSessions.has(sessionKey) && activeAiSessions.size >= MAX_ACTIVE_AI_SESSIONS) {
      const oldest = activeAiSessions.keys().next().value;
      activeAiSessions.delete(oldest);
    }
    activeAiSessions.delete(sessionKey);
    activeAiSessions.set(sessionKey, data);
  }

  function getValidActiveAiSession(sessionKey, now) {
    const sess = activeAiSessions.get(sessionKey);
    if (!sess) return null;
    if (now - sess.lastAiAt > aiSessionTimeoutMs) {
      activeAiSessions.delete(sessionKey);
      return null;
    }
    return sess;
  }

  async function getGroupParticipants(groupJid) {
    const now = nowFn();
    const cached = groupMetaCache.get(groupJid);
    if (cached && now - cached.fetchedAt < GROUP_META_CACHE_TTL_MS) {
      return cached.participants;
    }
    if (typeof sock.groupMetadata !== 'function') {
      return [];
    }
    try {
      const meta = await sock.groupMetadata(groupJid);
      const list = Array.isArray(meta?.participants)
        ? meta.participants
            .filter((p) => p?.id)
            .map((p) => ({
              id: p.id,
              lid: p.lid || '',
              phoneNumber: p.phoneNumber || ''
            }))
        : [];
      if (groupMetaCache.size >= 200) {
        groupMetaCache.delete(groupMetaCache.keys().next().value);
      }
      groupMetaCache.set(groupJid, { participants: list, fetchedAt: now });
      return list;
    } catch (err) {
      log(`Gagal membaca metadata grup ${groupJid}: ${err.message}`, 'warn');
      return [];
    }
  }

  function extractJidUser(jidOrDigits) {
    const s = String(jidOrDigits || '').trim();
    if (!s) return '';
    return jidDecode(s)?.user || s.split('@')[0].split(':')[0];
  }

  /**
   * Resolves any JID, LID, phone JID, bare digits, or saved contact name to the
   * group's canonical participant JID (`p.id`, matching TAG ALL's verified format).
   */
  function resolveGroupMember(rawTarget, participants, knownContacts, fallbackJids = []) {
    const target = String(rawTarget || '').trim();
    if (!target) return null;
    const lowerTarget = target.toLowerCase();

    // 1. Check if target matches a saved contact name/alias first
    let candidateIdOrDigits = target;
    const contactByName = knownContacts.find(
      (c) =>
        c.name.toLowerCase() === lowerTarget ||
        (Array.isArray(c.aliases) && c.aliases.some((a) => a.toLowerCase() === lowerTarget))
    );
    if (contactByName) {
      candidateIdOrDigits = contactByName.jid;
    }

    const targetUser = extractJidUser(candidateIdOrDigits);
    const contactUsers = new Set(
      contactByName
        ? [contactByName.jid, contactByName.lid, contactByName.phoneNumber]
            .map(extractJidUser)
            .filter(Boolean)
        : [targetUser].filter(Boolean)
    );

    // Also inspect any saved contact whose jid/lid/phoneNumber matches targetUser
    for (const c of knownContacts) {
      const cUsers = [c.jid, c.lid, c.phoneNumber].map(extractJidUser).filter(Boolean);
      if (cUsers.includes(targetUser)) {
        for (const u of cUsers) contactUsers.add(u);
      }
    }

    // 2. Map to canonical participant in sock.groupMetadata(groupJid)
    for (const p of participants) {
      const pUsers = [p.id, p.lid, p.phoneNumber].map(extractJidUser).filter(Boolean);
      if (pUsers.some((u) => contactUsers.has(u))) {
        return {
          jid: p.id,
          user: extractJidUser(p.id),
          lid: p.lid || '',
          phoneNumber: p.phoneNumber || ''
        };
      }
    }

    // 3. Fallback to verified incoming mentionedJids or saved contact JID if metadata unavailable
    for (const fJid of [...fallbackJids, ...knownContacts.map((c) => c.jid)]) {
      const fUser = extractJidUser(fJid);
      if (fUser && contactUsers.has(fUser)) {
        return {
          jid: fJid,
          user: fUser,
          lid: fJid.endsWith('@lid') ? fJid : '',
          phoneNumber: fJid.endsWith('@s.whatsapp.net') ? fJid : ''
        };
      }
    }

    return null;
  }

  function buildGroupAiContext({ knownContacts, mentionedInMessage }) {
    const lines = [
      '[Konteks Grup WhatsApp & Hak Akses Mention]:',
      '- Jika user memperkenalkan seseorang yang di-mention di pesan ini (nama/panggilan/ciri), simpan kontaknya dengan menyertakan tag tak terlihat di akhir balasan: [[SAVE_CONTACT:jid=JID_ASLI|name=NAMA|note=INFO_SINGKAT]]',
      '- Jika kamu perlu memanggil/mention anggota grup yang sudah dikenal di daftar kontak atau pesan ini, tulis [[MENTION:JID_ASLI]] di posisi yang sesuai.',
      '- Jika user meminta mention/tag semua anggota grup ("tag all", "mention all", "panggil semua"), sertakan [[MENTION_ALL]] di akhir balasan.'
    ];

    if (mentionedInMessage.length > 0) {
      const desc = mentionedInMessage
        .map((j) => `@${jidDecode(j)?.user || j.split('@')[0]} (jid: ${j})`)
        .join(', ');
      lines.push(`- Orang yang di-mention di pesan user barusan: ${desc}`);
    }

    if (knownContacts.length > 0) {
      const list = knownContacts
        .slice(-MAX_CONTACTS_IN_PROMPT)
        .map((c) => `  * ${c.name} (jid: ${c.jid})${c.note ? ` — ${c.note}` : ''}`)
        .join('\n');
      lines.push(`- Daftar kontak grup yang sudah kamu kenal:\n${list}`);
    } else {
      lines.push('- Belum ada kontak grup yang tersimpan. Kalau user mengenalkan seseorang dengan mention, simpan dengan [[SAVE_CONTACT:...]].');
    }

    return lines.join('\n');
  }

  function isRecentDuplicate(fingerprint, receivedAt) {
    const now = nowFn();
    for (const [key, timestamp] of recentCommandFingerprints) {
      if (now - timestamp > DUPLICATE_COMMAND_WINDOW_MS) {
        recentCommandFingerprints.delete(key);
      }
    }

    const previousTimestamp = recentCommandFingerprints.get(fingerprint);
    if (
      previousTimestamp !== undefined &&
      Math.abs(receivedAt - previousTimestamp) <= DUPLICATE_COMMAND_WINDOW_MS
    ) {
      return true;
    }

    if (recentCommandFingerprints.size >= MAX_RECENT_COMMAND_FINGERPRINTS) {
      const oldest = recentCommandFingerprints.keys().next().value;
      recentCommandFingerprints.delete(oldest);
    }
    recentCommandFingerprints.set(fingerprint, receivedAt);
    return false;
  }

  async function sendTextAndTrack(jid, text, quoted, { mentions = [], isAiReply = false } = {}) {
    const payload = mentions.length > 0 ? { text, mentions } : { text };
    const sent = await sock.sendMessage(jid, payload, quoted ? { quoted } : undefined);
    const sentId = sent?.key?.id;
    trackBoundedId(sentMessageIds, sentId, 500);
    if (isAiReply && sentId) {
      trackBoundedId(aiReplyMessageIds, sentId, MAX_AI_REPLY_IDS);
    }
    return sent;
  }

  return async function handleIncomingMessage(msg) {
    const receivedAt = nowFn();
    const jid = msg.key?.remoteJid;
    if (!jid || jid === 'status@broadcast') return;

    const msgId = msg.key?.id;
    if (msgId) {
      if (sentMessageIds.has(msgId) || processedMessageIds.has(msgId)) return;
      // Mark synchronously before any await so duplicate upserts are dropped immediately.
      trackBoundedId(processedMessageIds, msgId, 1000);
    }

    const normalized = extractMessageContent(msg.message);
    if (!normalized) return;

    const rawText = extractTextOrCaption(normalized);
    const isGroup = isJidGroup(jid);
    const sender = isGroup ? (msg.key?.participant || jid) : jid;
    const senderUser = jidDecode(sender)?.user || sender;
    const sessionKey = isGroup ? `${jid}::${senderUser}` : jid;
    const contextInfo = extractContextInfo(normalized);
    const botIds = getBotUserIds();

    const explicitCommandText = extractCommandText(rawText, normalized, jid, sock.user);
    let aiParsed = explicitCommandText ? parseAiCommand(explicitCommandText) : null;
    let isStickyContinuation = false;
    let commandText = explicitCommandText;

    if (!explicitCommandText) {
      // Never route any slash command to AI (prevents token waste while keeping AI session intact).
      if (!rawText || rawText.trim().startsWith('/')) {
        return;
      }

      const activeSession = getValidActiveAiSession(sessionKey, receivedAt);
      if (!activeSession) {
        return;
      }

      if (isGroup) {
        const quotedId = contextInfo?.stanzaId;
        const quotedParticipantUser = jidDecode(contextInfo?.participant)?.user;
        const repliedToBotAi = Boolean(
          (quotedId && aiReplyMessageIds.has(quotedId)) ||
            (quotedParticipantUser && botIds.includes(quotedParticipantUser))
        );
        if (!repliedToBotAi) {
          return;
        }
      }

      aiParsed = {
        provider: activeSession.preferredProvider || null,
        rawProvider: null,
        model: null,
        prompt: rawText.trim()
      };
      isStickyContinuation = true;
      commandText = rawText.trim();
    }

    const policy = typeof getPolicy === 'function' ? await getPolicy() : null;
    if (policy && policy.allowed === false) {
      log(`Perintah diabaikan karena status token: ${policy.reason}`, 'warn');
      return;
    }

    const dailyQuota = policy?.permissions?.dailyQuota;
    const usedToday = policy?.usage?.todayCount || 0;
    const isQuotaReached = Boolean(dailyQuota && usedToday >= dailyQuota);

    // Handle explicit /ai commands and active 3-minute AI continuations
    if (aiParsed) {
      if (policy?.permissions?.aiEnabled === false) {
        log(`Permintaan /ai ditolak: AI dinonaktifkan untuk token ini (${jid}).`, 'warn');
        await sendTextAndTrack(
          jid,
          'Fitur AI Chatbot dinonaktifkan oleh Admin untuk token ini.',
          msg
        );
        return;
      }

      if (isQuotaReached) {
        log(`Kuota harian (${usedToday}/${dailyQuota}) habis untuk ${jid}.`, 'warn');
        await sendTextAndTrack(
          jid,
          `Kuota harian bot (${dailyQuota} perintah) sudah habis. Hubungi Admin untuk menambah kuota.`,
          msg
        );
        return;
      }
      if (aiParsed.rawProvider && !aiParsed.provider) {
        log(`Provider AI tidak dikenal dari ${jid}: "${aiParsed.rawProvider}"`, 'warn');
        await sendTextAndTrack(
          jid,
          `Provider AI \`${aiParsed.rawProvider}\` tidak dikenal.\n\n${buildAiGuide()}`,
          msg
        );
        return;
      }

      const quotedNormalized = contextInfo?.quotedMessage
        ? extractMessageContent(contextInfo.quotedMessage)
        : null;
      const quotedText = quotedNormalized ? extractTextOrCaption(quotedNormalized) : '';

      const finalPrompt = aiParsed.prompt && quotedText && !isStickyContinuation
        ? `Konteks pesan yang dibalas:\n"${quotedText}"\n\nPermintaan:\n${aiParsed.prompt}`
        : aiParsed.prompt || quotedText;

      if (!finalPrompt) {
        await sendTextAndTrack(jid, buildAiGuide(), msg);
        return;
      }

      if (!isStickyContinuation && !aiParsed.provider && /^reset$/i.test(finalPrompt)) {
        await aiMemory?.clearChat(jid);
        activeAiSessions.delete(sessionKey);
        await sendTextAndTrack(jid, 'Konteks percakapan & sesi AI untuk chat ini telah di-reset.', msg);
        log(`Konteks percakapan AI di-reset untuk ${jid}.`, 'info');
        return;
      }

      if (!isStickyContinuation && !aiParsed.provider && /^(stop|off|selesai)$/i.test(finalPrompt)) {
        activeAiSessions.delete(sessionKey);
        await sendTextAndTrack(jid, 'Sesi AI aktif dihentikan. Panggil `/ai` lagi kalau butuh bantuan.', msg);
        return;
      }

      const aiFingerprint = createHash('sha256')
        .update(`${jid}\0${sender}\0ai\0${aiParsed.provider || 'auto'}\0${aiParsed.model || 'auto'}\0${finalPrompt}`)
        .digest('hex');

      if (isRecentDuplicate(aiFingerprint, receivedAt)) {
        log(`Duplikat /ai dalam 10 detik diabaikan dari ${jid}.`, 'warn');
        return;
      }

      try {
        log(
          `Memproses ${isStickyContinuation ? 'lanjutan AI (3m)' : '/ai'} (provider: ${aiParsed.provider || 'auto'}, model: ${aiParsed.model || 'auto'}) untuk ${jid}...`,
          'info'
        );
        await sock.sendPresenceUpdate?.('composing', jid).catch(() => {});

        const rawMentioned = Array.isArray(contextInfo?.mentionedJid) ? contextInfo.mentionedJid : [];
        const nonBotMentionedJids = rawMentioned.filter(
          (mJid) => !botIds.includes(jidDecode(mJid)?.user)
        );
        const knownContacts =
          isGroup && groupContacts ? await groupContacts.listContacts(jid) : [];
        const extraSystemContext = isGroup
          ? buildGroupAiContext({ knownContacts, mentionedInMessage: nonBotMentionedJids })
          : '';

        const ctx = aiMemory ? await aiMemory.getContext(jid) : { history: [], summary: '' };
        const result = await aiReplyFn({
          prompt: finalPrompt,
          history: ctx.history,
          summary: ctx.summary,
          extraSystemContext,
          requestedProvider: aiParsed.provider,
          requestedModel: aiParsed.model,
          log
        });

        let replyText = result.text;
        const verifiedMentions = new Set();

        if (isGroup) {
          const parsedDir = parseAiDirectives(result.text);
          replyText = parsedDir.text || result.text;

          const hasBareAtToken = /@[A-Za-z0-9_.-]{2,}/.test(replyText);
          const needsParticipants =
            parsedDir.contactsToSave.length > 0 ||
            parsedDir.mentionTargets.length > 0 ||
            parsedDir.mentionAll ||
            hasBareAtToken;
          const participants = needsParticipants ? await getGroupParticipants(jid) : [];
          const participantUsers = new Set(
            participants.flatMap((p) => [p.id, p.lid, p.phoneNumber].map(extractJidUser)).filter(Boolean)
          );
          const incomingUsers = new Set(nonBotMentionedJids.map(extractJidUser).filter(Boolean));
          const updatedContacts = [...knownContacts];

          // Persist introduced contacts using canonical group participant JID (p.id) so mentions match WA.
          if (groupContacts && parsedDir.contactsToSave.length > 0) {
            for (const c of parsedDir.contactsToSave) {
              const cUser = extractJidUser(c.jid);
              if (!incomingUsers.has(cUser) && !participantUsers.has(cUser)) continue;
              const resolved = resolveGroupMember(c.jid, participants, updatedContacts, nonBotMentionedJids);
              if (!resolved) continue;
              const saved = await groupContacts.upsertContact(jid, {
                jid: resolved.jid,
                lid: resolved.lid || (c.jid.endsWith('@lid') ? c.jid : ''),
                phoneNumber: resolved.phoneNumber || (c.jid.endsWith('@s.whatsapp.net') ? c.jid : ''),
                name: c.name,
                note: c.note,
                introducedBy: sender
              });
              if (saved) {
                updatedContacts.push(saved);
                log(`Kontak grup disimpan: ${saved.name} (${saved.jid}) di ${jid}`, 'info');
              }
            }
          }

          // 1. Replace explicit [[MENTION_SLOT:target]] directives with canonical @user + mentions JID
          replyText = replyText.replace(/\[\[MENTION_SLOT:([^\]]+)\]\]/g, (_full, rawTarget) => {
            const resolved = resolveGroupMember(rawTarget, participants, updatedContacts, nonBotMentionedJids);
            if (!resolved) {
              const fallbackUser = extractJidUser(rawTarget);
              return fallbackUser ? `@${fallbackUser}` : '';
            }
            verifiedMentions.add(resolved.jid);
            return `@${resolved.user}`;
          });

          // 2. Also auto-bind bare @digits (e.g., if AI wrote @116170359312486 without [[MENTION:...]])
          replyText = replyText.replace(/@(\d{7,18})\b/g, (full, digits) => {
            const resolved = resolveGroupMember(digits, participants, updatedContacts, nonBotMentionedJids);
            if (!resolved) return full;
            verifiedMentions.add(resolved.jid);
            return `@${resolved.user}`;
          });

          // 3. Also auto-bind bare @ContactName (e.g., if AI wrote @Gusti instead of [[MENTION:...]])
          if (updatedContacts.length > 0) {
            const sortedNames = [...updatedContacts]
              .flatMap((c) => [c.name, ...(c.aliases || [])])
              .filter((n) => n && n.length >= 2)
              .sort((a, b) => b.length - a.length);
            for (const name of sortedNames) {
              const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
              const nameRe = new RegExp(`@${escaped}(?=\\b|\\s|[.,!?]|$)`, 'gi');
              if (nameRe.test(replyText)) {
                const resolved = resolveGroupMember(name, participants, updatedContacts, nonBotMentionedJids);
                if (resolved) {
                  verifiedMentions.add(resolved.jid);
                  replyText = replyText.replace(nameRe, `@${resolved.user}`);
                }
              }
            }
          }

          if (parsedDir.mentionAll) {
            const now = nowFn();
            const lastPing = mentionAllLastAt.get(jid) || 0;
            if (now - lastPing < mentionAllCooldownMs) {
              replyText += '\n\n_Tag all sedang cooldown sebentar agar aman dari batasan spam WhatsApp._';
            } else {
              const memberTargets = participants
                .map((p) => p.id)
                .filter((pJid) => !botIds.includes(jidDecode(pJid)?.user));
              if (memberTargets.length > 0) {
                for (const pJid of memberTargets) verifiedMentions.add(pJid);
                mentionAllLastAt.set(jid, now);
                if (memberTargets.length <= 15) {
                  const tagLine = memberTargets
                    .map((pJid) => `@${extractJidUser(pJid)}`)
                    .join(' ');
                  replyText = `${replyText}\n\n${tagLine}`;
                } else {
                  replyText = `${replyText}\n\n📢 _Tag semua member (${memberTargets.length} orang)_`;
                }
              }
            }
          }
        }

        const footer = result.requestedUnconfigured
          ? `\n\n_Info: API key ${result.requestedProvider} belum diisi di .env server -> dialihkan ke ${result.providerLabel} (${result.model})_`
          : result.usedFallback
            ? `\n\n_Backup AI: ${result.providerLabel} (${result.model})_`
            : '';

        const mentionsList = Array.from(verifiedMentions);
        await sendTextAndTrack(jid, `${replyText}${footer}`, msg, {
          mentions: mentionsList,
          isAiReply: true
        });

        setActiveAiSession(sessionKey, {
          lastAiAt: nowFn(),
          preferredProvider: aiParsed.provider || null
        });

        await aiMemory?.recordExchange(jid, finalPrompt, replyText, {
          provider: result.provider,
          model: result.model
        });
        await onCommandExecuted?.();
        log(
          `Balasan AI terkirim ke ${jid} via ${result.provider} (${result.model})${mentionsList.length ? ` [mentions:${mentionsList.length}]` : ''}${result.usedFallback ? ' [fallback]' : ''}`,
          'success'
        );
      } catch (err) {
        log(`Gagal memproses /ai untuk ${jid}: ${err.message}`, 'error');
        await sendTextAndTrack(jid, `Maaf, gagal memproses permintaan AI: ${err.message}`, msg).catch(
          () => {}
        );
      } finally {
        await sock.sendPresenceUpdate?.('paused', jid).catch(() => {});
      }
      return;
    }

    const match = commandText.match(COMMAND_REGEX);
    if (!match) {
      log(`Perintah tidak dikenal dari ${jid}: "${commandText}" -> kirim panduan`, 'info');
      await sendTextAndTrack(jid, guideText, msg);
      return;
    }

    if (isQuotaReached) {
      log(`Kuota harian (${usedToday}/${dailyQuota}) habis untuk ${jid}.`, 'warn');
      await sendTextAndTrack(
        jid,
        `Kuota harian bot (${dailyQuota} perintah) sudah habis. Hubungi Admin untuk menambah kuota.`,
        msg
      );
      return;
    }

    const cmd = match[1].toLowerCase(); // 's' or 'sa'
    const customName = (match[2] || '').trim();
    const packName = customName ? customName.slice(0, 64) : defaultPackName;

    const media = resolveMediaTarget(msg, normalized);
    if (!media) {
      log(`Perintah ${cmd} tanpa media dari ${jid} -> kirim panduan`, 'info');
      await sendTextAndTrack(jid, guideText, msg);
      return;
    }

    if (cmd === 'sa' && media.kind !== 'video') {
      log(`Perintah /sa dengan gambar dari ${jid} -> kirim panduan`, 'warn');
      await sendTextAndTrack(jid, guideText, msg);
      return;
    }

    try {
      log(
        `Memproses ${cmd} [msgId: ${msgId || 'unknown'}] (${media.kind}, pack: "${packName}") untuk ${jid}...`,
        'info'
      );

      const mediaBuffer = await downloadMediaMessage(
        media.downloadTarget,
        'buffer',
        {},
        {
          logger: sock.logger,
          reuploadRequest: sock.updateMediaMessage
        }
      );

      const sender = msg.key?.participant || jid;
      const fingerprint = createHash('sha256')
        .update(`${jid}\0${sender}\0${cmd}\0${packName}\0`)
        .update(mediaBuffer)
        .digest('hex');
      if (isRecentDuplicate(fingerprint, receivedAt)) {
        log(`Duplikat ${cmd} dalam 10 detik diabaikan dari ${jid}.`, 'warn');
        return;
      }

      if (cmd === 's' && media.kind === 'image') {
        const stickerBuf = await convertImageToSticker(mediaBuffer, packName, tmpDir);
        const sent = await sock.sendMessage(jid, { sticker: stickerBuf }, { quoted: msg });
        trackBoundedId(sentMessageIds, sent?.key?.id, 500);
        await onCommandExecuted?.();
        log(`Sticker gambar terkirim ke ${jid} (pack: "${packName}")`, 'success');
        return;
      }

      if (cmd === 's' && media.kind === 'video') {
        const stickerBuf = await convertVideoToSticker(mediaBuffer, packName, tmpDir, { log });
        const sent = await sock.sendMessage(jid, { sticker: stickerBuf }, { quoted: msg });
        trackBoundedId(sentMessageIds, sent?.key?.id, 500);
        await onCommandExecuted?.();
        log(`Sticker video terkirim ke ${jid} (pack: "${packName}")`, 'success');
        return;
      }

      if (cmd === 'sa' && media.kind === 'video') {
        const [stickerBuf, audioData] = await Promise.all([
          convertVideoToSticker(mediaBuffer, packName, tmpDir, { log }),
          extractVideoAudioOpus(mediaBuffer, tmpDir)
        ]);

        if (!audioData) {
          const sent = await sock.sendMessage(jid, { sticker: stickerBuf }, { quoted: msg });
          trackBoundedId(sentMessageIds, sent?.key?.id, 500);
          await onCommandExecuted?.();
          await sendTextAndTrack(
            jid,
            'Video tidak memiliki audio, sticker dikirim tanpa suara.',
            msg
          );
          log(`Video tanpa audio untuk /sa (${jid}), dikirim sebagai sticker video biasa.`, 'warn');
          return;
        }

        const relayId = await sendNativeSoundSticker(
          sock,
          jid,
          stickerBuf,
          audioData.audioBuffer,
          audioData.seconds,
          msg
        );
        trackBoundedId(sentMessageIds, relayId, 500);
        await onCommandExecuted?.();
        log(`Native Sound Sticker (/sa) terkirim ke ${jid} (pack: "${packName}")`, 'success');
      }
    } catch (err) {
      log(`Gagal memproses sticker untuk ${jid}: ${err.message}`, 'error');
      await sendTextAndTrack(
        jid,
        'Maaf, gagal memproses media menjadi sticker. Pastikan file gambar/video valid dan berdurasi singkat (maks ~30 detik).',
        msg
      ).catch(() => {});
    }
  };
}
