import { Command, CommandContext } from "./types.js";
import {
  downloadUniversalMedia,
  downloadYouTubeVideo,
  downloadYouTubeAudio,
  MediaDownloadResult,
  isSafePublicUrl,
} from "../services/media.service.js";
import { compressHeavyVideoIfNeeded } from "../services/video-compress.service.js";
import axios from "axios";

const URL_REGEX = /(https?:\/\/[^\s]+)/gi;
const BARE_MEDIA_DOMAIN_REGEX =
  /\b((?:www\.|m\.)?(?:instagram\.com|instagr\.am|tiktok\.com|vm\.tiktok\.com|vt\.tiktok\.com|youtu\.be|youtube\.com|music\.youtube\.com|x\.com|twitter\.com|facebook\.com|fb\.watch)\/[^\s]+)/i;

function cleanExtractedUrl(raw: string): string {
  return raw.trim().replace(/[>\]\)\.\,\;\"\'\?\¿\!\¡]+$/, "");
}

function matchUrlInText(text: string): string | null {
  if (!text) return null;
  const directMatch = text.match(URL_REGEX);
  if (directMatch && directMatch[0]) {
    return cleanExtractedUrl(directMatch[0]);
  }
  const bareMatch = text.match(BARE_MEDIA_DOMAIN_REGEX);
  if (bareMatch && bareMatch[1]) {
    return `https://${cleanExtractedUrl(bareMatch[1])}`;
  }
  return null;
}

function unwrapQuotedLayers(raw: any, depth = 0): any {
  if (!raw || typeof raw !== "object" || depth > 5) return raw;
  const inner =
    raw.ephemeralMessage?.message ||
    raw.viewOnceMessage?.message ||
    raw.viewOnceMessageV2?.message ||
    raw.viewOnceMessageV2Extension?.message ||
    raw.documentWithCaptionMessage?.message ||
    raw.editedMessage?.message ||
    raw.associatedChildMessage?.message ||
    raw.groupStatusMentionMessage?.message ||
    raw.futureProofMessage?.message;
  if (inner && inner !== raw) {
    return unwrapQuotedLayers(inner, depth + 1);
  }
  return raw;
}

export function extractTargetUrl(ctx: Pick<CommandContext, "cleanText" | "body" | "quotedMsg">): string | null {
  // 1. Si el usuario pasó un link en los argumentos o texto directo:
  const directUrl = matchUrlInText(`${ctx.cleanText || ""} ${ctx.body || ""}`);
  if (directUrl) {
    return directUrl;
  }

  // 2. Si el usuario está respondiendo/citando a un mensaje con link:
  const rawQuoted: any = ctx.quotedMsg;
  if (rawQuoted) {
    const unwrapQuoted = unwrapQuotedLayers(rawQuoted);

    const extText = unwrapQuoted?.extendedTextMessage;
    const candidates = [
      extText?.text,
      extText?.matchedText,
      extText?.canonicalUrl,
      extText?.description,
      extText?.title,
      unwrapQuoted?.conversation,
      unwrapQuoted?.imageMessage?.caption,
      unwrapQuoted?.videoMessage?.caption,
      unwrapQuoted?.documentMessage?.caption,
    ];

    for (const text of candidates) {
      if (typeof text === "string" && text) {
        const found = matchUrlInText(text);
        if (found) return found;
      }
    }
  }

  return null;
}

function detectAudioFormat(buffer: Buffer, mediaResult: MediaDownloadResult): { mimetype: string; ext: string } {
  if (mediaResult.mimetype && mediaResult.fileExt) {
    return { mimetype: mediaResult.mimetype, ext: mediaResult.fileExt };
  }
  if (buffer.length >= 12) {
    // MP4 / M4A container ('ftyp' at byte offset 4)
    if (buffer.subarray(4, 8).toString("ascii") === "ftyp") {
      return { mimetype: "audio/mp4", ext: "m4a" };
    }
    // Ogg Opus ('OggS')
    if (buffer.subarray(0, 4).toString("ascii") === "OggS") {
      return { mimetype: "audio/ogg; codecs=opus", ext: "ogg" };
    }
  }
  return { mimetype: "audio/mpeg", ext: "mp3" };
}

export async function fetchMediaResultBuffer(mediaResult: MediaDownloadResult): Promise<Buffer> {
  if (mediaResult.buffer) return mediaResult.buffer;
  if (!mediaResult.url) throw new Error("No se obtuvo contenido descargable.");
  if (!isSafePublicUrl(mediaResult.url)) throw new Error("Destino no permitido por directiva de seguridad.");

  const fileResponse = await axios.get(mediaResult.url, {
    responseType: "arraybuffer",
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    },
    timeout: 45000,
    maxContentLength: 50 * 1024 * 1024,
    maxBodyLength: 50 * 1024 * 1024,
    maxRedirects: 5,
    beforeRedirect: (options: any) => {
      const nextUrl = options.href || `${options.protocol}//${options.host}${options.path}`;
      if (!isSafePublicUrl(nextUrl)) {
        throw new Error("Redirección bloqueada por política de seguridad.");
      }
    },
  });

  return Buffer.from(fileResponse.data);
}

export const downloadCommand: Command = {
  name: "descargar",
  aliases: ["d", "dl", "download", "yt", "youtube", "tt", "tk", "tiktok", "x", "twitter", "fb", "facebook", "ig", "instagram"],
  description: "Descarga videos de YouTube, TikTok, Reels, Twitter/X o Facebook en alta calidad.",
  execute: async (ctx: CommandContext) => {
    const { sock, msg, remoteJid, cleanText } = ctx;
    const url = extractTargetUrl(ctx);
    const query = cleanText.trim();
    const target = url || query;

    if (!target) {
      await sock.sendMessage(
        remoteJid,
        {
          text:
            "⚠️ *Modo de uso:*\n• `!d <enlace>` o `!yt <enlace o búsqueda>`\n• `!mp3 <enlace o búsqueda>` (descarga el audio en MP3)\n• O responde a un mensaje con enlace de YouTube, Facebook, Twitter/X, Instagram o TikTok escribiendo `!d` o `!yt`.",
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

    try {
      if (msg.key) {
        await sock.sendMessage(remoteJid, { react: { text: "⏳", key: msg.key } });
      }

      const mediaResult = url
        ? await downloadUniversalMedia(url)
        : await downloadYouTubeVideo(query);

      if (!mediaResult || (!mediaResult.url && !mediaResult.buffer)) {
        await sock.sendMessage(
          remoteJid,
          {
            text:
              mediaResult?.errorNotice ||
              "❌ No pude descargar el contenido. Asegurate de que la publicación sea pública y provenga de YouTube, Facebook, Twitter/X, TikTok o Instagram.",
          },
          { quoted: msg as any }
        );
        return;
      }

      const buffer = await fetchMediaResultBuffer(mediaResult);

      if (mediaResult.type === "video") {
        const { buffer: finalVideoBuffer } = await compressHeavyVideoIfNeeded(buffer);
        await sock.sendMessage(
          remoteJid,
          {
            video: finalVideoBuffer,
            caption: mediaResult.caption || "Acá tenés el video",
            mimetype: "video/mp4",
          },
          { quoted: msg as any }
        );
      } else if (mediaResult.type === "audio") {
        const safeTitle = (mediaResult.title || mediaResult.caption || "audio")
          .replace(/[\\/:*?"<>|]/g, "")
          .slice(0, 80);
        const audioFmt = detectAudioFormat(buffer, mediaResult);
        await sock.sendMessage(
          remoteJid,
          {
            audio: buffer,
            mimetype: audioFmt.mimetype,
            ptt: false,
            fileName: `${safeTitle}.${audioFmt.ext}`,
          },
          { quoted: msg as any }
        );
      } else {
        await sock.sendMessage(
          remoteJid,
          {
            image: buffer,
            caption: mediaResult.caption || "Acá tenés la imagen",
            mimetype: "image/jpeg",
          },
          { quoted: msg as any }
        );
      }

      if (msg.key) {
        await sock.sendMessage(remoteJid, { react: { text: "✅", key: msg.key } });
      }
    } catch (error) {
      console.error("[Download Command] Error:", error);
      await sock.sendMessage(
        remoteJid,
        { text: "❌ El archivo es demasiado pesado o falló la descarga." },
        { quoted: msg as any }
      );
    }
  },
};

export const mp3Command: Command = {
  name: "mp3",
  aliases: ["ytaudio", "ytmp3", "musica"],
  description: "Descarga el audio MP3 de un video de YouTube.",
  execute: async (ctx: CommandContext) => {
    const { sock, msg, remoteJid, cleanText } = ctx;
    const url = extractTargetUrl(ctx);
    const query = cleanText.trim();
    const target = url || query;

    if (!target) {
      await sock.sendMessage(
        remoteJid,
        {
          text:
            "⚠️ *Modo de uso:*\n• `!mp3 https://youtube.com/...`\n• `!mp3 <nombre de canción o video>`\n• O respondé a un enlace o video de YouTube escribiendo `!mp3`.",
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

    try {
      if (msg.key) {
        await sock.sendMessage(remoteJid, { react: { text: "⏳", key: msg.key } });
      }

      const mediaResult = await downloadYouTubeAudio(target);

      if (!mediaResult || (!mediaResult.buffer && !mediaResult.url)) {
        await sock.sendMessage(
          remoteJid,
          {
            text:
              mediaResult?.errorNotice ||
              "❌ No pude descargar el audio de YouTube. Asegurate de que el video sea accesible.",
          },
          { quoted: msg as any }
        );
        return;
      }

      const buffer = await fetchMediaResultBuffer(mediaResult);

      const safeTitle = (mediaResult.title || mediaResult.caption || "audio")
        .replace(/[\\/:*?"<>|]/g, "")
        .slice(0, 80);
      const audioFmt = detectAudioFormat(buffer, mediaResult);

      await sock.sendMessage(
        remoteJid,
        {
          audio: buffer,
          mimetype: audioFmt.mimetype,
          ptt: false,
          fileName: `${safeTitle}.${audioFmt.ext}`,
        },
        { quoted: msg as any }
      );

      if (msg.key) {
        await sock.sendMessage(remoteJid, { react: { text: "✅", key: msg.key } });
      }
    } catch (error) {
      console.error("[MP3 Command] Error:", error);
      await sock.sendMessage(
        remoteJid,
        { text: "❌ El archivo es demasiado pesado o falló la conversión a MP3." },
        { quoted: msg as any }
      );
    }
  },
};
