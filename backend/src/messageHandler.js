import { createHash } from 'crypto';
import { downloadMediaMessage, extractMessageContent, isJidGroup, jidDecode } from '@whiskeysockets/baileys';
import {
  generateAiReply,
  getConfiguredAiProviders,
  parseAiCommand
} from './aiService.js';
import {
  convertImageToSticker,
  convertVideoToSticker,
  extractVideoAudioOpus
} from './stickerConverter.js';
import { sendNativeSoundSticker } from './soundSticker.js';

const COMMAND_REGEX = /^\/(sa|s)(?:\.(.*))?$/i;
const DUPLICATE_COMMAND_WINDOW_MS = 10_000;
const MAX_RECENT_COMMAND_FINGERPRINTS = 1000;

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
    '*2. Fitur Chatbot AI:*',
    '• `/ai <pertanyaan>` — Tanya AI (otomatis fallback ke backup jika kuota habis)',
    '• `/ai.gemini <pertanyaan>` — Gunakan provider spesifik (model auto)',
    '• `/ai.gemini neon <pertanyaan>` — Pilih model spesifik dari provider',
    '• Provider: `gemini`, `gpt`, `claude`, `deepseek`, `grok`, `kimi`, `openrouter`',
    '',
    `Default Pack: *${defaultPackName}* | Author: *Mezuu.dev*`,
    '_Catatan: Di grup, wajib tag nomor bot sebelum `/` (contoh: `@bot /s` atau `@bot /ai halo`)._'
  ].join('\n');
}

function buildAiGuide() {
  const configured = getConfiguredAiProviders();
  const activeText = configured.length
    ? configured.map((p) => `• \`${p.id}\` (${p.defaultModel}, ${p.keyCount} key)`).join('\n')
    : '• _Belum ada API key AI yang dikonfigurasi di backend._';

  return [
    '*Panduan Fitur AI Chatbot (Effort: Low)*',
    '',
    '• `/ai <pertanyaan>` — Auto provider + backup fallback',
    '• `/ai.gemini <pertanyaan>` — Provider spesifik (model terbaru)',
    '• `/ai.gemini <model> <pertanyaan>` — Pilih model spesifik:',
    '  - Gemini: `hydrogen`, `neon`, `argon`, `carbon`, `flash`, `pro`, `lite`',
    '  - GPT: `astra`, `sol`, `terra`, `luna`, `pro`, `flash`',
    '  - Claude: `fable`, `opus`, `sonnet`, `haiku`',
    '  - DeepSeek: `flash`, `pro`, `v4`, `r1`',
    '  - Grok: `4.7`, `4.5`, `4.3`, `4.20`, `mini`, `fast`',
    '  - Kimi: `pro`, `highspeed`, `k3`, `k2`',
    '• `/ai.<provider>:<model-eksak> <pertanyaan>` — Pakai ID model eksak',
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
  aiMemory
}) {
  const { tmpDir, defaultPackName } = config;
  const guideText = buildUsageGuide(defaultPackName);

  function trackBoundedId(set, id, max = 500) {
    if (!id) return;
    if (set.size >= max) {
      const first = set.values().next().value;
      set.delete(first);
    }
    set.add(id);
  }

  function isRecentDuplicate(fingerprint, receivedAt) {
    const now = Date.now();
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

  async function sendTextAndTrack(jid, text, quoted) {
    const sent = await sock.sendMessage(jid, { text }, quoted ? { quoted } : undefined);
    trackBoundedId(sentMessageIds, sent?.key?.id, 500);
    return sent;
  }

  return async function handleIncomingMessage(msg) {
    const receivedAt = Date.now();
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
    const commandText = extractCommandText(rawText, normalized, jid, sock.user);

    // Ignore private chats without "/" and group chats without "@bot /..."
    if (!commandText) {
      return;
    }

    const policy = typeof getPolicy === 'function' ? await getPolicy() : null;
    if (policy && policy.allowed === false) {
      log(`Perintah diabaikan karena status token: ${policy.reason}`, 'warn');
      return;
    }

    const dailyQuota = policy?.permissions?.dailyQuota;
    const usedToday = policy?.usage?.todayCount || 0;
    const isQuotaReached = Boolean(dailyQuota && usedToday >= dailyQuota);

    // Handle /ai and /ai.<provider> [model] <prompt>
    const aiParsed = parseAiCommand(commandText);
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

      const contextInfo = extractContextInfo(normalized);
      const quotedNormalized = contextInfo?.quotedMessage
        ? extractMessageContent(contextInfo.quotedMessage)
        : null;
      const quotedText = quotedNormalized ? extractTextOrCaption(quotedNormalized) : '';

      const finalPrompt = aiParsed.prompt && quotedText
        ? `Konteks pesan yang dibalas:\n"${quotedText}"\n\nPermintaan:\n${aiParsed.prompt}`
        : aiParsed.prompt || quotedText;

      if (!finalPrompt) {
        await sendTextAndTrack(jid, buildAiGuide(), msg);
        return;
      }

      if (!aiParsed.provider && /^reset$/i.test(finalPrompt)) {
        await aiMemory?.clearChat(jid);
        await sendTextAndTrack(jid, 'Konteks percakapan AI untuk chat ini telah di-reset.', msg);
        log(`Konteks percakapan AI di-reset untuk ${jid}.`, 'info');
        return;
      }

      const sender = msg.key?.participant || jid;
      const aiFingerprint = createHash('sha256')
        .update(`${jid}\0${sender}\0ai\0${aiParsed.provider || 'auto'}\0${aiParsed.model || 'auto'}\0${finalPrompt}`)
        .digest('hex');

      if (isRecentDuplicate(aiFingerprint, receivedAt)) {
        log(`Duplikat /ai dalam 10 detik diabaikan dari ${jid}.`, 'warn');
        return;
      }

      try {
        log(
          `Memproses /ai (provider: ${aiParsed.provider || 'auto'}, model: ${aiParsed.model || 'auto'}) untuk ${jid}...`,
          'info'
        );
        await sock.sendPresenceUpdate?.('composing', jid).catch(() => {});
        const ctx = aiMemory ? await aiMemory.getContext(jid) : { history: [], summary: '' };
        const result = await generateAiReply({
          prompt: finalPrompt,
          history: ctx.history,
          summary: ctx.summary,
          requestedProvider: aiParsed.provider,
          requestedModel: aiParsed.model,
          log
        });

        const footer = result.requestedUnconfigured
          ? `\n\n_Info: API key ${result.requestedProvider} belum diisi di .env server -> dialihkan ke ${result.providerLabel} (${result.model})_`
          : result.usedFallback
            ? `\n\n_Backup AI: ${result.providerLabel} (${result.model})_`
            : '';
        await sendTextAndTrack(jid, `${result.text}${footer}`, msg);
        await aiMemory?.recordExchange(jid, finalPrompt, result.text, {
          provider: result.provider,
          model: result.model
        });
        await onCommandExecuted?.();
        log(
          `Balasan AI terkirim ke ${jid} via ${result.provider} (${result.model})${result.usedFallback ? ' [fallback]' : ''}`,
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
