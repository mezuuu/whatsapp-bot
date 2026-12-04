import { createHash } from 'crypto';
import { downloadMediaMessage, extractMessageContent, isJidGroup, jidDecode } from '@whiskeysockets/baileys';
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
    '*Panduan Penggunaan WhatsApp Sticker Bot*',
    '',
    'Kirim *Gambar* atau *Video* dengan caption berikut:',
    '• `/s` — Buat sticker gambar / sticker video (tanpa suara)',
    '• `/s.NamaSticker` — Buat sticker dengan nama pack kustom',
    '• `/sa` — Buat *Sound Sticker* (sticker video dengan audio)',
    '• `/sa.NamaSticker` — Buat *Sound Sticker* dengan nama pack kustom',
    '',
    `Default Pack: *${defaultPackName}*`,
    'Author Watermark: *Mezuu.dev*',
    '_Catatan: Di grup, wajib tag nomor bot sebelum `/` (contoh: `@bot /s`). Durasi video maks ~10 detik._'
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
  recentCommandFingerprints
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

    const match = commandText.match(COMMAND_REGEX);
    if (!match) {
      log(`Perintah tidak dikenal dari ${jid}: "${commandText}" -> kirim panduan`, 'info');
      await sendTextAndTrack(jid, guideText, msg);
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
        log(`Sticker gambar terkirim ke ${jid} (pack: "${packName}")`, 'success');
        return;
      }

      if (cmd === 's' && media.kind === 'video') {
        const stickerBuf = await convertVideoToSticker(mediaBuffer, packName, tmpDir);
        const sent = await sock.sendMessage(jid, { sticker: stickerBuf }, { quoted: msg });
        trackBoundedId(sentMessageIds, sent?.key?.id, 500);
        log(`Sticker video terkirim ke ${jid} (pack: "${packName}")`, 'success');
        return;
      }

      if (cmd === 'sa' && media.kind === 'video') {
        const [stickerBuf, audioData] = await Promise.all([
          convertVideoToSticker(mediaBuffer, packName, tmpDir),
          extractVideoAudioOpus(mediaBuffer, tmpDir)
        ]);

        if (!audioData) {
          const sent = await sock.sendMessage(jid, { sticker: stickerBuf }, { quoted: msg });
          trackBoundedId(sentMessageIds, sent?.key?.id, 500);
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
        log(`Native Sound Sticker (/sa) terkirim ke ${jid} (pack: "${packName}")`, 'success');
      }
    } catch (err) {
      log(`Gagal memproses sticker untuk ${jid}: ${err.message}`, 'error');
      await sendTextAndTrack(
        jid,
        'Maaf, gagal memproses media menjadi sticker. Pastikan file gambar/video valid dan berdurasi singkat (maks ~10 detik).',
        msg
      ).catch(() => {});
    }
  };
}
