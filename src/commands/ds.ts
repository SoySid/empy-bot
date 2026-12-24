import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Command, CommandContext } from "./types.js";
import { extractTargetUrl, fetchMediaResultBuffer } from "./download.js";
import {
  downloadUniversalMedia,
  downloadYouTubeVideo,
  isSafePublicUrl,
} from "../services/media.service.js";
import {
  createSticker,
  createAnimatedStickerFromFile,
} from "../services/sticker.service.js";
import {
  AUDIO_STICKER_MAX_DURATION_SEC,
  AUDIO_STICKER_MAX_SOURCE_BYTES,
  AudioStickerError,
  PrivateMediaQueueFullError,
  extractAudioStickerFromFile,
  runHeavyMediaTask,
  sendAudioSticker,
} from "../services/audio-sticker.service.js";
import { modifyBalance } from "../services/economy.service.js";
import { ECONOMY_CONFIG } from "../config/economy.config.js";

const TEMP_DIR = path.resolve(process.cwd(), "temp");

async function executeDownloadSticker(ctx: CommandContext, withAudio: boolean): Promise<void> {
  const { sock, msg, remoteJid, cleanText, senderProfile, skipBalanceCharge } = ctx;
  const cmdName = withAudio ? "!dsa" : "!ds";
  const url = extractTargetUrl(ctx);
  const query = cleanText.trim();
  const target = url || query;

  if (!target) {
    const extra = withAudio
      ? ` (hasta ${AUDIO_STICKER_MAX_DURATION_SEC} segundos con sonido)`
      : " (imagen o video animado)";
    await sock.sendMessage(
      remoteJid,
      {
        text:
          `⚠️ *Modo de uso:*\n` +
          `• \`${cmdName} <enlace o búsqueda>\`${extra}\n` +
          `• O respondé a un mensaje con enlace de YouTube, TikTok, Instagram, Twitter/X o Facebook escribiendo \`${cmdName}\`.`,
      },
      { quoted: msg as any }
    );
    return;
  }

  if (url && !isSafePublicUrl(url)) {
    await sock.sendMessage(
      remoteJid,
      { text: "❌ El enlace proporcionado no está permitido por razones de seguridad." },
      { quoted: msg as any }
    );
    return;
  }

  const senderJid = senderProfile?.jid || msg.key?.participant || msg.key?.remoteJid || "";
  if (!skipBalanceCharge) {
    const balanceCheck = await modifyBalance(senderJid, -ECONOMY_CONFIG.COST_STICKER);

    if (!balanceCheck.success) {
      const label = withAudio ? "sticker con sonido desde enlace" : "sticker desde enlace";
      await sock.sendMessage(
        remoteJid,
        {
          text: `💸 *Fondos insuficientes:* Crear un ${label} cuesta *$${ECONOMY_CONFIG.COST_STICKER}* fichas (tu saldo: *$${balanceCheck.oldBalance}*).\n\n¡Tirá \`!laburar\` o consultá tu \`!diario\` para juntar fondos!`,
        },
        { quoted: msg as any }
      );
      return;
    }
  }

  let refunded = false;
  const refundNotice = skipBalanceCharge ? "" : " Se te reembolsaron las fichas.";
  const refund = async () => {
    if (!skipBalanceCharge && !refunded) {
      refunded = true;
      await modifyBalance(senderJid, ECONOMY_CONFIG.COST_STICKER);
    }
  };

  const react = async (emoji: string) => {
    if (msg.key) {
      await sock.sendMessage(remoteJid, { react: { text: emoji, key: msg.key } }).catch(() => {});
    }
  };

  const runTask = async () => {
    await react("⏳");

    const mediaResult = url
      ? await downloadUniversalMedia(url)
      : await downloadYouTubeVideo(query);

    if (!mediaResult || (!mediaResult.url && !mediaResult.buffer)) {
      await refund();
      await react("⚠️");
      await sock.sendMessage(
        remoteJid,
        {
          text:
            `${mediaResult?.errorNotice || "❌ No pude descargar el contenido. Asegurate de que la publicación sea pública y provenga de YouTube, Facebook, Twitter/X, TikTok o Instagram."}` +
            " Se te reembolsaron las fichas.",
        },
        { quoted: msg as any }
      );
      return;
    }

    if (mediaResult.type === "audio") {
      await refund();
      await react("⚠️");
      await sock.sendMessage(
        remoteJid,
        {
          text: `⚠️ Ese enlace solo devolvió audio y no tiene imagen ni video para hacer un sticker. Se te reembolsaron las fichas.`,
        },
        { quoted: msg as any }
      );
      return;
    }

    if (withAudio && mediaResult.type !== "video") {
      await refund();
      await react("⚠️");
      await sock.sendMessage(
        remoteJid,
        {
          text: "⚠️ Ese enlace no es un video, así que no tiene pista de audio. Usá `!ds` para convertirlo en sticker estático. Se te reembolsaron las fichas.",
        },
        { quoted: msg as any }
      );
      return;
    }

    const buffer = await fetchMediaResultBuffer(mediaResult);
    if (buffer.length > AUDIO_STICKER_MAX_SOURCE_BYTES) {
      throw new AudioStickerError("VIDEO_TOO_LARGE", "El archivo supera el límite de 50 MB.");
    }

    if (mediaResult.type === "image") {
      const stickerBuffer = await createSticker(buffer);
      await sock.sendMessage(
        remoteJid,
        { sticker: stickerBuffer },
        { quoted: msg as any }
      );
      await react("✅");
      return;
    }

    await fs.promises.mkdir(TEMP_DIR, { recursive: true });
    const tempPrefix = withAudio ? "dsa" : "ds";
    const tempInputPath = path.join(
      TEMP_DIR,
      `${tempPrefix}_dl_${crypto.randomBytes(6).toString("hex")}.mp4`
    );

    try {
      await fs.promises.writeFile(tempInputPath, buffer);

      if (withAudio) {
        const prepared = await extractAudioStickerFromFile(tempInputPath);
        await sendAudioSticker(sock, remoteJid, prepared, msg);
      } else {
        const stickerBuffer = await createAnimatedStickerFromFile(tempInputPath);
        await sock.sendMessage(
          remoteJid,
          { sticker: stickerBuffer, isAnimated: true },
          { quoted: msg as any }
        );
      }

      await react("✅");
    } finally {
      await fs.promises.unlink(tempInputPath).catch(() => {});
    }
  };

  try {
    await runHeavyMediaTask(runTask);
  } catch (error) {
    await refund();
    await react("⚠️");

    if (error instanceof PrivateMediaQueueFullError) {
      await sock.sendMessage(
        remoteJid,
        { text: `⏳ ${error.message}${refundNotice}` },
        { quoted: msg as any }
      );
      return;
    }

    if (error instanceof AudioStickerError) {
      const userMessage =
        withAudio && error.code === "NO_AUDIO_TRACK"
          ? `⚠️ Ese video no tiene pista de audio. Usá \`!ds\` si querés el sticker animado sin sonido.${refundNotice}`
          : `⚠️ ${error.message}${refundNotice}`;
      await sock.sendMessage(remoteJid, { text: userMessage }, { quoted: msg as any });
      return;
    }

    console.error(`[${cmdName.toUpperCase()} Command] Error:`, error);
    await sock.sendMessage(
      remoteJid,
      {
        text: `❌ Falló la descarga o conversión a sticker${withAudio ? " con sonido" : ""}.${refundNotice}`,
      },
      { quoted: msg as any }
    );
  }
}

export const dsCommand: Command = {
  name: "ds",
  aliases: ["dlsticker", "descargarsticker"],
  description: "Descarga una imagen o video de un enlace y lo convierte directo en sticker.",
  execute: async (ctx: CommandContext) => executeDownloadSticker(ctx, false),
};

export const dsaCommand: Command = {
  name: "dsa",
  aliases: ["dlstickeraudio", "dlsoundsticker", "descargarstickeraudio"],
  description: "Descarga un video de un enlace y lo convierte directo en sticker con sonido.",
  execute: async (ctx: CommandContext) => executeDownloadSticker(ctx, true),
};
