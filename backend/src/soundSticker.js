import { prepareWAMessageMedia, proto } from '@whiskeysockets/baileys';

let isProtoPatched = false;

/**
 * Patches Baileys WAProto StickerMessage encoder/decoder so nested AudioMessage (field 26)
 * used by WhatsApp Native Sound Stickers is serialized and deserialized properly.
 */
export function patchStickerAudioProto() {
  if (isProtoPatched) return;

  const StickerMessage = proto.Message.StickerMessage;
  const AudioMessage = proto.Message.AudioMessage;

  const originalEncode = StickerMessage.encode.bind(StickerMessage);
  StickerMessage.encode = function patchedStickerEncode(message, writer) {
    const w = originalEncode(message, writer);
    if (message?.audioMessage != null && Object.prototype.hasOwnProperty.call(message, 'audioMessage')) {
      // Field 26, wire type 2 (length-delimited): (26 << 3) | 2 = 210
      AudioMessage.encode(message.audioMessage, w.uint32(210).fork()).ldelim();
    }
    return w;
  };

  isProtoPatched = true;
}

/**
 * Builds Baileys contextInfo for replying to/quoting an incoming WhatsApp message.
 * @param {import('@whiskeysockets/baileys').WAMessage} quotedMsg
 */
function buildQuoteContext(quotedMsg) {
  if (!quotedMsg?.key?.id) return undefined;
  return {
    stanzaId: quotedMsg.key.id,
    participant: quotedMsg.key.participant || quotedMsg.key.remoteJid,
    quotedMessage: quotedMsg.message
  };
}

/**
 * Uploads both the animated WebP sticker and Ogg Opus audio track, then relays
 * a Native WhatsApp Sound Sticker payload.
 * @param {ReturnType<import('@whiskeysockets/baileys').makeWASocket>} sock
 * @param {string} jid
 * @param {Buffer} stickerBuffer
 * @param {Buffer} audioBuffer
 * @param {number} audioSeconds
 * @param {import('@whiskeysockets/baileys').WAMessage} [quotedMsg]
 */
export async function sendNativeSoundSticker(sock, jid, stickerBuffer, audioBuffer, audioSeconds, quotedMsg) {
  patchStickerAudioProto();

  const [stickerMedia, audioMedia] = await Promise.all([
    prepareWAMessageMedia({ sticker: stickerBuffer }, { upload: sock.waUploadToServer }),
    prepareWAMessageMedia(
      { audio: audioBuffer, mimetype: 'audio/ogg; codecs=opus' },
      { upload: sock.waUploadToServer }
    )
  ]);

  const contextInfo = buildQuoteContext(quotedMsg);

  const payload = {
    stickerMessage: {
      ...stickerMedia.stickerMessage,
      isAnimated: true,
      audioMessage: {
        ...audioMedia.audioMessage,
        seconds: Math.max(1, Math.round(audioSeconds || 1)),
        ptt: false
      },
      ...(contextInfo ? { contextInfo } : {})
    }
  };

  const messageId = await sock.relayMessage(jid, payload, {});
  return messageId;
}
