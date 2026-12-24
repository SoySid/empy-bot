import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Command, CommandContext } from "./types.js";
import { downloadContentFromMessage } from "@whiskeysockets/baileys";
import { createSticker, createAnimatedStickerFromFile, animatedStickerToVideo } from "../services/sticker.service.js";
import {
  AUDIO_STICKER_MAX_SOURCE_BYTES,
  AudioStickerError,
  PrivateMediaQueueFullError,
  parseMediaByteLength,
  runHeavyMediaTask,
  streamToTempFile,
  unwrapMediaMessage,
} from "../services/audio-sticker.service.js";
import { modifyBalance } from "../services/economy.service.js";
import { ECONOMY_CONFIG } from "../config/economy.config.js";
import { streamToBuffer } from "../services/media.service.js";
import sharp from "sharp";

function isViewOnce(rawMsg: any): boolean {
  if (!rawMsg) return false;

  if (
    rawMsg.viewOnceMessage ||
    rawMsg.viewOnceMessageV2 ||
    rawMsg.viewOnceMessageV2Extension
  ) {
    return true;
  }

  if (
    rawMsg.viewOnce === true ||
    rawMsg.imageMessage?.viewOnce === true ||
    rawMsg.videoMessage?.viewOnce === true ||
    rawMsg.audioMessage?.viewOnce === true
  ) {
    return true;
  }

  const inner =
    rawMsg.message ||
    rawMsg.viewOnceMessage?.message ||
    rawMsg.viewOnceMessageV2?.message ||
    rawMsg.viewOnceMessageV2Extension?.message ||
    rawMsg.imageMessage ||
    rawMsg.videoMessage ||
    rawMsg.audioMessage ||
    rawMsg.extendedTextMessage?.contextInfo?.quotedMessage;

  if (inner && inner !== rawMsg) {
    return isViewOnce(inner);
  }

  return false;
}

export const sCommand: Command = {
  name: "s",
  aliases: ["pegatina", "toimg", "img", "togif", "gif"],
  description: "Comando universal para multimedia: crea stickers o los convierte a foto/gif.",
  execute: async ({ sock, msg, remoteJid, quotedMsg, contextInfo, senderProfile, skipBalanceCharge }: CommandContext) => {

    const isDirectViewOnce = isViewOnce(msg) || isViewOnce(msg.message);
    const isQuotedViewOnce = isViewOnce(contextInfo?.quotedMessage) || isViewOnce(quotedMsg);

    if (isDirectViewOnce || isQuotedViewOnce) {
      await sock.sendMessage(
        remoteJid,
        { text: "⚠️ No hago stickers de fotos o videos de una sola vez por privacidad." },
        { quoted: msg as any }
      );
      return;
    }

    const unwrappedDirect = unwrapMediaMessage(msg.message);
    const unwrappedQuoted = unwrapMediaMessage(quotedMsg);

    const targetSticker = unwrappedQuoted?.stickerMessage || unwrappedDirect?.stickerMessage;
    const imageMsg = unwrappedDirect?.imageMessage || unwrappedQuoted?.imageMessage;
    const videoMsg = unwrappedDirect?.videoMessage || unwrappedQuoted?.videoMessage;

    if (imageMsg?.viewOnce === true || videoMsg?.viewOnce === true) {
      await sock.sendMessage(
        remoteJid,
        { text: "⚠️ No hago stickers de fotos o videos de una sola vez por privacidad." },
        { quoted: msg as any }
      );
      return;
    }

    if (!targetSticker && !imageMsg && !videoMsg) {
      await sock.sendMessage(
        remoteJid,
        { text: "⚠️ Respondé a una foto, video o sticker con `!s`." },
        { quoted: msg as any }
      );
      return;
    }

    const mediaFileLength = parseMediaByteLength(
      videoMsg?.fileLength || imageMsg?.fileLength || targetSticker?.fileLength
    );
    if (mediaFileLength > AUDIO_STICKER_MAX_SOURCE_BYTES) {
      await sock.sendMessage(
        remoteJid,
        { text: "⚠️ El archivo es demasiado pesado (máximo 50 MB)." },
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
            text: `💸 *Fondos insuficientes:* El servicio de stickers cuesta *$${ECONOMY_CONFIG.COST_STICKER}* fichas (tu saldo: *$${balanceCheck.oldBalance}*).\n\n¡Tirá \`!laburar\` o consultá tu \`!diario\` para juntar fondos!`,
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

      // CASO 1: Es un sticker -> Convertir a imagen o gif
      if (targetSticker) {
        const isAnimated = Boolean(targetSticker.isAnimated);
        const stream = await (downloadContentFromMessage as any)(targetSticker, "sticker");
        const stickerBuffer = await streamToBuffer(stream, AUDIO_STICKER_MAX_SOURCE_BYTES);

        if (isAnimated) {
          const videoBuffer = await animatedStickerToVideo(stickerBuffer);
          await sock.sendMessage(
            remoteJid,
            { video: videoBuffer, gifPlayback: true, caption: "Acá tenés el gif." },
            { quoted: msg as any }
          );
        } else {
          const imageBuffer = await sharp(stickerBuffer).png().toBuffer();
          await sock.sendMessage(
            remoteJid,
            { image: imageBuffer, caption: "Acá tenés la imagen." },
            { quoted: msg as any }
          );
        }

        if (msg.key) {
          await sock.sendMessage(remoteJid, { react: { text: "✅", key: msg.key } });
        }
        return;
      }

      // CASO 2: Es un video -> Convertir a sticker animado (recorta hasta los primeros 10s)
      if (videoMsg) {
        const sourceSeconds = Number(videoMsg.seconds || 0);
        const tempInputPath = path.join(
          path.resolve(process.cwd(), "temp"),
          `s_dl_${crypto.randomBytes(6).toString("hex")}.mp4`
        );
        try {
          const stream = await (downloadContentFromMessage as any)(videoMsg, "video");
          await streamToTempFile(stream, tempInputPath, AUDIO_STICKER_MAX_SOURCE_BYTES);
          const stickerBuffer = await createAnimatedStickerFromFile(
            tempInputPath,
            sourceSeconds > 0 ? sourceSeconds : undefined
          );

          await sock.sendMessage(
            remoteJid,
            { sticker: stickerBuffer, isAnimated: true },
            { quoted: msg as any }
          );
        } finally {
          await fs.promises.unlink(tempInputPath).catch(() => {});
        }
      }
      // CASO 3: Es una imagen -> Convertir a sticker estático
      else if (imageMsg) {
        const stream = await (downloadContentFromMessage as any)(imageMsg, "image");
        const mediaBuffer = await streamToBuffer(stream, AUDIO_STICKER_MAX_SOURCE_BYTES);
        const stickerBuffer = await createSticker(mediaBuffer);

        await sock.sendMessage(
          remoteJid,
          { sticker: stickerBuffer },
          { quoted: msg as any }
        );
      }

      if (msg.key) {
        await sock.sendMessage(remoteJid, { react: { text: "✅", key: msg.key } });
      }
    };

    try {
      await runHeavyMediaTask(runTask);
    } catch (error) {
      const refundNotice = skipBalanceCharge ? "" : " Se te reembolsaron las fichas.";
      if (!skipBalanceCharge) {
        await modifyBalance(senderJid, ECONOMY_CONFIG.COST_STICKER);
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
        await sock.sendMessage(
          remoteJid,
          { text: `⚠️ ${error.message}${refundNotice}` },
          { quoted: msg as any }
        );
        return;
      }
      console.error("[Sticker Command] Error:", error);
      await sock.sendMessage(
        remoteJid,
        { text: `❌ Falló el procesamiento del multimedia.${refundNotice}` },
        { quoted: msg as any }
      );
    }
  },
};
