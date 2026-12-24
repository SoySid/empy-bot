import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Command, CommandContext } from "./types.js";
import { downloadContentFromMessage } from "@whiskeysockets/baileys";
import {
  AUDIO_STICKER_MAX_DURATION_SEC,
  AUDIO_STICKER_MAX_SOURCE_BYTES,
  AudioStickerError,
  PrivateMediaQueueFullError,
  extractAudioStickerFromFile,
  parseMediaByteLength,
  runHeavyMediaTask,
  sendAudioSticker,
  streamToTempFile,
  unwrapMediaMessage,
} from "../services/audio-sticker.service.js";
import { modifyBalance } from "../services/economy.service.js";
import { ECONOMY_CONFIG } from "../config/economy.config.js";

function isViewOnce(rawMsg: any): boolean {
  if (!rawMsg) return false;

  if (
    rawMsg.viewOnceMessage ||
    rawMsg.viewOnceMessageV2 ||
    rawMsg.viewOnceMessageV2Extension
  ) {
    return true;
  }

  if (rawMsg.viewOnce === true || rawMsg.videoMessage?.viewOnce === true) {
    return true;
  }

  const inner =
    rawMsg.message ||
    rawMsg.viewOnceMessage?.message ||
    rawMsg.viewOnceMessageV2?.message ||
    rawMsg.viewOnceMessageV2Extension?.message ||
    rawMsg.videoMessage ||
    rawMsg.extendedTextMessage?.contextInfo?.quotedMessage;

  if (inner && inner !== rawMsg) {
    return isViewOnce(inner);
  }

  return false;
}

export const saCommand: Command = {
  name: "sa",
  aliases: ["stickeraudio", "audiosticker"],
  description: "Crea un sticker con sonido nativo de WhatsApp a partir de un video.",
  execute: async ({ sock, msg, remoteJid, quotedMsg, contextInfo, senderProfile, skipBalanceCharge }: CommandContext) => {
    const isDirectViewOnce = isViewOnce(msg) || isViewOnce(msg.message);
    const isQuotedViewOnce = isViewOnce(contextInfo?.quotedMessage) || isViewOnce(quotedMsg);

    if (isDirectViewOnce || isQuotedViewOnce) {
      await sock.sendMessage(
        remoteJid,
        { text: "⚠️ No hago stickers de videos de una sola vez por privacidad." },
        { quoted: msg as any }
      );
      return;
    }

    const unwrappedDirect = unwrapMediaMessage(msg.message);
    const unwrappedQuoted = unwrapMediaMessage(quotedMsg);
    const videoMsg = unwrappedDirect?.videoMessage || unwrappedQuoted?.videoMessage;
    if (!videoMsg) {
      await sock.sendMessage(
        remoteJid,
        {
          text: `⚠️ Respondé a un video o mandá uno con \`!sa\` para crear un sticker con sonido (se toman hasta ${AUDIO_STICKER_MAX_DURATION_SEC} segundos).`,
        },
        { quoted: msg as any }
      );
      return;
    }

    if (videoMsg.viewOnce === true) {
      await sock.sendMessage(
        remoteJid,
        { text: "⚠️ No hago stickers de videos de una sola vez por privacidad." },
        { quoted: msg as any }
      );
      return;
    }

    const sourceSeconds = Number(videoMsg.seconds || 0);
    const sourceLength = parseMediaByteLength(videoMsg.fileLength);
    if (sourceLength > AUDIO_STICKER_MAX_SOURCE_BYTES) {
      await sock.sendMessage(
        remoteJid,
        { text: "⚠️ El video es demasiado pesado (máximo 50 MB)." },
        { quoted: msg as any }
      );
      return;
    }

    const senderJid = senderProfile?.jid || msg.key?.participant || msg.key?.remoteJid || "";
    if (!skipBalanceCharge) {
      const balanceCheck = await modifyBalance(senderJid, -ECONOMY_CONFIG.COST_STICKER);

      if (!balanceCheck.success) {
        await sock.sendMessage(
          remoteJid,
          {
            text: `💸 *Fondos insuficientes:* Crear un sticker con sonido cuesta *$${ECONOMY_CONFIG.COST_STICKER}* fichas (tu saldo: *$${balanceCheck.oldBalance}*).\n\n¡Tirá \`!laburar\` o consultá tu \`!diario\` para juntar fondos!`,
          },
          { quoted: msg as any }
        );
        return;
      }
    }

    const runTask = async () => {
      if (msg.key) {
        await sock.sendMessage(remoteJid, { react: { text: "⏳", key: msg.key } });
      }

      const tempInputPath = path.join(
        path.resolve(process.cwd(), "temp"),
        `sa_dl_${crypto.randomBytes(6).toString("hex")}.mp4`
      );

      try {
        const stream = await downloadContentFromMessage(videoMsg, "video");
        await streamToTempFile(stream, tempInputPath, AUDIO_STICKER_MAX_SOURCE_BYTES);

        const prepared = await extractAudioStickerFromFile(
          tempInputPath,
          sourceSeconds > 0 ? sourceSeconds : undefined
        );

        await sendAudioSticker(sock, remoteJid, prepared, msg);

        if (msg.key) {
          await sock.sendMessage(remoteJid, { react: { text: "✅", key: msg.key } });
        }
      } finally {
        await fs.promises.unlink(tempInputPath).catch(() => {});
      }
    };

    try {
      await runHeavyMediaTask(runTask);
    } catch (error) {
      const refundNotice = skipBalanceCharge ? "" : " Se te reembolsaron las fichas.";
      if (!skipBalanceCharge) {
        await modifyBalance(senderJid, ECONOMY_CONFIG.COST_STICKER);
      }

      if (msg.key) {
        await sock.sendMessage(remoteJid, { react: { text: "⚠️", key: msg.key } });
      }

      if (error instanceof PrivateMediaQueueFullError) {
        await sock.sendMessage(
          remoteJid,
          { text: `⏳ ${error.message}${refundNotice}` },
          { quoted: msg as any }
        );
        return;
      }

      if (error instanceof AudioStickerError) {
        console.warn(
          `[SA Command] AudioStickerError (${error.code}, dur=${sourceSeconds}s, bytes=${sourceLength}): ${error.message}`
        );
        const userMessage =
          error.code === "NO_AUDIO_TRACK"
            ? `⚠️ Ese video no tiene pista de audio. Usá \`!s\` si querés un sticker animado sin sonido.${refundNotice}`
            : `⚠️ ${error.message}${refundNotice}`;

        await sock.sendMessage(remoteJid, { text: userMessage }, { quoted: msg as any });
        return;
      }

      console.error("[SA Command] Error:", error);
      await sock.sendMessage(
        remoteJid,
        { text: `❌ No pude generar el sticker con sonido.${refundNotice}` },
        { quoted: msg as any }
      );
    }
  },
};
