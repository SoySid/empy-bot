import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  WASocket,
  generateMessageIDV2,
  prepareWAMessageMedia,
  proto,
} from "@whiskeysockets/baileys";
import { FFMPEG_PATH, getAnimatedWebpEncoder } from "../config/ffmpeg.js";

const execFileAsync = promisify(execFile);

export const STICKER_MAX_DURATION_SEC = 10;
export const STICKER_EFFECTIVE_MAX_SEC = 9.8;
export const AUDIO_STICKER_MAX_DURATION_SEC = STICKER_MAX_DURATION_SEC;
export const AUDIO_STICKER_MAX_SOURCE_BYTES = 50 * 1024 * 1024;
export const AUDIO_STICKER_MIME = "audio/ogg; codecs=opus";

export const MAX_STICKER_WEBP_BYTES = 500 * 1024;
export const MAX_ANIMATED_STICKER_WEBP_BYTES = 950 * 1024;
export const STICKER_MAX_FPS = 60;
const MAX_AUDIO_BYTES = 60 * 1024;
const MIN_AUDIO_DURATION_SEC = 0.25;
const TEMP_DIR = path.resolve(process.cwd(), "temp");
const DEFAULT_EMOJI = "🔊";
const PROXY_TRIGGER_DURATION_SEC = 11;
const PROXY_TRIGGER_BYTES = 4 * 1024 * 1024;
const WEBP_TOTAL_BUDGET_MS = 90_000;

const MAX_HEAVY_CONCURRENT_JOBS = 1;
const MAX_HEAVY_QUEUED_JOBS = 6;
let activeHeavyJobs = 0;
const heavyJobWaiters: Array<() => void> = [];

export class PrivateMediaQueueFullError extends Error {
  constructor() {
    super("Hay varios pedidos multimedia en cola. Probá de nuevo en unos segundos.");
    this.name = "PrivateMediaQueueFullError";
  }
}

/**
 * Serializa tareas FFmpeg pesadas (máx. 1 a la vez, fila acotada)
 * para evitar picos de CPU/RAM en Render Free Tier (512 MB).
 */
export async function runHeavyMediaTask<T>(task: () => Promise<T>): Promise<T> {
  if (activeHeavyJobs >= MAX_HEAVY_CONCURRENT_JOBS) {
    if (heavyJobWaiters.length >= MAX_HEAVY_QUEUED_JOBS) {
      throw new PrivateMediaQueueFullError();
    }
    await new Promise<void>((resolve) => {
      heavyJobWaiters.push(resolve);
    });
  }

  activeHeavyJobs++;
  try {
    return await task();
  } finally {
    activeHeavyJobs--;
    const next = heavyJobWaiters.shift();
    if (next) next();
  }
}

export const runPrivateMediaTask = runHeavyMediaTask;

/**
 * Convierte el campo `fileLength` de Baileys (number, string, bigint o protobuf Long) a bytes numéricos seguros.
 */
export function parseMediaByteLength(raw: unknown): number {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : 0;
  if (typeof raw === "bigint") return raw > 0n ? Number(raw) : 0;
  if (typeof raw === "string") {
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  if (raw && typeof raw === "object" && typeof (raw as { toNumber?: () => number }).toNumber === "function") {
    const parsed = (raw as { toNumber: () => number }).toNumber();
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

/**
 * Escribe un stream multimedia directamente a disco con límite estricto de bytes,
 * evitando duplicar archivos grandes en RAM.
 */
export async function streamToTempFile(
  stream: AsyncIterable<Uint8Array | Buffer>,
  destPath: string,
  maxBytes = AUDIO_STICKER_MAX_SOURCE_BYTES
): Promise<number> {
  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
  const fh = await fs.promises.open(destPath, "w");
  let totalBytes = 0;

  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        throw new AudioStickerError(
          "VIDEO_TOO_LARGE",
          `El video supera el límite de ${Math.round(maxBytes / (1024 * 1024))} MB.`
        );
      }
      if (buf.length > 0) {
        await fh.write(buf);
      }
    }
  } catch (err) {
    await fh.close().catch(() => {});
    await fs.promises.unlink(destPath).catch(() => {});
    throw err;
  }

  await fh.close();
  return totalBytes;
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

async function runFfmpeg(args: string[], timeoutMs = 35_000): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(FFMPEG_PATH, ["-y", "-hide_banner", ...args], {
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
}

async function probeVideoMeta(filePath: string): Promise<{ durationSec: number | null; fps: number | null }> {
  try {
    await execFileAsync(FFMPEG_PATH, ["-hide_banner", "-i", filePath], {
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
  preset: WebpPreset,
  encoder: "libwebp_anim" | "libwebp"
): Promise<Buffer> {
  const { fps, quality, compressionLevel, renderSize } = preset;
  // Si el bitrate exige bajar detalle, re-escalamos a 512x512 completo en vez de rellenar con bordes transparentes.
  const vf =
    renderSize >= 512
      ? `fps=${fps},scale=512:512:force_original_aspect_ratio=increase:flags=lanczos,crop=512:512,format=yuv420p,setsar=1`
      : `fps=${fps},scale=${renderSize}:${renderSize}:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=${renderSize}:${renderSize},scale=512:512:flags=bilinear,format=yuv420p,setsar=1`;

  await runFfmpeg(
    [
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
      encoder,
      "-lossless",
      "0",
      "-preset",
      "default",
      "-compression_level",
      String(compressionLevel),
      "-q:v",
      String(quality),
      outputPath,
    ],
    60_000
  );
  return fs.promises.readFile(outputPath);
}

/**
 * Para videos largos o pesados, genera un clip proxy 512x512 de máx. 10s en una sola pasada
 * para evitar re-decodificar el archivo completo en cada intento de compresión WebP.
 */
async function prepareStickerProxyVideo(
  inputPath: string,
  proxyPath: string,
  durationSec: number,
  sourceDurationSec: number | null,
  sourceBytes: number,
  targetMaxFps: number
): Promise<string> {
  const needsProxy =
    (sourceDurationSec !== null && sourceDurationSec > PROXY_TRIGGER_DURATION_SEC) ||
    sourceBytes > PROXY_TRIGGER_BYTES;
  if (!needsProxy) {
    return inputPath;
  }

  try {
    const clipSec = Math.min(STICKER_MAX_DURATION_SEC, durationSec + 0.15);
    const proxyFps = Math.max(12, Math.min(STICKER_MAX_FPS, Math.round(targetMaxFps)));
    await runFfmpeg(
      [
        "-loglevel",
        "error",
        "-threads",
        "2",
        "-fflags",
        "+genpts",
        "-i",
        inputPath,
        "-t",
        clipSec.toFixed(3),
        "-vf",
        `fps=${proxyFps},scale=512:512:force_original_aspect_ratio=increase:flags=lanczos,crop=512:512,setsar=1`,
        "-an",
        "-sn",
        "-dn",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        proxyPath,
      ],
      40_000
    );
    const stat = await fs.promises.stat(proxyPath).catch(() => null);
    if (stat && stat.size > 0) {
      return proxyPath;
    }
  } catch (err: any) {
    console.warn("[AudioSticker] No se pudo generar proxy pre-recortado, usando fuente directa:", err?.message || err);
  }
  return inputPath;
}

function buildAnimatedWebpPresets(
  safeDuration: number,
  maxFps: number,
  maxBytes: number
): WebpPreset[] {
  const isHighBudget = maxBytes > 600 * 1024;
  const isHighFpsSource = maxFps >= 45;

  let basePresets: WebpPreset[];
  if (isHighFpsSource && safeDuration <= 3.5) {
    const startQ = safeDuration <= 2.2 ? (isHighBudget ? 65 : 50) : isHighBudget ? 52 : 38;
    basePresets = isHighBudget
      ? [
          { fps: 60, quality: startQ, compressionLevel: 1, renderSize: 512 },
          { fps: 60, quality: 42, compressionLevel: 1, renderSize: 512 },
          { fps: 50, quality: 38, compressionLevel: 1, renderSize: 512 },
          { fps: 45, quality: 32, compressionLevel: 1, renderSize: 448 },
          { fps: 30, quality: 36, compressionLevel: 1, renderSize: 512 },
          { fps: 30, quality: 24, compressionLevel: 1, renderSize: 384 },
        ]
      : [
          { fps: 60, quality: startQ, compressionLevel: 1, renderSize: 512 },
          { fps: 50, quality: 32, compressionLevel: 1, renderSize: 448 },
          { fps: 45, quality: 26, compressionLevel: 1, renderSize: 384 },
          { fps: 30, quality: 30, compressionLevel: 1, renderSize: 512 },
          { fps: 30, quality: 22, compressionLevel: 1, renderSize: 384 },
          { fps: 24, quality: 16, compressionLevel: 1, renderSize: 320 },
        ];
  } else if (safeDuration <= 5.5) {
    basePresets = isHighBudget
      ? [
          { fps: 30, quality: 65, compressionLevel: 1, renderSize: 512 },
          { fps: 30, quality: 45, compressionLevel: 1, renderSize: 512 },
          { fps: 30, quality: 30, compressionLevel: 1, renderSize: 384 },
          { fps: 24, quality: 24, compressionLevel: 1, renderSize: 384 },
          { fps: 24, quality: 18, compressionLevel: 1, renderSize: 320 },
          { fps: 20, quality: 14, compressionLevel: 1, renderSize: 256 },
        ]
      : [
          { fps: 30, quality: 50, compressionLevel: 1, renderSize: 512 },
          { fps: 30, quality: 34, compressionLevel: 1, renderSize: 512 },
          { fps: 30, quality: 22, compressionLevel: 1, renderSize: 384 },
          { fps: 24, quality: 18, compressionLevel: 1, renderSize: 320 },
          { fps: 24, quality: 12, compressionLevel: 1, renderSize: 256 },
          { fps: 20, quality: 10, compressionLevel: 1, renderSize: 224 },
        ];
  } else {
    basePresets = isHighBudget
      ? [
          { fps: 30, quality: 38, compressionLevel: 1, renderSize: 512 },
          { fps: 24, quality: 24, compressionLevel: 1, renderSize: 384 },
          { fps: 20, quality: 16, compressionLevel: 1, renderSize: 256 },
          { fps: 18, quality: 12, compressionLevel: 1, renderSize: 224 },
          { fps: 16, quality: 8, compressionLevel: 1, renderSize: 192 },
          { fps: 15, quality: 5, compressionLevel: 2, renderSize: 160 },
        ]
      : [
          { fps: 20, quality: 10, compressionLevel: 1, renderSize: 256 },
          { fps: 18, quality: 8, compressionLevel: 1, renderSize: 224 },
          { fps: 16, quality: 6, compressionLevel: 1, renderSize: 192 },
          { fps: 15, quality: 4, compressionLevel: 1, renderSize: 160 },
          { fps: 15, quality: 3, compressionLevel: 2, renderSize: 144 },
          { fps: 14, quality: 2, compressionLevel: 2, renderSize: 128 },
        ];
  }

  const fallbackPresets: WebpPreset[] = [
    { fps: 15, quality: 4, compressionLevel: 2, renderSize: 160 },
    { fps: 12, quality: 3, compressionLevel: 2, renderSize: 144 },
    { fps: 10, quality: 3, compressionLevel: 2, renderSize: 144 },
    { fps: 8, quality: 2, compressionLevel: 3, renderSize: 128 },
    { fps: 5, quality: 1, compressionLevel: 4, renderSize: 128 },
  ];

  const resolved: WebpPreset[] = [];
  const seen = new Set<string>();
  for (const p of [...basePresets, ...fallbackPresets]) {
    const clampedFps = Math.min(p.fps, maxFps);
    const key = `${clampedFps}:${p.quality}:${p.renderSize}:${p.compressionLevel}`;
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push({ ...p, fps: clampedFps });
  }
  return resolved;
}

/**
 * Codifica un WebP animado 512x512 con chunk EXIF garantizando peso <= maxBytes,
 * priorizando la mayor fluidez posible (hasta 60 fps con libwebp_anim) según duración y FPS origen.
 */
export async function encodeBoundedAnimatedWebp(
  inputPath: string,
  outputPath: string,
  durationSec: number,
  exifMeta?: StickerExifMeta,
  sourceMeta?: { durationSec?: number | null; fps?: number | null; fileSizeBytes?: number },
  maxBytes = MAX_STICKER_WEBP_BYTES
): Promise<Buffer> {
  const safeDuration = Math.max(0.5, Math.min(STICKER_EFFECTIVE_MAX_SEC, durationSec));
  const probed = sourceMeta?.fps !== undefined && sourceMeta?.durationSec !== undefined
    ? { durationSec: sourceMeta.durationSec, fps: sourceMeta.fps }
    : await probeVideoMeta(inputPath);
  const sourceFps = probed.fps;
  const maxFps =
    sourceFps && Number.isFinite(sourceFps)
      ? Math.min(STICKER_MAX_FPS, Math.max(12, Math.round(sourceFps)))
      : 30;
  const targetProxyFps = safeDuration <= 3.5 ? maxFps : Math.min(30, maxFps);

  const sourceBytes =
    sourceMeta?.fileSizeBytes ??
    (await fs.promises.stat(inputPath).then((s) => s.size).catch(() => 0));
  const proxyPath = `${outputPath}.proxy.mp4`;
  const effectiveInput = await prepareStickerProxyVideo(
    inputPath,
    proxyPath,
    safeDuration,
    probed.durationSec,
    sourceBytes,
    targetProxyFps
  );

  const encoder = await getAnimatedWebpEncoder();
  const resolvedPresets = buildAnimatedWebpPresets(safeDuration, maxFps, maxBytes);

  const packName = exifMeta?.packName ?? "Empy-Bot";
  const publisher = exifMeta?.publisher ?? "Empy Sound";
  const emojis = exifMeta?.emojis ?? [DEFAULT_EMOJI];

  let lastSize = 0;
  const startedAt = Date.now();

  try {
    for (let i = 0; i < resolvedPresets.length; i++) {
      const preset = resolvedPresets[i];
      const rawWebp = await encodeAnimatedWebp(effectiveInput, outputPath, safeDuration, preset, encoder);
      const withExif = injectWebpExif(rawWebp, packName, publisher, emojis);
      lastSize = withExif.length;
      if (withExif.length <= maxBytes) {
        console.log(
          `[AudioSticker] WebP listo (${encoder}): ${(withExif.length / 1024).toFixed(1)}KB/${Math.round(maxBytes / 1024)}KB @ ${preset.fps}fps (q=${preset.quality}, src=${preset.renderSize}px)`
        );
        return withExif;
      }

      if (Date.now() - startedAt > WEBP_TOTAL_BUDGET_MS && i < resolvedPresets.length - 1) {
        const nextSafeIndex = Math.max(i, resolvedPresets.length - 5);
        if (nextSafeIndex > i) {
          i = nextSafeIndex - 1;
        }
        continue;
      }

      const lastIndex = resolvedPresets.length - 1;
      const ratio = withExif.length / maxBytes;
      if (ratio > 2.5 && i + 3 < lastIndex) {
        i += 2;
      } else if (ratio > 1.8 && i + 2 < lastIndex) {
        i += 1;
      }
    }
  } finally {
    if (effectiveInput !== inputPath) {
      await fs.promises.unlink(proxyPath).catch(() => {});
    }
  }

  throw new AudioStickerError(
    "WEBP_TOO_LARGE",
    `El sticker animado superó el límite de ${Math.round(maxBytes / 1024)} KB de WhatsApp (${Math.round(lastSize / 1024)} KB). Probá con un video con menos movimiento.`
  );
}

async function encodeOggOpus(
  inputPath: string,
  outputPath: string,
  durationSec: number,
  bitrate: string
): Promise<Buffer> {
  const safeDur = durationSec.toFixed(3);
  try {
    await runFfmpeg([
      "-loglevel",
      "error",
      "-fflags",
      "+genpts",
      "-i",
      inputPath,
      "-t",
      safeDur,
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
      `atrim=0:${safeDur},asetpts=PTS-STARTPTS,aresample=48000:async=1:first_pts=0,aformat=channel_layouts=mono`,
      "-c:a",
      "libopus",
      "-b:a",
      bitrate,
      "-vbr",
      "constrained",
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

async function encodeBoundedOggOpus(
  inputPath: string,
  outputPath: string,
  durationSec: number
): Promise<Buffer> {
  const bitrates =
    durationSec > 6
      ? ["24k", "16k", "12k", "8k"]
      : ["32k", "24k", "16k", "12k", "8k"];

  for (const bitrate of bitrates) {
    const candidate = await encodeOggOpus(inputPath, outputPath, durationSec, bitrate);
    if (candidate.length <= MAX_AUDIO_BYTES) {
      return candidate;
    }
  }

  throw new AudioStickerError(
    "AUDIO_TOO_LARGE",
    "El audio resultó demasiado pesado para WhatsApp."
  );
}

export async function extractAudioStickerFromFile(
  inputPath: string,
  hintSeconds?: number
): Promise<PreparedAudioSticker> {
  const stat = await fs.promises.stat(inputPath);
  if (stat.size > AUDIO_STICKER_MAX_SOURCE_BYTES) {
    throw new AudioStickerError(
      "VIDEO_TOO_LARGE",
      "El video supera el límite de 50 MB."
    );
  }

  await fs.promises.mkdir(TEMP_DIR, { recursive: true });
  const tempId = crypto.randomBytes(6).toString("hex");
  const webpPath = path.join(TEMP_DIR, `sa_${tempId}_out.webp`);
  const oggPath = path.join(TEMP_DIR, `sa_${tempId}_out.ogg`);

  const cleanup = async () => {
    for (const file of [webpPath, oggPath]) {
      try {
        if (fs.existsSync(file)) await fs.promises.unlink(file);
      } catch {}
    }
  };

  try {
    const probedMeta = await probeVideoMeta(inputPath);
    const rawDuration = probedMeta.durationSec ?? hintSeconds ?? STICKER_EFFECTIVE_MAX_SEC;
    const targetDuration = Math.max(
      0.5,
      Math.min(STICKER_EFFECTIVE_MAX_SEC, rawDuration)
    );

    let audioBuffer = await encodeBoundedOggOpus(inputPath, oggPath, targetDuration);

    let probedAudioSec = await probeDurationSeconds(oggPath);
    if (!probedAudioSec || probedAudioSec < MIN_AUDIO_DURATION_SEC) {
      throw new AudioStickerError(
        "NO_AUDIO_TRACK",
        "El video no tiene una pista de audio reproducible."
      );
    }

    // Si por padding de Opus el archivo final supera 10.0s, re-recortar con margen de seguridad y validar <= 60 KB
    if (probedAudioSec > STICKER_MAX_DURATION_SEC) {
      const tighterSec = Math.min(targetDuration, 9.5);
      audioBuffer = await encodeBoundedOggOpus(inputPath, oggPath, tighterSec);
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
    const webpWithExif = await encodeBoundedAnimatedWebp(
      inputPath,
      webpPath,
      visualDuration,
      undefined,
      {
        durationSec: probedMeta.durationSec,
        fps: probedMeta.fps,
        fileSizeBytes: stat.size,
      }
    );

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

export async function extractAudioStickerFromVideo(
  videoBuffer: Buffer,
  hintSeconds?: number
): Promise<PreparedAudioSticker> {
  if (videoBuffer.length > AUDIO_STICKER_MAX_SOURCE_BYTES) {
    throw new AudioStickerError(
      "VIDEO_TOO_LARGE",
      "El video supera el límite de 50 MB."
    );
  }

  await fs.promises.mkdir(TEMP_DIR, { recursive: true });
  const tempId = crypto.randomBytes(6).toString("hex");
  const inputPath = path.join(TEMP_DIR, `sa_${tempId}_in.mp4`);

  try {
    await fs.promises.writeFile(inputPath, videoBuffer);
    return await extractAudioStickerFromFile(inputPath, hintSeconds);
  } finally {
    await fs.promises.unlink(inputPath).catch(() => {});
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
