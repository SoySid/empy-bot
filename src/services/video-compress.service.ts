import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { FFMPEG_PATH } from "../config/ffmpeg.js";
import { probeDurationSeconds, runHeavyMediaTask } from "./audio-sticker.service.js";

const execFileAsync = promisify(execFile);

export const VIDEO_COMPRESS_THRESHOLD_BYTES = 15 * 1024 * 1024;
export const VIDEO_COMPRESS_TARGET_BYTES = 12 * 1024 * 1024;
export const VIDEO_COMPRESS_TIMEOUT_MS = 75_000;
const MIN_SAVINGS_RATIO = 0.1;
const TEMP_DIR = path.resolve(process.cwd(), "temp");

export interface VideoCompressionResult {
  buffer: Buffer;
  compressed: boolean;
  originalBytes: number;
  finalBytes: number;
}

function computeCompressionProfile(durationSec: number, targetBytes: number) {
  const safeDuration = Math.max(1, durationSec);
  const audioKbps = safeDuration > 300 ? 64 : 96;
  const rawVideoKbps = Math.floor((targetBytes * 8) / (safeDuration * 1000)) - audioKbps;
  const videoKbps = Math.max(250, Math.min(1800, rawVideoKbps));
  const maxHeight = videoKbps >= 900 ? 720 : videoKbps >= 450 ? 480 : 360;
  return { audioKbps, videoKbps, maxHeight };
}

/**
 * Comprime en una sola pasada H.264 VBV los videos que superen el umbral configurado.
 * Si el archivo ya es liviano o falla la compresión, devuelve el buffer original sin lanzar error.
 */
export async function compressHeavyVideoIfNeeded(
  inputBuffer: Buffer,
  options?: { thresholdBytes?: number; targetBytes?: number }
): Promise<VideoCompressionResult> {
  const originalBytes = inputBuffer.length;
  const thresholdBytes = options?.thresholdBytes ?? VIDEO_COMPRESS_THRESHOLD_BYTES;
  const targetBytes = options?.targetBytes ?? VIDEO_COMPRESS_TARGET_BYTES;

  if (originalBytes <= thresholdBytes) {
    return { buffer: inputBuffer, compressed: false, originalBytes, finalBytes: originalBytes };
  }

  return runHeavyMediaTask(async () => {
    await fs.promises.mkdir(TEMP_DIR, { recursive: true });
    const id = crypto.randomBytes(6).toString("hex");
    const inputPath = path.join(TEMP_DIR, `vc_${id}_in.mp4`);
    const outputPath = path.join(TEMP_DIR, `vc_${id}_out.mp4`);

    try {
      await fs.promises.writeFile(inputPath, inputBuffer);

      const probedSec = await probeDurationSeconds(inputPath);
      if (!probedSec || !Number.isFinite(probedSec) || probedSec <= 0) {
        return { buffer: inputBuffer, compressed: false, originalBytes, finalBytes: originalBytes };
      }

      const { audioKbps, videoKbps, maxHeight } = computeCompressionProfile(probedSec, targetBytes);
      const bufsizeKbps = videoKbps * 2;

      await execFileAsync(
        FFMPEG_PATH,
        [
          "-y",
          "-nostdin",
          "-loglevel",
          "error",
          "-threads",
          "2",
          "-i",
          inputPath,
          "-vf",
          `scale=-2:'min(${maxHeight},ih)'`,
          "-c:v",
          "libx264",
          "-preset",
          "superfast",
          "-crf",
          "28",
          "-maxrate",
          `${videoKbps}k`,
          "-bufsize",
          `${bufsizeKbps}k`,
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          "-b:a",
          `${audioKbps}k`,
          "-movflags",
          "+faststart",
          "-map_metadata",
          "-1",
          outputPath,
        ],
        {
          windowsHide: true,
          timeout: VIDEO_COMPRESS_TIMEOUT_MS,
          maxBuffer: 4 * 1024 * 1024,
        }
      );

      const compressedBuffer = await fs.promises.readFile(outputPath);
      if (
        compressedBuffer.length > 0 &&
        compressedBuffer.length <= originalBytes * (1 - MIN_SAVINGS_RATIO)
      ) {
        const origMb = (originalBytes / (1024 * 1024)).toFixed(1);
        const finalMb = (compressedBuffer.length / (1024 * 1024)).toFixed(1);
        console.log(
          `[VideoCompress] Video comprimido: ${origMb}MB -> ${finalMb}MB (${probedSec.toFixed(1)}s, <=${maxHeight}p, ${videoKbps}kbps)`
        );
        return {
          buffer: compressedBuffer,
          compressed: true,
          originalBytes,
          finalBytes: compressedBuffer.length,
        };
      }

      return { buffer: inputBuffer, compressed: false, originalBytes, finalBytes: originalBytes };
    } catch (err: any) {
      console.warn(
        "[VideoCompress] No se pudo comprimir el video, se enviará el original:",
        err?.message || err
      );
      return { buffer: inputBuffer, compressed: false, originalBytes, finalBytes: originalBytes };
    } finally {
      await fs.promises.unlink(inputPath).catch(() => {});
      await fs.promises.unlink(outputPath).catch(() => {});
    }
  });
}
