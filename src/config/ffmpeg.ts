import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

function resolveFfmpegPath(): string {
  const staticPath = require("ffmpeg-static") as string | null;
  const candidate = staticPath && fs.existsSync(staticPath) ? staticPath : "ffmpeg";

  if (candidate !== "ffmpeg" && process.platform !== "win32") {
    try {
      fs.chmodSync(candidate, 0o755);
    } catch {}
  }

  return candidate;
}

export const FFMPEG_PATH = resolveFfmpegPath();

let cachedAnimatedWebpEncoder: Promise<"libwebp_anim" | "libwebp"> | null = null;

/**
 * Detecta una sola vez si el binario FFmpeg soporta el encoder nativo `libwebp_anim`
 * (disponible en FFmpeg moderno) o debe usar `libwebp` estándar como respaldo.
 */
export async function getAnimatedWebpEncoder(): Promise<"libwebp_anim" | "libwebp"> {
  if (!cachedAnimatedWebpEncoder) {
    cachedAnimatedWebpEncoder = (async () => {
      try {
        const { stdout } = await execFileAsync(
          FFMPEG_PATH,
          ["-hide_banner", "-encoders"],
          { windowsHide: true, timeout: 10_000 }
        );
        if (/\blibwebp_anim\b/.test(stdout)) {
          return "libwebp_anim";
        }
      } catch {}
      return "libwebp";
    })();
  }
  return cachedAnimatedWebpEncoder;
}
