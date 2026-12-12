import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import ffmpegInstaller from "@ffmpeg-installer/ffmpeg";
import {
  WASocket,
  generateMessageIDV2,
  prepareWAMessageMedia,
  proto,
} from "@whiskeysockets/baileys";

const execFileAsync = promisify(execFile);

export const STICKER_MAX_DURATION_SEC = 10;
export const STICKER_EFFECTIVE_MAX_SEC = 9.8;
export const AUDIO_STICKER_MAX_DURATION_SEC = STICKER_MAX_DURATION_SEC;
export const AUDIO_STICKER_MAX_SOURCE_BYTES = 20 * 1024 * 1024;
export const AUDIO_STICKER_MIME = "audio/ogg; codecs=opus";

export const MAX_STICKER_WEBP_BYTES = 500 * 1024;
const MAX_AUDIO_BYTES = 60 * 1024;
const MIN_AUDIO_DURATION_SEC = 0.25;
const TEMP_DIR = path.resolve(process.cwd(), "temp");
const DEFAULT_EMOJI = "🔊";

const MAX_PRIVATE_CONCURRENT_JOBS = 1;
const MAX_PRIVATE_QUEUED_JOBS = 6;
let activePrivateJobs = 0;
const privateJobWaiters: Array<() => void> = [];

export class PrivateMediaQueueFullError extends Error {
  constructor() {
    super("Hay varios pedidos en cola en privado. Probá de nuevo en unos segundos.");
    this.name = "PrivateMediaQueueFullError";
  }
}

/**
 * Serializa tareas multimedia en chats privados (máx. 1 a la vez, fila acotada)
 * para evitar picos de CPU/RAM en Render que afecten al grupo principal.
 */
export async function runPrivateMediaTask<T>(task: () => Promise<T>): Promise<T> {
  if (activePrivateJobs >= MAX_PRIVATE_CONCURRENT_JOBS) {
    if (privateJobWaiters.length >= MAX_PRIVATE_QUEUED_JOBS) {
      throw new PrivateMediaQueueFullError();
    }
    await new Promise<void>((resolve) => {
      privateJobWaiters.push(resolve);
    });
  }

  activePrivateJobs++;
  try {
    return await task();
  } finally {
    activePrivateJobs--;
    const next = privateJobWaiters.shift();
    if (next) next();
  }
}

/**
 * Desempaqueta wrappers comunes de WhatsApp (mensajes temporales, documentos con caption, editados)
 * para acceder al contenido multimedia real tanto en mensajes directos como citados.
 */
export function unwrapMediaMessage(raw: any, depth = 0): any {
  if (!raw || typeof raw !== "object" || depth > 4) return raw;
  const inner =
    raw.ephemeralMessage?.message ||
    raw.documentWithCaptionMessage?.message ||
    raw.editedMessage?.message;
  if (inner && inner !== raw) {
    return unwrapMediaMessage(inner, depth + 1);
  }
  return raw;
}

export type AudioStickerErrorCode =
  | "NO_AUDIO_TRACK"
  | "VIDEO_TOO_LARGE"
  | "AUDIO_TOO_LARGE"
  | "WEBP_TOO_LARGE"
  | "PROCESSING_FAILED";

export class AudioStickerError extends Error {
  constructor(
    public readonly code: AudioStickerErrorCode,
    message: string
  ) {
    super(message);
    this.name = "AudioStickerError";
  }
}

export interface PreparedAudioSticker {
  webpBuffer: Buffer;
  audioBuffer: Buffer;
  seconds: number;
}

interface AudioStickerAttachment {
  audioMessage: proto.Message.IAudioMessage;
  emoji: string;
}

const pendingAudioBySticker = new WeakMap<object, AudioStickerAttachment>();
let encoderPatchInstalled = false;

/**
 * Parchea proto.Message.encode en runtime para emitir el envelope nativo de WhatsApp:
 *   Message.134 (FutureProofMessage) -> 1 (Message) -> 26 (StickerMessage + 24:0 + 25:emoji + 26:AudioMessage)
 * manteniendo el stickerMessage en el objeto JS para que Baileys marque mediatype="sticker".
 */
export function installAudioStickerEncoderPatch(): void {
  if (encoderPatchInstalled) return;
  encoderPatchInstalled = true;

  const originalEncode = proto.Message.encode.bind(proto.Message);

  proto.Message.encode = function patchedMessageEncode(
    message: proto.IMessage,
    writer?: any
  ) {
    const stickerRef = message?.stickerMessage;
    const attachment =
      stickerRef && typeof stickerRef === "object"
        ? pendingAudioBySticker.get(stickerRef)
        : undefined;

    if (!attachment || !stickerRef) {
      return originalEncode(message, writer);
    }

    const rest: Record<string, unknown> = {};
    for (const key of Object.keys(message)) {
      if (key !== "stickerMessage") {
        rest[key] = (message as Record<string, unknown>)[key];
      }
    }

    const w = originalEncode(rest as proto.IMessage, writer);

    // field 134 (wireType 2) = 1074 -> FutureProofMessage
    const fpmWriter = w.uint32((134 << 3) | 2).fork();
    // field 1 (wireType 2) = 10 -> FutureProofMessage.message
    const innerMsgWriter = fpmWriter.uint32((1 << 3) | 2).fork();
    // field 26 (wireType 2) = 210 -> Message.stickerMessage
    const stickerWriter = innerMsgWriter.uint32((26 << 3) | 2).fork();

    proto.Message.StickerMessage.encode(stickerRef, stickerWriter);
    // StickerMessage.premium = 24 (varint 0)
    stickerWriter.uint32((24 << 3) | 0).int32(0);
    // StickerMessage.emojis = 25 (string UTF-8)
    if (attachment.emoji) {
      stickerWriter.uint32((25 << 3) | 2).string(attachment.emoji);
    }
    // StickerMessage.audioMessage = 26 (AudioMessage)
    proto.Message.AudioMessage.encode(
      attachment.audioMessage,
      stickerWriter.uint32((26 << 3) | 2).fork()
    ).ldelim();

    stickerWriter.ldelim();
    innerMsgWriter.ldelim();
    fpmWriter.ldelim();

    return w;
  } as typeof proto.Message.encode;
}

export function attachAudioToStickerMessage(
  stickerMessage: proto.Message.IStickerMessage,
  audioMessage: proto.Message.IAudioMessage,
  emoji = DEFAULT_EMOJI
): void {
  installAudioStickerEncoderPatch();
  pendingAudioBySticker.set(stickerMessage, { audioMessage, emoji });
}

function buildWhatsAppExif(packName: string, publisher: string, emojis: string[]): Buffer {
  const payload = Buffer.from(
    JSON.stringify({
      "sticker-pack-id": "com.empybot.soundstickers",
      "sticker-pack-name": packName,
      "sticker-pack-publisher": publisher,
      emojis,
    }),
    "utf8"
  );

  const tiffHeader = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  tiffHeader.writeUInt32LE(payload.length, 14);
  return Buffer.concat([tiffHeader, payload]);
}

export function injectWebpExif(
  webp: Buffer,
  packName = "Empy-Bot",
  publisher = "Empy Sound",
  emojis: string[] = [DEFAULT_EMOJI]
): Buffer {
  if (
    webp.length < 12 ||
    webp.toString("ascii", 0, 4) !== "RIFF" ||
    webp.toString("ascii", 8, 12) !== "WEBP"
  ) {
    return webp;
  }

  const chunks: Buffer[] = [];
  let offset = 12;
  let vp8xIndex = -1;

  while (offset + 8 <= webp.length) {
    const fourCC = webp.toString("ascii", offset, offset + 4);
    const size = webp.readUInt32LE(offset + 4);
    const paddedEnd = Math.min(webp.length, offset + 8 + size + (size & 1));

    if (fourCC !== "EXIF") {
      if (fourCC === "VP8X") {
        vp8xIndex = chunks.length;
      }
      chunks.push(Buffer.from(webp.subarray(offset, paddedEnd)));
    }
    offset = paddedEnd;
  }

  if (vp8xIndex === -1) {
    const vp8x = Buffer.alloc(18);
    vp8x.write("VP8X", 0, 4, "ascii");
    vp8x.writeUInt32LE(10, 4);
    vp8x[8] = 0x08;
    vp8x.writeUIntLE(511, 12, 3);
    vp8x.writeUIntLE(511, 15, 3);
    chunks.unshift(vp8x);
  } else {
    chunks[vp8xIndex][8] |= 0x08;
  }

  const exifData = buildWhatsAppExif(packName, publisher, emojis);
  const exifHeader = Buffer.alloc(8);
  exifHeader.write("EXIF", 0, 4, "ascii");
  exifHeader.writeUInt32LE(exifData.length, 4);
  const padding = exifData.length & 1 ? Buffer.from([0]) : Buffer.alloc(0);
  chunks.push(Buffer.concat([exifHeader, exifData, padding]));

  const body = Buffer.concat(chunks);
  const riffHeader = Buffer.alloc(12);
  riffHeader.write("RIFF", 0, 4, "ascii");
  riffHeader.writeUInt32LE(4 + body.length, 4);
  riffHeader.write("WEBP", 8, 4, "ascii");
  return Buffer.concat([riffHeader, body]);
}

async function runFfmpeg(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(ffmpegInstaller.path, ["-y", "-hide_banner", ...args], {
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

async function probeVideoMeta(filePath: string): Promise<{ durationSec: number | null; fps: number | null }> {
  try {
    await execFileAsync(ffmpegInstaller.path, ["-hide_banner", "-i", filePath], {
      windowsHide: true,
      timeout: 15_000,
    });
  } catch (err: any) {
    const stderr = String(err?.stderr || "");
    let durationSec: number | null = null;
    const durMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (durMatch) {
      const hours = Number(durMatch[1]);
      const minutes = Number(durMatch[2]);
      const secs = Number(durMatch[3]);
      const total = hours * 3600 + minutes * 60 + secs;
      if (Number.isFinite(total) && total > 0) {
        durationSec = total;
      }
    }

    let fps: number | null = null;
    const videoLine = stderr
      .split(/\r?\n/)
      .find((line) => /Stream\s+#\d+:\d+.*Video:/i.test(line));
    if (videoLine) {
      const fpsMatch =
        videoLine.match(/,\s*(\d+(?:\.\d+)?)\s*fps\b/i) ||
        videoLine.match(/,\s*(\d+(?:\.\d+)?)\s*tbr\b/i);
      if (fpsMatch) {
        const parsedFps = Number(fpsMatch[1]);
        if (Number.isFinite(parsedFps) && parsedFps > 0) {
          fps = parsedFps;
        }
      }
    }

    return { durationSec, fps };
  }
  return { durationSec: null, fps: null };
}

export async function probeDurationSeconds(filePath: string): Promise<number | null> {
  const meta = await probeVideoMeta(filePath);
  return meta.durationSec;
}

export interface StickerExifMeta {
  packName?: string;
  publisher?: string;
  emojis?: string[];
}

interface WebpPreset {
  fps: number;
  quality: number;
  compressionLevel: number;
  renderSize: number;
}

async function encodeAnimatedWebp(
  inputPath: string,
  outputPath: string,
  durationSec: number,
  preset: WebpPreset
): Promise<Buffer> {
  const { fps, quality, compressionLevel, renderSize } = preset;
  // Si el bitrate exige bajar detalle, re-escalamos a 512x512 completo en vez de rellenar con bordes transparentes.
  const vf =
    renderSize >= 512
      ? `fps=${fps},scale=512:512:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=512:512,format=yuv420p,setsar=1`
      : `fps=${fps},scale=${renderSize}:${renderSize}:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=${renderSize}:${renderSize},scale=512:512:flags=bilinear,format=yuv420p,setsar=1`;

  await runFfmpeg([
    "-loglevel",
    "error",
    "-threads",
    "2",
    "-fflags",
    "+genpts",
    "-i",
    inputPath,
    "-t",
    durationSec.toFixed(3),
    "-vf",
    vf,
    "-loop",
    "0",
    "-an",
    "-sn",
    "-dn",
    "-map_metadata",
    "-1",
    "-vcodec",
    "libwebp",
    "-compression_level",
    String(compressionLevel),
    "-q:v",
    String(quality),
    outputPath,
  ]);
  return fs.promises.readFile(outputPath);
}

/**
 * Codifica un WebP animado 512x512 con chunk EXIF garantizando peso <= 500 KB,
 * priorizando la mayor fluidez posible (hasta 30 fps) según duración y FPS origen.
 */
export async function encodeBoundedAnimatedWebp(
  inputPath: string,
  outputPath: string,
  durationSec: number,
  exifMeta?: StickerExifMeta
): Promise<Buffer> {
  const safeDuration = Math.max(0.5, Math.min(STICKER_EFFECTIVE_MAX_SEC, durationSec));
  const { fps: sourceFps } = await probeVideoMeta(inputPath);
  const maxFps =
    sourceFps && Number.isFinite(sourceFps)
      ? Math.min(30, Math.max(12, Math.round(sourceFps)))
      : 30;

  const basePresets: WebpPreset[] =
    safeDuration <= 4
      ? [
          { fps: 30, quality: 32, compressionLevel: 1, renderSize: 512 },
          { fps: 30, quality: 20, compressionLevel: 1, renderSize: 384 },
          { fps: 24, quality: 20, compressionLevel: 1, renderSize: 384 },
          { fps: 24, quality: 14, compressionLevel: 1, renderSize: 320 },
          { fps: 18, quality: 12, compressionLevel: 2, renderSize: 256 },
          { fps: 12, quality: 8, compressionLevel: 2, renderSize: 256 },
        ]
      : safeDuration <= 7
      ? [
          { fps: 24, quality: 24, compressionLevel: 1, renderSize: 512 },
          { fps: 24, quality: 16, compressionLevel: 1, renderSize: 384 },
          { fps: 20, quality: 14, compressionLevel: 1, renderSize: 320 },
          { fps: 18, quality: 12, compressionLevel: 2, renderSize: 256 },
          { fps: 14, quality: 10, compressionLevel: 2, renderSize: 256 },
          { fps: 10, quality: 8, compressionLevel: 2, renderSize: 256 },
        ]
      : [
          { fps: 20, quality: 18, compressionLevel: 1, renderSize: 384 },
          { fps: 18, quality: 14, compressionLevel: 1, renderSize: 320 },
          { fps: 16, quality: 12, compressionLevel: 2, renderSize: 256 },
          { fps: 14, quality: 10, compressionLevel: 2, renderSize: 256 },
          { fps: 10, quality: 8, compressionLevel: 2, renderSize: 256 },
          { fps: 8, quality: 6, compressionLevel: 2, renderSize: 256 },
        ];

  const fallbackPresets: WebpPreset[] = [
    { fps: 8, quality: 5, compressionLevel: 3, renderSize: 192 },
    { fps: 6, quality: 4, compressionLevel: 4, renderSize: 160 },
    { fps: 5, quality: 2, compressionLevel: 4, renderSize: 128 },
    { fps: 4, quality: 1, compressionLevel: 4, renderSize: 128 },
  ];

  const resolvedPresets: WebpPreset[] = [];
  const seenPreset = new Set<string>();
  for (const p of [...basePresets, ...fallbackPresets]) {
    const clampedFps = Math.min(p.fps, maxFps);
    const key = `${clampedFps}:${p.quality}:${p.renderSize}:${p.compressionLevel}`;
    if (seenPreset.has(key)) continue;
    seenPreset.add(key);
    resolvedPresets.push({ ...p, fps: clampedFps });
  }

  const packName = exifMeta?.packName ?? "Empy-Bot";
  const publisher = exifMeta?.publisher ?? "Empy Sound";
  const emojis = exifMeta?.emojis ?? [DEFAULT_EMOJI];

  let lastSize = 0;
  for (let i = 0; i < resolvedPresets.length; i++) {
    const preset = resolvedPresets[i];
    const rawWebp = await encodeAnimatedWebp(inputPath, outputPath, safeDuration, preset);
    const withExif = injectWebpExif(rawWebp, packName, publisher, emojis);
    lastSize = withExif.length;
    if (withExif.length <= MAX_STICKER_WEBP_BYTES) {
      console.log(
        `[AudioSticker] WebP listo: ${(withExif.length / 1024).toFixed(1)}KB @ ${preset.fps}fps (q=${preset.quality}, src=${preset.renderSize}px)`
      );
      return withExif;
    }
    if (withExif.length > MAX_STICKER_WEBP_BYTES * 1.9 && i + 2 < resolvedPresets.length) {
      i++;
    }
  }

  throw new AudioStickerError(
    "WEBP_TOO_LARGE",
    `El sticker animado superó el límite de 500 KB de WhatsApp (${Math.round(lastSize / 1024)} KB). Probá con un video con menos movimiento.`
  );
}

async function encodeOggOpus(
  inputPath: string,
  outputPath: string,
  durationSec: number,
  bitrate: string
): Promise<Buffer> {
  try {
    await runFfmpeg([
      "-loglevel",
      "error",
      "-fflags",
      "+genpts",
      "-i",
      inputPath,
      "-t",
      durationSec.toFixed(3),
      "-vn",
      "-sn",
      "-dn",
      "-map",
      "0:a:0",
      "-map_metadata",
      "-1",
      "-map_chapters",
      "-1",
      "-af",
      "aresample=48000:async=1:first_pts=0,aformat=channel_layouts=mono",
      "-c:a",
      "libopus",
      "-b:a",
      bitrate,
      "-vbr",
      "on",
      "-compression_level",
      "10",
      "-frame_duration",
      "20",
      "-application",
      "audio",
      "-avoid_negative_ts",
      "make_zero",
      "-f",
      "ogg",
      outputPath,
    ]);
  } catch (err: any) {
    const stderr = String(err?.stderr || err?.message || "");
    if (
      /matches no streams/i.test(stderr) ||
      /does not contain any stream/i.test(stderr) ||
      /Invalid argument/i.test(stderr)
    ) {
      throw new AudioStickerError(
        "NO_AUDIO_TRACK",
        "El video no tiene pista de audio."
      );
    }
    throw err;
  }

  const buf = await fs.promises.readFile(outputPath);
  if (buf.length === 0) {
    throw new AudioStickerError("NO_AUDIO_TRACK", "El video no tiene pista de audio.");
  }
  return buf;
}

export async function extractAudioStickerFromVideo(
  videoBuffer: Buffer,
  hintSeconds?: number
): Promise<PreparedAudioSticker> {
  if (videoBuffer.length > AUDIO_STICKER_MAX_SOURCE_BYTES) {
    throw new AudioStickerError(
      "VIDEO_TOO_LARGE",
      "El video supera el límite de 20 MB."
    );
  }

  await fs.promises.mkdir(TEMP_DIR, { recursive: true });
  const tempId = crypto.randomBytes(6).toString("hex");
  const inputPath = path.join(TEMP_DIR, `sa_${tempId}_in.mp4`);
  const webpPath = path.join(TEMP_DIR, `sa_${tempId}_out.webp`);
  const oggPath = path.join(TEMP_DIR, `sa_${tempId}_out.ogg`);

  const cleanup = async () => {
    for (const file of [inputPath, webpPath, oggPath]) {
      try {
        if (fs.existsSync(file)) await fs.promises.unlink(file);
      } catch {}
    }
  };

  try {
    await fs.promises.writeFile(inputPath, videoBuffer);

    const probedSource = await probeDurationSeconds(inputPath);
    const rawDuration = probedSource ?? hintSeconds ?? STICKER_EFFECTIVE_MAX_SEC;
    const targetDuration = Math.max(
      0.5,
      Math.min(STICKER_EFFECTIVE_MAX_SEC, rawDuration)
    );

    // Escala de bitrates pensada para mantenerse debajo de 60 KB (1 chunk sin depender de streamingSidecar)
    const bitrates = ["32k", "24k", "16k"];
    let audioBuffer: Buffer | null = null;
    for (const bitrate of bitrates) {
      const candidate = await encodeOggOpus(inputPath, oggPath, targetDuration, bitrate);
      if (candidate.length <= MAX_AUDIO_BYTES) {
        audioBuffer = candidate;
        break;
      }
    }

    if (!audioBuffer) {
      throw new AudioStickerError(
        "AUDIO_TOO_LARGE",
        "El audio resultó demasiado pesado para WhatsApp."
      );
    }

    let probedAudioSec = await probeDurationSeconds(oggPath);
    if (!probedAudioSec || probedAudioSec < MIN_AUDIO_DURATION_SEC) {
      throw new AudioStickerError(
        "NO_AUDIO_TRACK",
        "El video no tiene una pista de audio reproducible."
      );
    }

    // Si por padding de Opus el archivo final supera 10.0s, re-recortar con margen de seguridad
    if (probedAudioSec > STICKER_MAX_DURATION_SEC) {
      const tighterSec = Math.min(targetDuration, 9.5);
      audioBuffer = await encodeOggOpus(inputPath, oggPath, tighterSec, "24k");
      probedAudioSec = await probeDurationSeconds(oggPath);
      if (!probedAudioSec || probedAudioSec < MIN_AUDIO_DURATION_SEC) {
        throw new AudioStickerError(
          "NO_AUDIO_TRACK",
          "El video no tiene una pista de audio reproducible."
        );
      }
    }

    const visualDuration = Math.max(
      0.5,
      Math.min(targetDuration, probedAudioSec, STICKER_EFFECTIVE_MAX_SEC)
    );
    const webpWithExif = await encodeBoundedAnimatedWebp(inputPath, webpPath, visualDuration);

    const clampedSeconds = Math.max(
      1,
      Math.min(STICKER_MAX_DURATION_SEC, Math.round(probedAudioSec))
    );

    return {
      webpBuffer: webpWithExif,
      audioBuffer,
      seconds: clampedSeconds,
    };
  } finally {
    await cleanup();
  }
}

export async function sendAudioSticker(
  sock: WASocket,
  remoteJid: string,
  payload: PreparedAudioSticker,
  quoted?: proto.IWebMessageInfo
): Promise<string> {
  installAudioStickerEncoderPatch();

  console.log(
    `[AudioSticker] Enviando sticker con audio: WebP=${(payload.webpBuffer.length / 1024).toFixed(1)}KB, OGG=${(payload.audioBuffer.length / 1024).toFixed(1)}KB, dur=${payload.seconds}s`
  );

  const upload = sock.waUploadToServer;
  const [prepSticker, prepAudio] = await Promise.all([
    prepareWAMessageMedia({ sticker: payload.webpBuffer }, { upload }),
    prepareWAMessageMedia(
      {
        audio: payload.audioBuffer,
        mimetype: AUDIO_STICKER_MIME,
        ptt: false,
        seconds: payload.seconds,
      } as any,
      { upload }
    ),
  ]);

  const stickerMessage = prepSticker.stickerMessage;
  const audioMessage = prepAudio.audioMessage;

  if (!stickerMessage || !audioMessage) {
    throw new AudioStickerError(
      "PROCESSING_FAILED",
      "No se pudieron subir los recursos multimedia a WhatsApp."
    );
  }

  stickerMessage.mimetype = "image/webp";
  stickerMessage.isAnimated = true;
  stickerMessage.width = 512;
  stickerMessage.height = 512;

  audioMessage.mimetype = AUDIO_STICKER_MIME;
  audioMessage.ptt = false;
  audioMessage.seconds = payload.seconds;

  if (quoted?.key?.id) {
    stickerMessage.contextInfo = {
      stanzaId: quoted.key.id,
      participant: quoted.key.participant || undefined,
      quotedMessage: quoted.message || undefined,
    };
  }

  attachAudioToStickerMessage(stickerMessage, audioMessage, DEFAULT_EMOJI);

  const outerMessage = proto.Message.create({
    stickerMessage,
    messageContextInfo: {
      messageSecret: crypto.randomBytes(32),
    },
  });

  const messageId = generateMessageIDV2(sock.user?.id);
  await sock.relayMessage(remoteJid, outerMessage, { messageId });
  return messageId;
}
