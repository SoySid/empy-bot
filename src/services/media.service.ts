import axios from "axios";
import { execFile } from "child_process";
import { promisify } from "util";
import dns from "dns";
import fs from "fs";
import path from "path";
import { FFMPEG_PATH } from "../config/ffmpeg.js";
import { Ytdl, createPoTokenProvider, Quality, Client } from "@distube/ytdl-core";

try {
  dns.setDefaultResultOrder("ipv4first");
} catch {}

const execFileAsync = promisify(execFile);

export interface MediaDownloadResult {
  url?: string;
  buffer?: Buffer;
  type: "video" | "image" | "audio";
  caption?: string;
  title?: string;
  mimetype?: string;
  fileExt?: string;
  errorNotice?: string;
}

export function isSafePublicUrl(urlString: string): boolean {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;

    let host = parsed.hostname.toLowerCase();
    if (host.startsWith("[") && host.endsWith("]")) {
      host = host.slice(1, -1);
    }

    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host === "metadata.google.internal" ||
      host.endsWith(".nip.io") ||
      host.endsWith(".sslip.io") ||
      host.endsWith(".localtest.me") ||
      host.endsWith(".vcap.me") ||
      host.endsWith(".lvh.me")
    ) {
      return false;
    }

    if (
      host === "::1" ||
      host === "::" ||
      host.startsWith("fe80:") ||
      host.startsWith("fc00:") ||
      host.startsWith("fd00:")
    ) {
      return false;
    }

    if (host.startsWith("::ffff:") || host.startsWith("0:0:0:0:0:ffff:")) {
      const mapped = host.split(":").pop() || "";
      if (mapped) {
        return isSafePublicUrl(`http://${mapped}`);
      }
      return false;
    }

    const ipv4Match = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (ipv4Match) {
      for (let i = 1; i <= 4; i++) {
        const seg = ipv4Match[i];
        if (seg.length > 1 && seg.startsWith("0")) return false; // Notación octal
      }
      const o1 = parseInt(ipv4Match[1], 10);
      const o2 = parseInt(ipv4Match[2], 10);
      if (o1 === 127) return false;
      if (o1 === 10) return false;
      if (o1 === 0) return false;
      if (o1 === 169 && o2 === 254) return false;
      if (o1 === 192 && o2 === 168) return false;
      if (o1 === 192 && o2 === 0) return false;
      if (o1 === 198 && (o2 === 18 || o2 === 19 || o2 === 51)) return false;
      if (o1 === 203 && o2 === 0) return false;
      if (o1 >= 224) return false; // Multicast y Experimental
      if (o1 === 172 && o2 >= 16 && o2 <= 31) return false;
      if (o1 === 100 && o2 >= 64 && o2 <= 127) return false;
    }

    if (/^0x[0-9a-f]+$/i.test(host) || /^\d+$/.test(host)) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

export async function streamToBuffer(stream: any, maxBytes = 15 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of stream) {
    const buf = Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new Error(`El archivo multimedia supera el límite de seguridad de ${Math.round(maxBytes / (1024 * 1024))}MB.`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

const PROJECT_ROOT = process.cwd();
const BIN_DIR = path.join(PROJECT_ROOT, "bin");
const TEMP_DIR = path.join(PROJECT_ROOT, "temp");
const YT_DLP_NAME = process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp_linux";
const LOCAL_YT_DLP_PATH = path.join(BIN_DIR, YT_DLP_NAME);
// FFMPEG_PATH importado desde ../config/ffmpeg.js
const MAX_WHATSAPP_BYTES = 50 * 1024 * 1024;
const YT_DLP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export async function ensureYtDlpBinary(): Promise<string> {
  if (fs.existsSync(LOCAL_YT_DLP_PATH)) {
    try {
      const stats = fs.statSync(LOCAL_YT_DLP_PATH);
      const isFresh = Date.now() - stats.mtimeMs < YT_DLP_MAX_AGE_MS;
      if (stats.size > 10 * 1024 * 1024 && isFresh) {
        if (process.platform !== "win32") {
          try {
            fs.chmodSync(LOCAL_YT_DLP_PATH, 0o755);
          } catch {}
        }
        return LOCAL_YT_DLP_PATH;
      }
      if (stats.size <= 10 * 1024 * 1024) {
        console.warn(`[Media Service] Binario yt-dlp incompleto (${stats.size} bytes). Re-descargando...`);
        try {
          fs.unlinkSync(LOCAL_YT_DLP_PATH);
        } catch {}
      }
    } catch {}
  }

  if (!fs.existsSync(BIN_DIR)) {
    fs.mkdirSync(BIN_DIR, { recursive: true });
  }

  const urls = [
    `https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/latest/download/${YT_DLP_NAME}`,
    `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${YT_DLP_NAME}`,
  ];

  let lastError: unknown;
  for (const downloadUrl of urls) {
    const tempPath = `${LOCAL_YT_DLP_PATH}.tmp_${Date.now()}`;
    try {
      console.log(`[Media Service] Descargando binario yt-dlp (${YT_DLP_NAME}) desde ${downloadUrl}...`);
      const response = await axios.get(downloadUrl, {
        responseType: "stream",
        timeout: 120000,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
        },
        maxRedirects: 10,
      });

      await new Promise<void>((resolve, reject) => {
        const writer = fs.createWriteStream(tempPath);
        response.data.pipe(writer);
        writer.on("finish", () => {
          writer.close();
          resolve();
        });
        writer.on("error", (err) => {
          writer.close();
          try {
            fs.unlinkSync(tempPath);
          } catch {}
          reject(err);
        });
      });

      if (fs.existsSync(LOCAL_YT_DLP_PATH)) {
        try {
          fs.unlinkSync(LOCAL_YT_DLP_PATH);
        } catch {}
      }
      fs.renameSync(tempPath, LOCAL_YT_DLP_PATH);

      if (process.platform !== "win32") {
        fs.chmodSync(LOCAL_YT_DLP_PATH, 0o755);
      }

      console.log(`[Media Service] Binario yt-dlp listo en: ${LOCAL_YT_DLP_PATH}`);
      return LOCAL_YT_DLP_PATH;
    } catch (err) {
      lastError = err;
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {}
    }
  }

  if (fs.existsSync(LOCAL_YT_DLP_PATH)) {
    return LOCAL_YT_DLP_PATH;
  }
  throw lastError;
}

export function ensureCookiesFile(): string {
  if (!fs.existsSync(TEMP_DIR)) {
    fs.mkdirSync(TEMP_DIR, { recursive: true });
  }

  const runtimeCookiesPath = path.join(TEMP_DIR, "runtime_cookies.txt");
  const rootCookiesPath = path.join(PROJECT_ROOT, "cookies.txt");
  const secretPath = "/etc/secrets/cookies.txt";

  let baseContent = "";

  if (fs.existsSync(secretPath)) {
    try {
      const stats = fs.statSync(secretPath);
      if (stats.size > 30) {
        baseContent = fs.readFileSync(secretPath, "utf-8");
      }
    } catch {}
  }

  if (!baseContent && process.env.COOKIES_TXT) {
    try {
      const raw = process.env.COOKIES_TXT.trim();
      baseContent = raw.startsWith("base64:")
        ? Buffer.from(raw.slice(7), "base64").toString("utf-8")
        : raw;
      baseContent = baseContent.replace(/\\n/g, "\n").replace(/\\t/g, "\t");
    } catch {}
  }

  if (!baseContent && fs.existsSync(rootCookiesPath)) {
    try {
      baseContent = fs.readFileSync(rootCookiesPath, "utf-8");
    } catch {}
  }

  const decodeCookieEnv = (rawVal: string): string => {
    const trimmed = rawVal.trim();
    const decoded = trimmed.startsWith("base64:")
      ? Buffer.from(trimmed.slice(7), "base64").toString("utf-8")
      : trimmed;
    return decoded.replace(/\\n/g, "\n").replace(/\\t/g, "\t");
  };

  const entries: string[] = [];

  if (process.env.YOUTUBE_COOKIES) {
    const raw = decodeCookieEnv(process.env.YOUTUBE_COOKIES);
    if (raw.includes("\t")) {
      entries.push(raw);
    } else {
      const pairs = raw.split(";").map((p) => p.trim()).filter(Boolean);
      for (const pair of pairs) {
        const [k, ...vParts] = pair.split("=");
        const v = vParts.join("=");
        if (k && v) {
          entries.push(`.youtube.com\tTRUE\t/\tTRUE\t2147483647\t${k.trim()}\t${v.trim()}`);
          entries.push(`.google.com\tTRUE\t/\tTRUE\t2147483647\t${k.trim()}\t${v.trim()}`);
        }
      }
    }
  }

  if (process.env.INSTAGRAM_COOKIES) {
    const raw = decodeCookieEnv(process.env.INSTAGRAM_COOKIES);
    if (raw.includes("\t")) {
      entries.push(raw);
    } else {
      const pairs = raw.split(";").map((p) => p.trim()).filter(Boolean);
      for (const pair of pairs) {
        const [k, ...vParts] = pair.split("=");
        const v = vParts.join("=");
        if (k && v) {
          entries.push(`.instagram.com\tTRUE\t/\tTRUE\t2147483647\t${k.trim()}\t${v.trim()}`);
        }
      }
    }
  }

  const combined = [baseContent.trim(), ...entries].filter(Boolean).join("\n");
  if (!combined) {
    return runtimeCookiesPath;
  }

  const seen = new Set<string>();
  const cleanLines = ["# Netscape HTTP Cookie File"];
  for (const rawLine of combined.split(/\r?\n/)) {
    const line = rawLine.trim();
    const isHttpOnly = line.startsWith("#HttpOnly_");
    if (!line || (line.startsWith("#") && !isHttpOnly)) continue;
    const normalizedLine = isHttpOnly ? line.slice("#HttpOnly_".length) : line;
    const parts = normalizedLine.split("\t");
    if (parts.length >= 7) {
      const key = `${parts[0]}\t${parts[2]}\t${parts[5]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const outDomain = isHttpOnly ? `#HttpOnly_${parts[0]}` : parts[0];
      cleanLines.push([outDomain, ...parts.slice(1, 7)].join("\t"));
    }
  }

  if (cleanLines.length > 1) {
    try {
      fs.writeFileSync(runtimeCookiesPath, `${cleanLines.join("\n")}\n`, { encoding: "utf-8", mode: 0o600 });
    } catch {}
  }

  return runtimeCookiesPath;
}

function hasUsableYouTubeCookies(cookiesPath: string): boolean {
  try {
    if (!fs.existsSync(cookiesPath)) return false;
    const content = fs.readFileSync(cookiesPath, "utf-8");
    return (
      /youtube\.com/i.test(content) &&
      /(SAPISID|__Secure-3PAPISID|PSID|LOGIN_INFO)/i.test(content)
    );
  } catch {
    return false;
  }
}

function hasYtdlAuthCookies(content: string): boolean {
  return /(?:^|\t|;|\s)(?:SAPISID|__Secure-3PAPISID)(?:\t|=)/m.test(content);
}

function getYtDlpProxyArgs(): string[] {
  const raw = (process.env.YTDLP_PROXY || "").trim();
  if (!raw) return [];
  if (!/^(https?|socks4|socks5h?):\/\/[^\s]+$/i.test(raw)) {
    console.warn("[Media Service] YTDLP_PROXY tiene formato inválido y fue ignorado.");
    return [];
  }
  return ["--proxy", raw];
}

export async function downloadWithYtDlp(
  url: string,
  defaultCaption?: string
): Promise<MediaDownloadResult | null> {
  const binaryPath = await ensureYtDlpBinary();

  if (!fs.existsSync(TEMP_DIR)) {
    fs.mkdirSync(TEMP_DIR, { recursive: true });
  }

  const filePrefix = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const outPattern = path.join(TEMP_DIR, `${filePrefix}.%(ext)s`);

  const cookiesPath = ensureCookiesFile();

  const args = [
    "-4",
    "--no-playlist",
    "--no-warnings",
    "--max-filesize",
    "50M",
    "-f",
    "b[ext=mp4][vcodec^=avc][height<=720]/bv*[ext=mp4][vcodec^=avc][height<=720]+ba[acodec^=mp4a]/b[ext=mp4][vcodec^=avc]/bv*[ext=mp4][vcodec^=avc]+ba[acodec^=mp4a]/b[ext=mp4][height<=720]/bv*[ext=mp4][height<=720]+ba[ext=m4a]/b[height<=720]/b[ext=mp4]/bv*[ext=mp4]+ba[ext=m4a]/best",
    "-N",
    "8",
    "--http-chunk-size",
    "10M",
    "--buffer-size",
    "16M",
    "--remux-video",
    "mp4",
    "--postprocessor-args",
    "Merger:-c copy -movflags +faststart -threads 0",
    "--user-agent",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    "--add-header",
    "Accept-Language:en-US,en;q=0.9",
    "--js-runtimes",
    "node",
    "-o",
    outPattern,
  ];

  if (FFMPEG_PATH && fs.existsSync(FFMPEG_PATH)) {
    args.push("--ffmpeg-location", FFMPEG_PATH);
  }

  if (fs.existsSync(cookiesPath)) {
    args.push("--cookies", cookiesPath);
  } else if (process.env.BROWSER_COOKIES) {
    args.push("--cookies-from-browser", process.env.BROWSER_COOKIES.trim());
  }

  args.push(...getYtDlpProxyArgs());

  if (!isSafePublicUrl(url)) {
    return {
      type: "video",
      errorNotice: "❌ URL no permitida por razones de seguridad.",
    };
  }

  args.push("--", url);

  try {
    await execFileAsync(binaryPath, args, { timeout: 60000 });

    const files = fs.readdirSync(TEMP_DIR).filter((f) => f.startsWith(filePrefix));
    if (files.length === 0) {
      return null;
    }

    const downloadedPath = path.join(TEMP_DIR, files[0]);
    const stat = fs.statSync(downloadedPath);
    if (stat.size > MAX_WHATSAPP_BYTES) {
      throw new Error("MAX_FILESIZE_EXCEEDED");
    }
    const buffer = fs.readFileSync(downloadedPath);

    try {
      for (const f of files) {
        fs.unlinkSync(path.join(TEMP_DIR, f));
      }
    } catch {}

    const ext = path.extname(files[0]).toLowerCase();
    const isImage = [".jpg", ".jpeg", ".png", ".webp"].includes(ext);

    return {
      buffer,
      type: isImage ? "image" : "video",
      caption: defaultCaption,
    };
  } catch (error: any) {
    const stderr = (error?.stderr || error?.message || "").toString();

    try {
      const files = fs.readdirSync(TEMP_DIR).filter((f) => f.startsWith(filePrefix));
      for (const f of files) {
        fs.unlinkSync(path.join(TEMP_DIR, f));
      }
    } catch {}

    if (stderr.includes("larger than max-filesize") || stderr.includes("File is larger than")) {
      return {
        type: "video",
        errorNotice: "❌ El contenido excede el límite de 50 MB permitido por WhatsApp.",
      };
    }

    let safeHost = "desconocido";
    try {
      safeHost = new URL(url).hostname;
    } catch {}
    console.warn(`[Media Service] yt-dlp falló para ${safeHost}:`, stderr.trim().slice(0, 300) || "sin detalle");

    return null;
  }
}

function extractYouTubeId(urlOrQuery: string): string | null {
  const match = urlOrQuery.match(
    /(?:youtu\.be\/|(?:music\.)?youtube\.com\/(?:embed\/|v\/|watch\?v=|watch\?.+&v=|shorts\/|live\/))([a-zA-Z0-9_-]{11})/i
  );
  return match ? match[1] : null;
}

async function searchYouTubeVideoId(query: string): Promise<string | null> {
  try {
    const res = await axios.post(
      "https://www.youtube.com/youtubei/v1/search?prettyPrint=false",
      {
        query,
        params: "EgIQAQ%3D%3D",
        context: {
          client: {
            clientName: "ANDROID",
            clientVersion: "20.10.38",
            hl: "es",
          },
        },
      },
      {
        headers: {
          "User-Agent": "com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip",
          "Content-Type": "application/json",
        },
        timeout: 8000,
      }
    );
    const raw = JSON.stringify(res.data);
    const match = raw.match(/"videoId":"([a-zA-Z0-9_-]{11})"/);
    if (match && match[1]) {
      return match[1];
    }
  } catch {}
  return null;
}

async function downloadStreamChunked(url: string, contentLength: number, userAgent: string): Promise<Buffer> {
  let totalLength = contentLength;
  if (!totalLength || totalLength <= 0) {
    const clenMatch = url.match(/[?&]clen=(\d+)/);
    if (clenMatch) {
      totalLength = parseInt(clenMatch[1], 10);
    }
  }

  if (totalLength > MAX_WHATSAPP_BYTES) {
    throw new Error("MAX_FILESIZE_EXCEEDED");
  }

  if (!totalLength || totalLength <= 0 || !url.includes("googlevideo.com")) {
    const res = await axios.get(url, {
      responseType: "arraybuffer",
      headers: { "User-Agent": userAgent },
      timeout: 30000,
      maxContentLength: MAX_WHATSAPP_BYTES,
      maxBodyLength: MAX_WHATSAPP_BYTES,
    });
    return Buffer.from(res.data);
  }

  const chunkSize = 5 * 1024 * 1024;
  const buffers: Buffer[] = [];
  let totalBytes = 0;

  for (let start = 0; start < totalLength; start += chunkSize) {
    const end = Math.min(start + chunkSize - 1, totalLength - 1);
    const sep = url.includes("?") ? "&" : "?";
    const res = await axios.get(`${url}${sep}range=${start}-${end}`, {
      responseType: "arraybuffer",
      headers: { "User-Agent": userAgent },
      timeout: 20000,
      maxContentLength: chunkSize + 1024 * 1024,
      maxBodyLength: chunkSize + 1024 * 1024,
    });
    const chunk = Buffer.from(res.data);
    totalBytes += chunk.length;
    if (totalBytes > MAX_WHATSAPP_BYTES) {
      throw new Error("MAX_FILESIZE_EXCEEDED");
    }
    buffers.push(chunk);
  }

  return Buffer.concat(buffers);
}

const ALLOWED_AUDIO_CONTAINER_EXTS = new Set([
  "m4a",
  "mp4",
  "mp3",
  "webm",
  "ogg",
  "opus",
  "aac",
  "ts",
  "mkv",
]);

async function convertBufferToMp3(inputBuffer: Buffer, ext = "m4a"): Promise<Buffer> {
  if (!fs.existsSync(TEMP_DIR)) {
    fs.mkdirSync(TEMP_DIR, { recursive: true });
  }
  const cleanExt = ext.replace(/^\./, "").toLowerCase();
  const isMp4Container =
    inputBuffer.length >= 8 && inputBuffer.subarray(4, 8).toString("ascii") === "ftyp";
  const safeExt = isMp4Container
    ? cleanExt === "mp4"
      ? "mp4"
      : "m4a"
    : ALLOWED_AUDIO_CONTAINER_EXTS.has(cleanExt)
      ? cleanExt
      : "bin";
  const id = `aud_conv_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const inPath = path.join(TEMP_DIR, `${id}.${safeExt}`);
  const outPath = path.join(TEMP_DIR, `${id}_out.m4a`);

  try {
    fs.writeFileSync(inPath, inputBuffer);
    if (isMp4Container) {
      try {
        await execFileAsync(
          FFMPEG_PATH,
          ["-y", "-nostdin", "-loglevel", "error", "-i", inPath, "-vn", "-c:a", "copy", "-movflags", "+faststart", "-f", "ipod", outPath],
          { timeout: 45000 }
        );
        const copied = fs.readFileSync(outPath);
        if (copied.length > 0) return copied;
      } catch {}
    }

    await execFileAsync(
      FFMPEG_PATH,
      ["-y", "-nostdin", "-loglevel", "error", "-i", inPath, "-vn", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", "-f", "ipod", outPath],
      { timeout: 45000 }
    );
    return fs.readFileSync(outPath);
  } finally {
    try {
      if (fs.existsSync(inPath)) fs.unlinkSync(inPath);
    } catch {}
    try {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
    } catch {}
  }
}

async function normalizePlayableAudioBuffer(
  buffer: Buffer,
  ext: string
): Promise<{ buffer: Buffer; mimetype: string; fileExt: string }> {
  const lowerExt = ext.replace(/^\./, "").toLowerCase();
  const isMpegTs = buffer.length > 188 && buffer[0] === 0x47 && buffer[188] === 0x47;
  const isValidMp3 =
    lowerExt === "mp3" &&
    !isMpegTs &&
    (buffer.subarray(0, 3).toString("ascii") === "ID3" ||
      (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0));

  if (isValidMp3) {
    return { buffer, mimetype: "audio/mpeg", fileExt: "mp3" };
  }

  const cleanBuf = await convertBufferToMp3(buffer, lowerExt);
  return { buffer: cleanBuf, mimetype: "audio/mp4", fileExt: "m4a" };
}

async function muxVideoAndAudioToMp4(videoBuffer: Buffer, audioBuffer: Buffer): Promise<Buffer> {
  if (!fs.existsSync(TEMP_DIR)) {
    fs.mkdirSync(TEMP_DIR, { recursive: true });
  }
  const id = `vid_mux_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const vPath = path.join(TEMP_DIR, `${id}_v.mp4`);
  const aPath = path.join(TEMP_DIR, `${id}_a.m4a`);
  const outPath = path.join(TEMP_DIR, `${id}_out.mp4`);

  try {
    fs.writeFileSync(vPath, videoBuffer);
    fs.writeFileSync(aPath, audioBuffer);
    await execFileAsync(
      FFMPEG_PATH,
      ["-y", "-nostdin", "-loglevel", "error", "-i", vPath, "-i", aPath, "-c", "copy", "-movflags", "+faststart", "-threads", "0", outPath],
      { timeout: 45000 }
    );
    return fs.readFileSync(outPath);
  } finally {
    for (const p of [vPath, aPath, outPath]) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {}
    }
  }
}

let cachedVisitorData = "";
let cachedVisitorDataExpiry = 0;

async function getYouTubeVisitorData(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedVisitorData && Date.now() < cachedVisitorDataExpiry) {
    return cachedVisitorData;
  }
  try {
    const res = await axios.post(
      "https://www.youtube.com/youtubei/v1/guide?prettyPrint=false",
      {
        context: {
          client: {
            clientName: "WEB",
            clientVersion: "2.20261015.01.00",
          },
        },
      },
      { timeout: 2500 }
    );
    const visitor = res.data?.responseContext?.visitorData;
    if (typeof visitor === "string" && visitor.length > 5) {
      cachedVisitorData = visitor;
      cachedVisitorDataExpiry = Date.now() + 20 * 60 * 1000;
      return visitor;
    }
  } catch {}
  return "";
}

async function downloadYouTubeInnerTube(
  videoId: string,
  audioOnly: boolean,
  defaultCaption?: string
): Promise<MediaDownloadResult | null> {
  const mediaType = audioOnly ? "audio" : "video";
  const mediaName = audioOnly ? "El audio" : "El video";
  const visitorData = await getYouTubeVisitorData();

  const clients = [
    {
      name: "VISIONOS",
      ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
      context: {
        clientName: "VISIONOS",
        clientVersion: "1.02",
        deviceMake: "Apple",
        deviceModel: "RealityDevice17,1",
        osName: "visionOS",
        osVersion: "26.5.23O471",
        hl: "en",
        timeZone: "UTC",
        utcOffsetMinutes: 0,
        ...(visitorData ? { visitorData } : {}),
      },
    },
    {
      name: "VISIONOS_NO_VD",
      ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
      context: {
        clientName: "VISIONOS",
        clientVersion: "1.02",
        deviceMake: "Apple",
        deviceModel: "RealityDevice17,1",
        osName: "visionOS",
        osVersion: "26.5.23O471",
        hl: "en",
        timeZone: "UTC",
        utcOffsetMinutes: 0,
      },
    },
    {
      name: "IOS",
      ua: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
      context: {
        clientName: "IOS",
        clientVersion: "20.10.4",
        deviceMake: "Apple",
        deviceModel: "iPhone16,2",
        osName: "iPhone",
        osVersion: "18.3.2.22D82",
        hl: "en",
        timeZone: "UTC",
        utcOffsetMinutes: 0,
      },
    },
    {
      name: "ANDROID",
      ua: "com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip",
      context: {
        clientName: "ANDROID",
        clientVersion: "20.10.38",
        androidSdkVersion: 30,
        userAgent: "com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip",
        hl: "en",
        timeZone: "UTC",
        utcOffsetMinutes: 0,
      },
    },
  ];

  const innerTubeErrors: string[] = [];

  for (let i = 0; i < clients.length; i++) {
    const client = clients[i];
    try {
      const res = await axios.post(
        "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
        {
          videoId,
          contentCheckOk: true,
          racyCheckOk: true,
          context: { client: client.context },
        },
        {
          headers: {
            "User-Agent": client.ua,
            "Content-Type": "application/json",
            ...(client.name === "VISIONOS" && visitorData ? { "X-Goog-Visitor-Id": visitorData } : {}),
          },
          timeout: 3000,
        }
      );

      const data = res.data;
      const playStatus = data?.playabilityStatus?.status;
      const playReason = (data?.playabilityStatus?.reason || "").toString();

      if (playStatus === "LOGIN_REQUIRED" && /private|privado/i.test(playReason)) {
        return {
          type: mediaType,
          errorNotice: "❌ El video es privado y no se puede descargar.",
        };
      }

      if (playStatus === "LOGIN_REQUIRED" && /bot|sign in|confirm/i.test(playReason)) {
        innerTubeErrors.push(`${client.name}:BOT_BLOCKED`);
        break;
      }

      if (playStatus === "LOGIN_REQUIRED" && /age|edad/i.test(playReason)) {
        innerTubeErrors.push(`${client.name}:AGE_RESTRICTED`);
        break;
      }

      if (playStatus === "ERROR" && /unavailable|no está disponible|removed|deleted/i.test(playReason)) {
        return {
          type: mediaType,
          errorNotice: "❌ El video no está disponible o fue eliminado de YouTube.",
        };
      }

      if (playStatus !== "OK") {
        innerTubeErrors.push(`${client.name}:${playStatus || "UNKNOWN"}`);
        continue;
      }

      const details = data?.videoDetails;
      if (details?.isLiveContent && details?.isLive) {
        return {
          type: mediaType,
          errorNotice: "❌ No se pueden descargar transmisiones en vivo en curso.",
        };
      }

      const title: string | undefined = details?.title;
      const formats: any[] = data?.streamingData?.formats || [];
      const adaptive: any[] = data?.streamingData?.adaptiveFormats || [];

      if (audioOnly) {
        const audioCandidates = adaptive.filter(
          (f) => f.url && typeof f.mimeType === "string" && f.mimeType.startsWith("audio/")
        );
        const preferredAudio =
          audioCandidates.find((f) => f.itag === 140) ||
          audioCandidates.find((f) => f.itag === 139) ||
          audioCandidates.find((f) => f.mimeType.startsWith("audio/mp4")) ||
          audioCandidates.find((f) => f.itag === 251 || f.itag === 250 || f.itag === 249) ||
          audioCandidates[0];

        if (!preferredAudio) continue;

        const audioLen = parseInt(preferredAudio.contentLength || "0", 10);
        if (audioLen > MAX_WHATSAPP_BYTES) {
          return {
            type: "audio",
            errorNotice: `❌ ${mediaName} excede el límite de 50 MB permitido por WhatsApp.`,
          };
        }

        const rawAudio = await downloadStreamChunked(preferredAudio.url, audioLen, client.ua);
        const ext = preferredAudio.mimeType.includes("webm") ? "webm" : "m4a";
        const mp3Buffer = await convertBufferToMp3(rawAudio, ext);

        if (mp3Buffer.length > MAX_WHATSAPP_BYTES) {
          return {
            type: "audio",
            errorNotice: `❌ ${mediaName} excede el límite de 50 MB permitido por WhatsApp.`,
          };
        }

        return {
          buffer: mp3Buffer,
          type: "audio",
          title: title || defaultCaption,
          caption: defaultCaption || title || "Audio de YouTube",
        };
      }

      const h264Candidates = adaptive
        .filter(
          (f) =>
            f.url &&
            typeof f.mimeType === "string" &&
            f.mimeType.startsWith("video/mp4") &&
            f.mimeType.includes("avc1") &&
            typeof f.height === "number" &&
            f.height <= 720
        )
        .sort((a, b) => b.height - a.height);

      const audioTrack =
        adaptive.find((f) => f.url && f.itag === 140) ||
        adaptive.find((f) => f.url && f.itag === 139) ||
        adaptive.find((f) => f.url && typeof f.mimeType === "string" && f.mimeType.startsWith("audio/mp4"));

      if (h264Candidates.length > 0 && audioTrack) {
        const audioLen = parseInt(audioTrack.contentLength || "0", 10);
        const validPairs = h264Candidates.filter((v) => {
          const vLen = parseInt(v.contentLength || "0", 10);
          return vLen > 0 && vLen + audioLen <= MAX_WHATSAPP_BYTES;
        });

        if (validPairs.length === 0 && h264Candidates.some((v) => parseInt(v.contentLength || "0", 10) > 0)) {
          return {
            type: "video",
            errorNotice: `❌ ${mediaName} excede el límite de 50 MB permitido por WhatsApp.`,
          };
        }

        const chosenVideo =
          validPairs.find((v) => v.height === 720 && parseInt(v.contentLength || "0", 10) + audioLen <= 18 * 1024 * 1024) ||
          validPairs.find((v) => v.height === 480) ||
          validPairs.find((v) => v.height === 720) ||
          validPairs[0];

        if (chosenVideo) {
          const vLen = parseInt(chosenVideo.contentLength || "0", 10);
          const [vBuf, aBuf] = await Promise.all([
            downloadStreamChunked(chosenVideo.url, vLen, client.ua),
            downloadStreamChunked(audioTrack.url, audioLen, client.ua),
          ]);
          const mp4Buffer = await muxVideoAndAudioToMp4(vBuf, aBuf);

          if (mp4Buffer.length > MAX_WHATSAPP_BYTES) {
            return {
              type: "video",
              errorNotice: `❌ ${mediaName} excede el límite de 50 MB permitido por WhatsApp.`,
            };
          }

          return {
            buffer: mp4Buffer,
            type: "video",
            title: title || defaultCaption,
            caption: defaultCaption || title || "Acá tenés el video de YouTube",
          };
        }
      }

      const directMp4 = formats.find(
        (f) =>
          f.url &&
          typeof f.mimeType === "string" &&
          f.mimeType.startsWith("video/mp4") &&
          (!f.height || f.height <= 720)
      );

      if (directMp4) {
        const dLen = parseInt(directMp4.contentLength || "0", 10);
        if (dLen > MAX_WHATSAPP_BYTES) {
          return {
            type: "video",
            errorNotice: `❌ ${mediaName} excede el límite de 50 MB permitido por WhatsApp.`,
          };
        }
        const mp4Buffer = await downloadStreamChunked(directMp4.url, dLen, client.ua);
        return {
          buffer: mp4Buffer,
          type: "video",
          title: title || defaultCaption,
          caption: defaultCaption || title || "Acá tenés el video de YouTube",
        };
      }
    } catch (err: any) {
      if (err?.message === "MAX_FILESIZE_EXCEEDED") {
        return {
          type: mediaType,
          errorNotice: `❌ ${mediaName} excede el límite de 50 MB permitido por WhatsApp.`,
        };
      }
      innerTubeErrors.push(`${client.name}:${err?.response?.status || err?.message || "ERR"}`);
    }
  }

  if (innerTubeErrors.length > 0) {
    console.warn(`[Media Service] InnerTube falló para ${videoId} (${innerTubeErrors.join(", ")})`);
  }

  return null;
}

type PoTokenFn = Awaited<ReturnType<typeof createPoTokenProvider>>;
let sharedPoTokenProviderPromise: Promise<PoTokenFn | null> | null = null;
let ytdlAuthClientPromise: Promise<Ytdl> | null = null;
let ytdlAnonClientPromise: Promise<Ytdl> | null = null;

async function getSharedPoTokenProvider(): Promise<PoTokenFn | null> {
  if (!sharedPoTokenProviderPromise) {
    sharedPoTokenProviderPromise = createPoTokenProvider({ timeoutMs: 6000 }).catch((err: any) => {
      console.warn("[Media Service] Falló inicialización de PO token provider:", err?.message || err);
      sharedPoTokenProviderPromise = null;
      return null;
    });
  }
  return sharedPoTokenProviderPromise;
}

async function mintPoTokenForVideo(videoId: string): Promise<string | null> {
  try {
    const provider = await getSharedPoTokenProvider();
    if (!provider) return null;
    return await provider({
      contentBinding: videoId,
      client: Client.Mweb,
      signal: AbortSignal.timeout(4000),
    });
  } catch {
    return null;
  }
}

async function getYtdlClient(useCookies = true): Promise<Ytdl> {
  if (useCookies) {
    const cookiesPath = ensureCookiesFile();
    let cookies: string | undefined = undefined;
    if (hasUsableYouTubeCookies(cookiesPath)) {
      try {
        const raw = fs.readFileSync(cookiesPath, "utf-8");
        if (hasYtdlAuthCookies(raw)) {
          cookies = raw;
        }
      } catch {}
    }

    if (cookies) {
      if (!ytdlAuthClientPromise) {
        ytdlAuthClientPromise = (async () => {
          const poTokenProvider = await getSharedPoTokenProvider();
          return new Ytdl({
            ...(poTokenProvider ? { getPoToken: poTokenProvider } : {}),
            cookie: cookies,
          });
        })().catch((err) => {
          ytdlAuthClientPromise = null;
          throw err;
        });
      }
      return ytdlAuthClientPromise;
    }
  }

  if (!ytdlAnonClientPromise) {
    ytdlAnonClientPromise = (async () => {
      const poTokenProvider = await getSharedPoTokenProvider();
      return new Ytdl(poTokenProvider ? { getPoToken: poTokenProvider } : {});
    })().catch((err) => {
      ytdlAnonClientPromise = null;
      throw err;
    });
  }
  return ytdlAnonClientPromise;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function downloadYouTubeWithYtdlCore(
  videoId: string,
  audioOnly: boolean,
  defaultCaption?: string
): Promise<MediaDownloadResult | null> {
  const mediaType = audioOnly ? "audio" : "video";
  const mediaName = audioOnly ? "El audio" : "El video";
  const targetUrl = `https://www.youtube.com/watch?v=${videoId}`;

  const attemptWithClient = async (yt: Ytdl) => {
    const info = await withTimeout(yt.getInfo(targetUrl), 8000, "ytdl-core getInfo timeout");
    const title = info.videoDetails.title || defaultCaption || "YouTube Media";

    if (audioOnly) {
      const aStream = yt.download(info, {
        quality: Quality.HighestAudio,
        filter: { hasAudio: true, hasVideo: false },
      });
      const rawAudio = await streamToBuffer(aStream, MAX_WHATSAPP_BYTES);
      const mp3Buffer = await convertBufferToMp3(rawAudio, "m4a");

      if (mp3Buffer.length > MAX_WHATSAPP_BYTES) {
        return {
          type: "audio" as const,
          errorNotice: `❌ ${mediaName} excede el límite de 50 MB permitido por WhatsApp.`,
        };
      }

      return {
        buffer: mp3Buffer,
        type: "audio" as const,
        title,
        caption: defaultCaption || title || "Audio de YouTube",
      };
    }

    const muxedCandidate = info.formats.find(
      (f: any) =>
        f.hasAudio &&
        f.hasVideo &&
        f.container === "mp4" &&
        (!f.height || f.height <= 720) &&
        (!f.contentLength || parseInt(f.contentLength, 10) <= MAX_WHATSAPP_BYTES)
    );

    if (muxedCandidate) {
      const vStream = yt.download(info, {
        format: muxedCandidate,
      });
      const buffer = await streamToBuffer(vStream, MAX_WHATSAPP_BYTES);
      return {
        buffer,
        type: "video" as const,
        title,
        caption: defaultCaption || title || "Acá tenés el video de YouTube",
      };
    }

    const aStream = yt.download(info, {
      quality: Quality.HighestAudio,
      filter: { hasAudio: true, hasVideo: false },
    });
    const vStream = yt.download(info, {
      quality: Quality.HighestVideo,
      filter: (f: any) => f.hasVideo && !f.hasAudio && f.container === "mp4" && (!f.height || f.height <= 720),
    });

    const [vBuf, aBuf] = await Promise.all([
      streamToBuffer(vStream, MAX_WHATSAPP_BYTES),
      streamToBuffer(aStream, MAX_WHATSAPP_BYTES),
    ]);

    const mp4Buffer = await muxVideoAndAudioToMp4(vBuf, aBuf);
    if (mp4Buffer.length > MAX_WHATSAPP_BYTES) {
      return {
        type: "video" as const,
        errorNotice: `❌ ${mediaName} excede el límite de 50 MB permitido por WhatsApp.`,
      };
    }

    return {
      buffer: mp4Buffer,
      type: "video" as const,
      title,
      caption: defaultCaption || title || "Acá tenés el video de YouTube",
    };
  };

  try {
    const yt = await getYtdlClient(true);
    return await attemptWithClient(yt);
  } catch (err: any) {
    const errMsg = String(err?.message || err || "");
    if ((err?.code === "AUTH_FAILED" || err?.code === "INVALID_ARGUMENT") && !/Sign in|not a bot|403/i.test(errMsg)) {
      ytdlAuthClientPromise = null;
      try {
        const anonYt = await getYtdlClient(false);
        return await attemptWithClient(anonYt);
      } catch (anonErr: any) {
        console.warn(`[Media Service] ytdl-core anónimo falló para ${videoId}:`, anonErr?.message || anonErr);
        return null;
      }
    }
    if (err?.message?.includes("supera el límite de seguridad") || err?.message === "MAX_FILESIZE_EXCEEDED") {
      return {
        type: mediaType,
        errorNotice: `❌ ${mediaName} excede el límite de 50 MB permitido por WhatsApp.`,
      };
    }
    console.warn(`[Media Service] ytdl-core no pudo procesar ${videoId}:`, err?.message || err);
    return null;
  }
}

async function runYtDlpYouTubeAttempt(options: {
  binaryPath: string;
  target: string;
  audioOnly: boolean;
  cookiesPath?: string;
  poToken?: string | null;
  defaultCaption?: string;
}): Promise<{ result?: MediaDownloadResult; stderr?: string; error?: any }> {
  const { binaryPath, target, audioOnly, cookiesPath, poToken, defaultCaption } = options;
  const filePrefix = `yt_${audioOnly ? "aud" : "vid"}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const outPattern = path.join(TEMP_DIR, `${filePrefix}.%(ext)s`);

  const formatArgs = audioOnly
    ? [
        "-f", "ba[ext=m4a]/ba[acodec^=mp4a]/ba/b[height<=480]",
        "-x", "--audio-format", "m4a",
      ]
    : [
        "-f", "bv*[vcodec^=avc1][height<=720]+ba[acodec^=mp4a]/b[vcodec^=avc1][height<=720]/bv*[height<=720]+ba/b[height<=720]",
        "--merge-output-format", "mp4",
        "--postprocessor-args", "Merger:-c copy -movflags +faststart -threads 0",
      ];

  const extractorArgs = cookiesPath
    ? "youtube:player_client=tv,web,mweb"
    : poToken
      ? `youtube:player_client=android_vr,mweb,web_safari,ios;po_token=mweb.gvs+${poToken}`
      : "youtube:player_client=android_vr,mweb,web_safari,ios";

  const args = [
    "-4",
    "--no-playlist",
    "--no-warnings",
    "--max-filesize", "50M",
    ...formatArgs,
    "-N", "4",
    "--http-chunk-size", "5M",
    "--buffer-size", "16M",
    "--js-runtimes", "node",
    "--extractor-args", extractorArgs,
    "--print", "after_move:%(title)s",
    "-o", outPattern,
  ];

  if (FFMPEG_PATH && fs.existsSync(FFMPEG_PATH)) {
    if (process.platform !== "win32") {
      try { fs.chmodSync(FFMPEG_PATH, 0o755); } catch {}
    }
    args.push("--ffmpeg-location", FFMPEG_PATH);
  }

  if (cookiesPath) {
    args.push("--cookies", cookiesPath);
  }

  args.push(...getYtDlpProxyArgs());
  args.push("--", target);

  try {
    const { stdout } = await execFileAsync(binaryPath, args, { timeout: 25000 });
    const files = fs.readdirSync(TEMP_DIR).filter((f) => f.startsWith(filePrefix));
    if (files.length === 0) return {};

    const downloadedPath = path.join(TEMP_DIR, files[0]);
    const stat = fs.statSync(downloadedPath);
    if (stat.size > MAX_WHATSAPP_BYTES) {
      throw new Error("MAX_FILESIZE_EXCEEDED");
    }
    const buffer = fs.readFileSync(downloadedPath);
    try {
      for (const f of files) {
        fs.unlinkSync(path.join(TEMP_DIR, f));
      }
    } catch {}

    const title = stdout ? stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] : undefined;
    const mediaType = audioOnly ? "audio" : "video";
    const defaultText = audioOnly ? "Audio de YouTube" : "Acá tenés el video de YouTube";

    return {
      result: {
        buffer,
        type: mediaType,
        title: title || defaultCaption,
        caption: title || defaultCaption || defaultText,
      },
    };
  } catch (error: any) {
    try {
      const files = fs.readdirSync(TEMP_DIR).filter((f) => f.startsWith(filePrefix));
      for (const f of files) fs.unlinkSync(path.join(TEMP_DIR, f));
    } catch {}
    return {
      error,
      stderr: (error?.stderr || error?.message || "").toString(),
    };
  }
}

export function cleanYouTubeTitleForSearch(rawTitle: string, rawAuthor?: string): string {
  const cleaned = rawTitle
    .replace(/[\(\[]\s*(?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video|visualizer)|video\s*oficial|audio\s*oficial|letra|lyrics?|4k\s*remaster|hd|hq|remastered(?:\s*\d{4})?|prod\.?\s*by[^\)\]]*)\s*[\)\]]/gi, " ")
    .replace(/\s*\|\s*[^|]+$/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const isOfficialChannel = /\s*-\s*Topic$/i.test(rawAuthor || "") || /VEVO$/i.test(rawAuthor || "");
  const hasArtistSeparator = /\s[-–—]\s/.test(cleaned);

  const author = (rawAuthor || "")
    .replace(/\s*-\s*Topic$/i, "")
    .replace(/VEVO$/i, "")
    .trim();

  if (
    author &&
    !cleaned.toLowerCase().includes(author.toLowerCase()) &&
    (isOfficialChannel || !hasArtistSeparator)
  ) {
    return `${author} ${cleaned}`.slice(0, 120).trim();
  }
  return cleaned.slice(0, 120).trim();
}

async function resolveYouTubeOEmbedQuery(videoId: string): Promise<{ query: string; title: string } | null> {
  try {
    const res = await axios.get("https://www.youtube.com/oembed", {
      params: { url: `https://www.youtube.com/watch?v=${videoId}`, format: "json" },
      timeout: 4500,
    });
    const rawTitle = typeof res.data?.title === "string" ? res.data.title.trim() : "";
    const rawAuthor = typeof res.data?.author_name === "string" ? res.data.author_name.trim() : "";
    if (!rawTitle) return null;
    const query = cleanYouTubeTitleForSearch(rawTitle, rawAuthor) || rawTitle;
    return { query, title: rawTitle };
  } catch {
    return null;
  }
}

let cachedScClientId = "";
let cachedScClientIdExpiry = 0;

async function getSoundCloudClientId(): Promise<string> {
  if (cachedScClientId && Date.now() < cachedScClientIdExpiry) {
    return cachedScClientId;
  }
  try {
    const home = await axios.get("https://soundcloud.com", {
      timeout: 5000,
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
    });
    const scriptUrls = (String(home.data).match(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js/g) || []).slice(-3);
    for (const su of scriptUrls.reverse()) {
      try {
        const js = await axios.get(su, { timeout: 5000 });
        const m = String(js.data).match(/client_id\s*:\s*"([a-zA-Z0-9]{20,40})"/);
        if (m?.[1]) {
          cachedScClientId = m[1];
          cachedScClientIdExpiry = Date.now() + 6 * 60 * 60 * 1000;
          return cachedScClientId;
        }
      } catch {}
    }
  } catch {}
  return "";
}

const SC_VARIANT_PENALTY_RE =
  /\b(?:cover|karaoke|instrumental|tributo|tribute|remix|nightcore|sped\s*up|slowed|8d|live|en\s*vivo|ac[uú]stic[oa]?|acoustic|mashup|parody|parodia)\b/i;

function scoreSoundCloudTrack(track: any, searchQuery: string): number {
  let score = 0;
  const title = String(track?.title || "");
  const permalink = String(track?.permalink_url || "");
  const username = String(track?.user?.username || "");
  const combinedText = `${title} ${username} ${permalink}`.toLowerCase();

  if (SC_VARIANT_PENALTY_RE.test(combinedText) && !SC_VARIANT_PENALTY_RE.test(searchQuery)) {
    score -= 40;
  }

  const transcodings: any[] = Array.isArray(track?.media?.transcodings) ? track.media.transcodings : [];
  if (transcodings.some((t) => t?.format?.protocol === "progressive")) {
    score += 25;
  }

  const dur = Number(track?.duration || 0);
  if (dur >= 60_000 && dur <= 480_000) {
    score += 10;
  } else if (dur > 500_000) {
    score -= 10;
  }

  const normText = `${title} ${username}`.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const queryTokens = searchQuery
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);
  for (const tok of queryTokens) {
    if (normText.includes(tok)) {
      score += 4;
    }
  }

  return score;
}

async function resolveSoundCloudDirectUrls(searchQuery: string): Promise<Array<{ url: string; title?: string }>> {
  const clientId = await getSoundCloudClientId();
  if (!clientId) return [];

  try {
    const res = await axios.get("https://api-v2.soundcloud.com/search/tracks", {
      params: { q: searchQuery, client_id: clientId, limit: 12 },
      timeout: 5000,
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" },
    });
    const tracks: any[] = Array.isArray(res.data?.collection) ? res.data.collection : [];
    const eligible = tracks.filter(
      (tr) =>
        tr?.permalink_url &&
        isSafePublicUrl(tr.permalink_url) &&
        tr.policy !== "SNIP" &&
        tr.duration > 30000 &&
        tr.duration < 900000
    );

    eligible.sort((a, b) => scoreSoundCloudTrack(b, searchQuery) - scoreSoundCloudTrack(a, searchQuery));

    return eligible.slice(0, 2).map((tr) => ({
      url: tr.permalink_url,
      title: tr.title,
    }));
  } catch (err: any) {
    if (err?.response?.status === 401 || err?.response?.status === 403) {
      cachedScClientId = "";
      cachedScClientIdExpiry = 0;
    }
  }
  return [];
}

async function runSoundCloudSearchAttempt(
  binaryPath: string,
  searchQuery: string,
  directUrl?: string,
  displayTitle?: string,
  defaultCaption?: string
): Promise<MediaDownloadResult | null> {
  const filePrefix = `sc_aud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const outPattern = path.join(TEMP_DIR, `${filePrefix}.%(ext)s`);
  const target = directUrl || `scsearch1:${searchQuery}`;

  const args = [
    "-4",
    "--no-warnings",
    "--max-filesize", "50M",
    "-N", "4",
    "-f", "ba[protocol!=m3u8_native][protocol!=m3u8][ext=mp3]/ba[ext=mp3]/ba[ext=m4a]/ba",
    "--max-downloads", "1",
    "--print", "after_move:%(title)s",
    "-o", outPattern,
  ];

  if (!directUrl) {
    args.push("--match-filter", "duration < 900");
  }

  if (FFMPEG_PATH && fs.existsSync(FFMPEG_PATH)) {
    if (process.platform !== "win32") {
      try { fs.chmodSync(FFMPEG_PATH, 0o755); } catch {}
    }
    args.push("--ffmpeg-location", FFMPEG_PATH);
  }

  args.push("--", target);

  let stdout = "";
  try {
    const execRes = await execFileAsync(binaryPath, args, { timeout: 30000 });
    stdout = execRes.stdout || "";
  } catch (err: any) {
    stdout = (err?.stdout || "").toString();
  }

  try {
    const files = fs.readdirSync(TEMP_DIR).filter((f) => f.startsWith(filePrefix) && !f.endsWith(".part"));
    if (files.length === 0) return null;

    const downloadedPath = path.join(TEMP_DIR, files[0]);
    const stat = fs.statSync(downloadedPath);
    if (stat.size <= 1024 || stat.size > MAX_WHATSAPP_BYTES) {
      return null;
    }

    const rawBuffer = fs.readFileSync(downloadedPath);
    const normalized = await normalizePlayableAudioBuffer(rawBuffer, path.extname(files[0]));
    if (normalized.buffer.length <= 1024 || normalized.buffer.length > MAX_WHATSAPP_BYTES) {
      return null;
    }

    const scTitle = stdout ? stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)[0] : undefined;
    const finalTitle = displayTitle || scTitle || searchQuery;

    return {
      buffer: normalized.buffer,
      type: "audio",
      title: finalTitle,
      caption: defaultCaption || finalTitle,
      mimetype: normalized.mimetype,
      fileExt: normalized.fileExt,
    };
  } catch (readErr: any) {
    console.warn("[Media Service] Error leyendo audio de SoundCloud:", readErr?.message || readErr);
    return null;
  } finally {
    try {
      const files = fs.readdirSync(TEMP_DIR).filter((f) => f.startsWith(filePrefix));
      for (const f of files) fs.unlinkSync(path.join(TEMP_DIR, f));
    } catch {}
  }
}

async function downloadAudioViaSoundCloudFallback(
  rawInput: string,
  ytId: string | null,
  binaryPath: string,
  defaultCaption?: string
): Promise<MediaDownloadResult | null> {
  const isUrl = /^https?:\/\//i.test(rawInput);
  let searchQuery = isUrl ? "" : rawInput.trim();
  let displayTitle: string | undefined;

  if (ytId) {
    const meta = await resolveYouTubeOEmbedQuery(ytId);
    if (meta) {
      displayTitle = meta.title;
      if (!searchQuery) {
        searchQuery = meta.query;
      }
    }
  }

  if (!searchQuery || searchQuery.length < 2) {
    return null;
  }

  console.log(`[Media Service] Buscando audio alternativo en SoundCloud para: "${searchQuery}"`);
  const candidates = await resolveSoundCloudDirectUrls(searchQuery);
  for (const candidate of candidates) {
    const directRes = await runSoundCloudSearchAttempt(
      binaryPath,
      searchQuery,
      candidate.url,
      displayTitle || candidate.title,
      defaultCaption
    );
    if (directRes) return directRes;
  }

  return await runSoundCloudSearchAttempt(binaryPath, searchQuery, undefined, displayTitle, defaultCaption);
}

let ytCookiesDegradedUntil = 0;
const YT_COOKIES_COOLDOWN_MS = 30 * 60 * 1000;

async function downloadYouTubeWithYtDlp(
  input: string,
  audioOnly: boolean,
  defaultCaption?: string
): Promise<MediaDownloadResult | null> {
  const trimmed = input.trim();
  const isUrl = /^https?:\/\//i.test(trimmed);
  let ytId = extractYouTubeId(trimmed);

  if (!ytId && !isUrl) {
    ytId = await searchYouTubeVideoId(trimmed);
  }

  if (isUrl && !isSafePublicUrl(trimmed)) {
    return {
      type: audioOnly ? "audio" : "video",
      errorNotice: "❌ URL no permitida por razones de seguridad.",
    };
  }

  if (ytId) {
    const ytdlResult = await downloadYouTubeWithYtdlCore(ytId, audioOnly, defaultCaption);
    if (ytdlResult) return ytdlResult;

    const fastResult = await downloadYouTubeInnerTube(ytId, audioOnly, defaultCaption);
    if (fastResult) return fastResult;
  }

  if ((isUrl || ytId) && process.env.COBALT_API_URL) {
    try {
      const targetUrl = ytId ? `https://www.youtube.com/watch?v=${ytId}` : trimmed;
      const cobalt = await downloadWithCobalt(targetUrl, audioOnly ? { audioOnly: true } : undefined);
      if (cobalt) {
        if (defaultCaption) cobalt.caption = defaultCaption;
        return cobalt;
      }
    } catch {}
  }

  const binaryPath = await ensureYtDlpBinary();
  if (!fs.existsSync(TEMP_DIR)) {
    fs.mkdirSync(TEMP_DIR, { recursive: true });
  }

  const target = ytId ? `https://www.youtube.com/watch?v=${ytId}` : isUrl ? trimmed : `ytsearch1:${trimmed}`;
  const cookiesPath = ensureCookiesFile();
  const useCookies = hasUsableYouTubeCookies(cookiesPath) && Date.now() >= ytCookiesDegradedUntil;
  const hasProxy = getYtDlpProxyArgs().length > 0;

  // Si YouTube ya rechazó ytdl-core + InnerTube en modo audio sin cookies útiles ni proxy,
  // saltamos directo a SoundCloud para no gastar 30-50s contra el bot-wall de YouTube.
  if (audioOnly && ytId && !useCookies && !hasProxy) {
    const scEarly = await downloadAudioViaSoundCloudFallback(trimmed, ytId, binaryPath, defaultCaption);
    if (scEarly) return scEarly;
  }

  let attempt = await runYtDlpYouTubeAttempt({
    binaryPath,
    target,
    audioOnly,
    cookiesPath: useCookies ? cookiesPath : undefined,
    poToken: useCookies || !ytId ? null : await mintPoTokenForVideo(ytId),
    defaultCaption,
  });

  if (attempt.result) return attempt.result;

  const firstStderr = attempt.stderr || "";
  const blockedByVerification = firstStderr.includes("Sign in to confirm") || firstStderr.includes("bot");
  const timedOutWithCookies = Boolean(attempt.error?.killed) || /timed? ?out|ETIMEDOUT/i.test(firstStderr);

  if (useCookies && (blockedByVerification || timedOutWithCookies)) {
    ytCookiesDegradedUntil = Date.now() + YT_COOKIES_COOLDOWN_MS;
    console.warn(
      "[Media Service] yt-dlp con cookies falló o hizo timeout; pausando cookies de YouTube 30m y pasando a respaldo."
    );
    if (!audioOnly) {
      attempt = await runYtDlpYouTubeAttempt({
        binaryPath,
        target,
        audioOnly,
        poToken: ytId ? await mintPoTokenForVideo(ytId) : null,
        defaultCaption,
      });
      if (attempt.result) return attempt.result;
    }
  }

  const stderr = attempt.stderr || "";
  const mediaType = audioOnly ? "audio" : "video";
  const mediaName = audioOnly ? "El audio" : "El video";

  if (stderr.includes("larger than max-filesize") || stderr.includes("File is larger than")) {
    return {
      type: mediaType,
      errorNotice: `❌ ${mediaName} excede el límite de 50 MB permitido por WhatsApp.`,
    };
  }

  if (/Private video|This video is private/i.test(stderr)) {
    return {
      type: mediaType,
      errorNotice: "❌ El video es privado y no se puede descargar.",
    };
  }

  // En modo audio (!mp3), si YouTube bloqueó o falló la IP de Render, intentar SoundCloud vía oEmbed/búsqueda
  if (audioOnly) {
    const scFallback = await downloadAudioViaSoundCloudFallback(trimmed, ytId, binaryPath, defaultCaption);
    if (scFallback) return scFallback;
  }

  if (/Video unavailable|This video is unavailable|has been removed/i.test(stderr)) {
    return {
      type: mediaType,
      errorNotice: "❌ El video no está disponible o fue eliminado de YouTube.",
    };
  }

  if (blockedByVerification || stderr.includes("Sign in to confirm") || stderr.includes("bot")) {
    console.error(`[Media Service] Bloqueo de verificación YouTube (${mediaType}):`, {
      message: attempt.error?.message,
      stderr,
    });
    return {
      type: mediaType,
      errorNotice: audioOnly
        ? "⚠️ *Bloqueo de YouTube en el servidor:*\nYouTube bloqueó la IP del servidor y tampoco encontré esa pista en el respaldo alternativo. Probá con el nombre de la canción (`!mp3 artista tema`) o actualizá `COOKIES_TXT` / `YTDLP_PROXY` en Render."
        : "⚠️ *Bloqueo de YouTube en el servidor:*\nYouTube bloqueó la descarga desde la IP del servidor. Podés actualizar `COOKIES_TXT` / `YOUTUBE_COOKIES`, o configurar `YTDLP_PROXY` / `COBALT_API_URL` en Render.",
    };
  }

  console.error(`[Media Service] Error al descargar ${mediaType} de YouTube:`, {
    message: attempt.error?.message,
    stderr,
  });
  return null;
}

export async function downloadYouTubeVideo(
  input: string,
  defaultCaption?: string
): Promise<MediaDownloadResult | null> {
  return downloadYouTubeWithYtDlp(input, false, defaultCaption);
}

export async function downloadYouTubeAudio(
  input: string,
  defaultCaption?: string
): Promise<MediaDownloadResult | null> {
  return downloadYouTubeWithYtDlp(input, true, defaultCaption);
}

export async function downloadTikTok(rawUrl: string): Promise<MediaDownloadResult | null> {
  const url = rawUrl.trim();
  if (!/tiktok\.com/i.test(url)) return null;

  try {
    const response = await axios.post(
      "https://www.tikwm.com/api/",
      new URLSearchParams({ url, count: "12", cursor: "0", web: "1", hd: "1" }),
      {
        headers: {
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        },
        timeout: 15000,
      }
    );

    const data = response.data;
    if (data?.code === 0 && data?.data) {
      let playUrl = data.data.play || data.data.hdplay;
      if (playUrl && playUrl.startsWith("/")) {
        playUrl = `https://www.tikwm.com${playUrl}`;
      }
      if (playUrl) {
        return {
          url: playUrl,
          type: "video",
          caption: data.data.title || "Acá tenés el TikTok",
        };
      }
    }
  } catch (error) {
    console.error("[Media Service] Falló TikWM, intentando respaldo con yt-dlp:", error);
  }

  return await downloadWithYtDlp(url, "Acá tenés el TikTok");
}

export async function downloadFacebook(rawUrl: string): Promise<MediaDownloadResult | null> {
  const url = rawUrl.trim();
  if (!/(?:facebook\.com|fb\.watch)/i.test(url)) return null;

  return await downloadWithYtDlp(url, "Acá tenés el video de Facebook");
}

export async function downloadTwitter(rawUrl: string): Promise<MediaDownloadResult | null> {
  const url = rawUrl.trim();
  if (!/(?:twitter\.com|x\.com)/i.test(url)) return null;

  const dlResult = await downloadWithYtDlp(url, "Acá tenés el video de X/Twitter");
  if (dlResult && dlResult.buffer) {
    return dlResult;
  }

  const match = url.match(/(?:twitter\.com|x\.com)\/(?:[a-zA-Z0-9_]+)\/status\/(\d+)/i);
  if (match) {
    const tweetId = match[1];
    try {
      const res = await axios.get(`https://api.fxtwitter.com/i/status/${tweetId}`, {
        headers: {
          "User-Agent": "TelegramBot (like TwitterBot)",
        },
        timeout: 10000,
      });

      const tweet = res.data?.tweet;
      if (tweet?.media?.photos && tweet.media.photos.length > 0) {
        return {
          url: tweet.media.photos[0].url,
          type: "image",
          caption: tweet.text ? `"${tweet.text.slice(0, 150)}..."` : "Acá tenés la imagen de X/Twitter",
        };
      }

      if (tweet?.media?.videos && tweet.media.videos.length > 0) {
        return {
          url: tweet.media.videos[0].url,
          type: "video",
          caption: tweet.text ? `"${tweet.text.slice(0, 150)}..."` : "Acá tenés el video de X/Twitter",
        };
      }
    } catch {
      // noop
    }
  }

  return dlResult;
}

function getInstagramCookieHeader(): string {
  const cookiesPath = ensureCookiesFile();
  const pairs: string[] = [];
  const seen = new Set<string>();

  const addPair = (name: string, val: string) => {
    const cleanName = name.trim();
    const cleanVal = val.trim();
    if (!cleanName || !cleanVal || seen.has(cleanName)) return;
    seen.add(cleanName);
    pairs.push(`${cleanName}=${cleanVal}`);
  };

  const rawEnv = (process.env.INSTAGRAM_COOKIES || "").trim();
  if (rawEnv) {
    const decoded = (rawEnv.startsWith("base64:")
      ? Buffer.from(rawEnv.slice(7), "base64").toString("utf-8")
      : rawEnv
    )
      .replace(/\\n/g, "\n")
      .replace(/\\t/g, "\t");

    if (decoded.includes("\t")) {
      for (const line of decoded.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || (trimmed.startsWith("#") && !trimmed.startsWith("#HttpOnly_"))) continue;
        const parts = trimmed.replace(/^#HttpOnly_/, "").split("\t");
        if (parts.length >= 7 && /instagram\.com/i.test(parts[0])) {
          addPair(parts[5], parts[6]);
        }
      }
    } else {
      for (const pair of decoded.split(";")) {
        const eqIdx = pair.indexOf("=");
        if (eqIdx > 0) {
          addPair(pair.slice(0, eqIdx), pair.slice(eqIdx + 1));
        }
      }
    }
  }

  if (fs.existsSync(cookiesPath)) {
    try {
      const content = fs.readFileSync(cookiesPath, "utf-8");
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || (trimmed.startsWith("#") && !trimmed.startsWith("#HttpOnly_"))) continue;
        const parts = trimmed.replace(/^#HttpOnly_/, "").split("\t");
        if (parts.length >= 7 && /instagram\.com/i.test(parts[0])) {
          addPair(parts[5], parts[6]);
        }
      }
    } catch {}
  }

  return pairs.join("; ");
}

function isInstagramHost(targetUrl: string): boolean {
  try {
    const host = new URL(targetUrl).hostname.toLowerCase();
    return host === "instagram.com" || host.endsWith(".instagram.com") || host === "instagr.am" || host.endsWith(".instagr.am");
  } catch {
    return false;
  }
}

const INSTAGRAM_SHORTCODE_RE = /(?:instagram\.com|instagr\.am)\/(?:[a-zA-Z0-9._]+\/)?(?:reel|reels|p|tv)\/([a-zA-Z0-9_-]+)/i;

/**
 * Si Instagram redirige a `/accounts/login/?next=...`, extrae y valida la URL de destino real
 * para no perder el shortcode al limpiar los query params.
 */
export function unwrapInstagramLoginNext(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    if (!isInstagramHost(trimmed)) return trimmed;
    if (!/\/accounts\/login/i.test(parsed.pathname)) return trimmed;

    const nextParam = parsed.searchParams.get("next");
    if (!nextParam) return trimmed;

    const resolvedNext = nextParam.startsWith("http")
      ? nextParam
      : new URL(nextParam, "https://www.instagram.com").toString();

    if (isSafePublicUrl(resolvedNext) && isInstagramHost(resolvedNext)) {
      return resolvedNext;
    }
  } catch {}
  return trimmed;
}

export async function resolveInstagramRedirects(rawUrl: string): Promise<string> {
  const initial = unwrapInstagramLoginNext(rawUrl);
  if (!/(?:instagram\.com|instagr\.am)\/share\//i.test(initial) && !/ig\.me\//i.test(initial)) {
    return initial;
  }
  if (!isSafePublicUrl(initial)) return initial;

  const igCookie = isInstagramHost(initial) ? getInstagramCookieHeader() : "";
  let currentUrl = initial;

  for (let hop = 0; hop < 6; hop++) {
    if (!isSafePublicUrl(currentUrl)) break;
    try {
      const res = await axios.get(currentUrl, {
        maxRedirects: 0,
        timeout: 8000,
        maxContentLength: 512 * 1024,
        validateStatus: (status: number) => status >= 200 && status < 400,
        headers: {
          "User-Agent": DEFAULT_BROWSER_UA,
          "Accept-Language": "en-US,en;q=0.9",
          ...(igCookie && isInstagramHost(currentUrl) ? { Cookie: igCookie } : {}),
        },
      });

      const location = typeof res.headers?.location === "string" ? res.headers.location : "";
      if (!location || res.status < 300 || res.status >= 400) {
        break;
      }

      const nextRaw = new URL(location, currentUrl).toString();
      if (!isSafePublicUrl(nextRaw)) {
        break;
      }

      const unwrapped = unwrapInstagramLoginNext(nextRaw);
      currentUrl = unwrapped;

      if (INSTAGRAM_SHORTCODE_RE.test(currentUrl)) {
        return currentUrl;
      }
    } catch {
      break;
    }
  }

  return unwrapInstagramLoginNext(currentUrl);
}

export function normalizeInstagramUrl(rawUrl: string): string {
  const url = unwrapInstagramLoginNext(rawUrl.trim());

  // 1. Preservar enlaces /share/ sin corromper el token de compartir en un shortcode inexistente
  if (/(?:instagram\.com|instagr\.am)\/share\//i.test(url)) {
    try {
      const parsed = new URL(url);
      parsed.search = "";
      return parsed.toString();
    } catch {
      return url;
    }
  }

  // 2. Normalizar reels plural
  const reelsMatch = url.match(/(?:instagram\.com|instagr\.am)\/(?:[a-zA-Z0-9._]+\/)?reels\/([a-zA-Z0-9_-]+)/i);
  if (reelsMatch) {
    return `https://www.instagram.com/reel/${reelsMatch[1]}/`;
  }

  // 3. Normalizar reel singular, post o tv
  const standardMatch = url.match(/(?:instagram\.com|instagr\.am)\/(?:[a-zA-Z0-9._]+\/)?(reel|p|tv)\/([a-zA-Z0-9_-]+)/i);
  if (standardMatch) {
    return `https://www.instagram.com/${standardMatch[1].toLowerCase()}/${standardMatch[2]}/`;
  }

  // 4. Limpiar query params de tracking si es instagram
  try {
    const parsed = new URL(url);
    if (parsed.hostname.includes("instagram.com") || parsed.hostname.includes("instagr.am")) {
      parsed.search = "";
      return parsed.toString();
    }
  } catch {
    // Si falla el parseo, devolver url limpia
  }

  return url;
}

const DEFAULT_BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (raw, dec) => {
      const code = Number(dec);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : raw;
    })
    .replace(/&#x([0-9a-f]+);/gi, (raw, hex) => {
      const code = parseInt(hex, 16);
      return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : raw;
    });
}

async function fetchSafeBuffer(
  targetUrl: string,
  maxBytes: number,
  timeoutMs: number,
  expectedContentTypePrefix?: string
): Promise<Buffer | null> {
  if (!isSafePublicUrl(targetUrl)) return null;
  try {
    const res = await axios.get(targetUrl, {
      responseType: "arraybuffer",
      timeout: timeoutMs,
      maxContentLength: maxBytes,
      maxBodyLength: maxBytes,
      maxRedirects: 5,
      beforeRedirect: (options: any) => {
        const nextUrl = options?.href || (options?.host ? `${options.protocol || "https:"}//${options.host}${options.path || ""}` : "");
        if (nextUrl && !isSafePublicUrl(nextUrl)) {
          throw new Error("Redirección bloqueada por política SSRF.");
        }
      },
      headers: {
        "User-Agent": DEFAULT_BROWSER_UA,
      },
    });

    if (expectedContentTypePrefix) {
      const contentType = String(res.headers?.["content-type"] || "").toLowerCase();
      if (!contentType.startsWith(expectedContentTypePrefix)) {
        return null;
      }
    }

    const buffer = Buffer.from(res.data);
    return buffer.length > 0 ? buffer : null;
  } catch {
    return null;
  }
}

function extractInstagramEmbedCaption(html: string): string | undefined {
  const captionMatch = html.match(/<div class=["']Caption["'][^>]*>([\s\S]*?)<div class=["']CaptionComments["']/i);
  const rawCaption = captionMatch?.[1];
  if (!rawCaption) return undefined;
  const cleaned = decodeHtmlEntities(
    rawCaption
      .replace(/<a class=["']CaptionUsername["'][^>]*>([^<]*)<\/a>/i, "@$1: ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
  return cleaned || undefined;
}

function decodeEscapedMediaUrl(raw: string): string {
  return decodeHtmlEntities(
    raw
      .replace(/\\\\\//g, "/")
      .replace(/\\\//g, "/")
      .replace(/\\u0026/gi, "&")
      .replace(/\\u003d/gi, "=")
  );
}

export function extractInstagramEmbedMedia(
  html: string
): { type: "video" | "image"; mediaUrl: string; caption?: string } | null {
  const caption = extractInstagramEmbedCaption(html);

  const videoMatch =
    html.match(/\\"video_url\\"\s*:\s*\\"([^"\\]+)\\"/) ||
    html.match(/"video_url"\s*:\s*"([^"]+)"/) ||
    html.match(/\\"video_versions\\"\s*:\s*\[\s*\{[^}]*?\\"url\\"\s*:\s*\\"([^"\\]+)\\"/) ||
    html.match(/"video_versions"\s*:\s*\[\s*\{[^}]*?"url"\s*:\s*"([^"]+)"/);
  if (videoMatch?.[1]) {
    const decodedVideoUrl = decodeEscapedMediaUrl(videoMatch[1]);
    if (decodedVideoUrl && isSafePublicUrl(decodedVideoUrl)) {
      return { type: "video", mediaUrl: decodedVideoUrl, caption };
    }
  }

  const imgTag = html.match(/<img[^>]*class=["'][^"']*EmbeddedMediaImage[^"']*["'][^>]*>/i)?.[0];
  if (imgTag) {
    let bestUrl = "";
    let bestWidth = 0;

    const srcsetRaw = imgTag.match(/\ssrcset=["']([^"']+)["']/i)?.[1];
    if (srcsetRaw) {
      const decodedSrcset = decodeHtmlEntities(srcsetRaw);
      for (const match of decodedSrcset.matchAll(/(https?:\/\/[^\s,"']+)\s+(\d+)w/gi)) {
        const width = Number(match[2]) || 0;
        if (width > bestWidth) {
          bestWidth = width;
          bestUrl = match[1];
        }
      }
    }

    if (!bestUrl) {
      const srcRaw = imgTag.match(/\ssrc=["']([^"']+)["']/i)?.[1];
      if (srcRaw) {
        bestUrl = decodeHtmlEntities(srcRaw);
      }
    }

    if (bestUrl && isSafePublicUrl(bestUrl)) {
      return { type: "image", mediaUrl: bestUrl, caption };
    }
  }

  const displayMatch =
    html.match(/\\"display_url\\"\s*:\s*\\"([^"\\]+)\\"/) ||
    html.match(/"display_url"\s*:\s*"([^"]+)"/);
  if (displayMatch?.[1]) {
    const decodedImgUrl = decodeEscapedMediaUrl(displayMatch[1]);
    if (decodedImgUrl && isSafePublicUrl(decodedImgUrl)) {
      return { type: "image", mediaUrl: decodedImgUrl, caption };
    }
  }

  return null;
}

function extractMetaTag(html: string, prop: string): string | null {
  const escaped = prop.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match =
    html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`, "i")) ||
    html.match(new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`, "i"));
  return match?.[1] ? decodeHtmlEntities(match[1]).trim() : null;
}

async function fetchInstagramGraphQl(shortcode: string): Promise<MediaDownloadResult | null> {
  if (!shortcode || !/^[a-zA-Z0-9_-]+$/.test(shortcode)) return null;
  const igCookie = getInstagramCookieHeader();

  try {
    const body = new URLSearchParams({
      variables: JSON.stringify({ shortcode }),
      doc_id: "24368985919464652",
    }).toString();

    const res = await axios.post("https://www.instagram.com/graphql/query", body, {
      timeout: 8000,
      maxContentLength: 2 * 1024 * 1024,
      headers: {
        "User-Agent": DEFAULT_BROWSER_UA,
        "X-IG-App-ID": "936619743392459",
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept-Language": "en-US,en;q=0.9",
        Origin: "https://www.instagram.com",
        Referer: `https://www.instagram.com/p/${shortcode}/`,
        ...(igCookie ? { Cookie: igCookie } : {}),
      },
    });

    const node = res.data?.data?.xdt_shortcode_media;
    if (!node || typeof node !== "object") return null;

    const captionText: string | undefined =
      node?.edge_media_to_caption?.edges?.[0]?.node?.text?.trim() || undefined;

    const isVideoNode = Boolean(
      node.is_video ||
        node.video_url ||
        (Array.isArray(node.video_versions) && node.video_versions.length > 0)
    );
    const videoUrl: string | undefined =
      node.video_url ||
      (Array.isArray(node.video_versions) ? node.video_versions[0]?.url : undefined);
    if (videoUrl && isSafePublicUrl(videoUrl)) {
      const buf = await fetchSafeBuffer(videoUrl, MAX_WHATSAPP_BYTES, 30000, "video/");
      if (buf) {
        return {
          buffer: buf,
          type: "video",
          caption: captionText || "Acá tenés el video de Instagram",
        };
      }
    }

    if (isVideoNode) {
      return null;
    }

    const imgUrl: string | undefined =
      node.display_url ||
      node?.edge_sidecar_to_children?.edges?.[0]?.node?.display_url;
    if (imgUrl && isSafePublicUrl(imgUrl)) {
      const buf = await fetchSafeBuffer(imgUrl, 20 * 1024 * 1024, 20000, "image/");
      if (buf) {
        return {
          buffer: buf,
          type: "image",
          caption: captionText || "Acá tenés la imagen de Instagram",
        };
      }
    }
  } catch {}
  return null;
}

async function fetchInstagramViaEmbedProxies(normalizedUrl: string): Promise<MediaDownloadResult | null> {
  const match = normalizedUrl.match(/(?:instagram\.com|instagr\.am)\/(reel|p|tv)\/([a-zA-Z0-9_-]+)/i);
  if (!match) return null;

  const mediaKind = match[1].toLowerCase();
  const shortcode = match[2];
  const proxyCandidates = [
    `https://www.vxinstagram.com/${mediaKind}/${shortcode}/`,
    `https://www.kkinstagram.com/${mediaKind}/${shortcode}/`,
  ];

  const redirectGuard = (options: any) => {
    const nextUrl =
      options?.href ||
      (options?.host ? `${options.protocol || "https:"}//${options.host}${options.path || ""}` : "");
    if (nextUrl && !isSafePublicUrl(nextUrl)) {
      throw new Error("Redirección bloqueada por política SSRF.");
    }
  };

  for (const proxyUrl of proxyCandidates) {
    if (!isSafePublicUrl(proxyUrl)) continue;
    try {
      const res = await axios.get(proxyUrl, {
        timeout: 8000,
        maxContentLength: 2 * 1024 * 1024,
        maxRedirects: 4,
        beforeRedirect: redirectGuard,
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "en-US,en;q=0.9",
        },
      });

      const html = typeof res.data === "string" ? res.data : "";
      if (!html) continue;

      const caption = extractMetaTag(html, "og:description") || undefined;
      const videoUrl =
        extractMetaTag(html, "og:video:secure_url") ||
        extractMetaTag(html, "og:video:url") ||
        extractMetaTag(html, "og:video") ||
        extractMetaTag(html, "twitter:player:stream");

      if (videoUrl && isSafePublicUrl(videoUrl)) {
        const videoBuffer = await fetchSafeBuffer(videoUrl, MAX_WHATSAPP_BYTES, 30000, "video/");
        if (videoBuffer) {
          return {
            buffer: videoBuffer,
            type: "video",
            caption: caption || "Acá tenés el video de Instagram",
          };
        }
      }

      const imageUrl = extractMetaTag(html, "og:image");
      if (imageUrl && isSafePublicUrl(imageUrl)) {
        const imgBuffer = await fetchSafeBuffer(imageUrl, 20 * 1024 * 1024, 20000, "image/");
        if (imgBuffer) {
          return {
            buffer: imgBuffer,
            type: "image",
            caption: caption || "Acá tenés la imagen de Instagram",
          };
        }
      }
    } catch {}
  }

  return null;
}

export async function scrapeInstagramOg(url: string): Promise<MediaDownloadResult | null> {
  if (!isSafePublicUrl(url)) return null;

  const postMatch = url.match(/(?:instagram\.com|instagr\.am)\/(reel|p|tv)\/([a-zA-Z0-9_-]+)/i);
  const embedUrl = postMatch
    ? `https://www.instagram.com/${postMatch[1].toLowerCase()}/${postMatch[2]}/embed/captioned/`
    : null;
  const igCookie = isInstagramHost(url) ? getInstagramCookieHeader() : "";

  const redirectGuard = (options: any) => {
    const nextUrl = options?.href || (options?.host ? `${options.protocol || "https:"}//${options.host}${options.path || ""}` : "");
    if (nextUrl && !isSafePublicUrl(nextUrl)) {
      throw new Error("Redirección bloqueada por política SSRF.");
    }
  };

  const [ogRes, embedRes] = await Promise.allSettled([
    axios.get(url, {
      headers: {
        "User-Agent": igCookie
          ? DEFAULT_BROWSER_UA
          : "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
        "Accept-Language": "en-US,en;q=0.9",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        ...(igCookie ? { Cookie: igCookie } : {}),
      },
      timeout: 15000,
      maxContentLength: 5 * 1024 * 1024,
      maxRedirects: 5,
      beforeRedirect: redirectGuard,
    }),
    embedUrl && isSafePublicUrl(embedUrl)
      ? axios.get(embedUrl, {
          headers: {
            "User-Agent": DEFAULT_BROWSER_UA,
            "Accept-Language": "en-US,en;q=0.9",
            ...(igCookie ? { Cookie: igCookie } : {}),
          },
          timeout: 15000,
          maxContentLength: 5 * 1024 * 1024,
          maxRedirects: 5,
          beforeRedirect: redirectGuard,
        })
      : Promise.resolve(null),
  ]);

  const html = ogRes.status === "fulfilled" && typeof ogRes.value.data === "string" ? ogRes.value.data : "";
  const embedHtml =
    embedRes.status === "fulfilled" && embedRes.value && typeof embedRes.value.data === "string"
      ? embedRes.value.data
      : "";

  const descMatch = html
    ? html.match(/<meta\s+(?:property|name)=["']og:description["']\s+content=["']([^"']+)["']/i) ||
      html.match(/content=["']([^"']+)["']\s+(?:property|name)=["']og:description["']/i)
    : null;
  const ogCaption = descMatch ? decodeHtmlEntities(descMatch[1]).trim() : undefined;

  // 1. Priorizar video si el post tiene og:video
  const videoMatch = html
    ? html.match(/<meta\s+(?:property|name)=["']og:video(?::secure_url)?["']\s+content=["']([^"']+)["']/i) ||
      html.match(/content=["']([^"']+)["']\s+(?:property|name)=["']og:video(?::secure_url)?["']/i)
    : null;

  if (videoMatch?.[1]) {
    const videoUrl = decodeHtmlEntities(videoMatch[1]);
    const videoBuffer = await fetchSafeBuffer(videoUrl, MAX_WHATSAPP_BYTES, 30000);
    if (videoBuffer) {
      return {
        buffer: videoBuffer,
        type: "video",
        caption: ogCaption || "Acá tenés el video de Instagram",
      };
    }
  }

  // 2. Para videos o fotos en embed/captioned (evita recorte 1:1 de og:image)
  if (embedHtml) {
    const embedMedia = extractInstagramEmbedMedia(embedHtml);
    if (embedMedia) {
      if (embedMedia.type === "video") {
        const vidBuffer = await fetchSafeBuffer(embedMedia.mediaUrl, MAX_WHATSAPP_BYTES, 30000);
        if (vidBuffer) {
          return {
            buffer: vidBuffer,
            type: "video",
            caption: embedMedia.caption || ogCaption || "Acá tenés el video de Instagram",
          };
        }
      } else {
        const imgBuffer = await fetchSafeBuffer(embedMedia.mediaUrl, 20 * 1024 * 1024, 20000, "image/");
        if (imgBuffer) {
          return {
            buffer: imgBuffer,
            type: "image",
            caption: embedMedia.caption || ogCaption || "Acá tenés la imagen de Instagram",
          };
        }
      }
    }
  }

  // 3. Segundo intento sin recorte via /media/?size=l (para /p/ y /tv/)
  if (postMatch && postMatch[1].toLowerCase() !== "reel") {
    const mediaEndpoint = `https://www.instagram.com/p/${postMatch[2]}/media/?size=l`;
    const mediaBuffer = await fetchSafeBuffer(mediaEndpoint, 20 * 1024 * 1024, 20000, "image/");
    if (mediaBuffer) {
      return {
        buffer: mediaBuffer,
        type: "image",
        caption: ogCaption || "Acá tenés la imagen de Instagram",
      };
    }
  }

  // 4. Fallback final con og:image si los endpoints anteriores fallaron
  const imageMatch = html
    ? html.match(/<meta\s+(?:property|name)=["']og:image["']\s+content=["']([^"']+)["']/i) ||
      html.match(/content=["']([^"']+)["']\s+(?:property|name)=["']og:image["']/i)
    : null;

  if (imageMatch?.[1]) {
    const imageUrl = decodeHtmlEntities(imageMatch[1]);
    const imgBuffer = await fetchSafeBuffer(imageUrl, 20 * 1024 * 1024, 20000, "image/");
    if (imgBuffer) {
      return {
        buffer: imgBuffer,
        type: "image",
        caption: ogCaption || "Acá tenés la imagen de Instagram",
      };
    }
  }

  return null;
}

export async function downloadInstagram(rawUrl: string): Promise<MediaDownloadResult | null> {
  const resolvedUrl = await resolveInstagramRedirects(rawUrl);
  const url = normalizeInstagramUrl(resolvedUrl);
  if (!/(?:instagram\.com|instagr\.am)/i.test(url)) return null;

  const shortcodeMatch = url.match(/(?:instagram\.com|instagr\.am)\/(?:reel|p|tv)\/([a-zA-Z0-9_-]+)/i);
  const shortcode = shortcodeMatch?.[1];
  const isReelUrl = /\/(?:reel|reels)\//i.test(url);
  let fallbackImage: MediaDownloadResult | null = null;

  const pickResult = (res: MediaDownloadResult | null): MediaDownloadResult | null => {
    if (!res || (!res.buffer && !res.url)) return null;
    if (res.type === "video" || !isReelUrl) {
      return res;
    }
    if (!fallbackImage) {
      fallbackImage = res;
    }
    return null;
  };

  // 1. Intentar con yt-dlp usando la URL normalizada
  const dlResult = pickResult(await downloadWithYtDlp(url, "Acá tenés el contenido de Instagram"));
  if (dlResult) return dlResult;

  // 2. Si yt-dlp falló, intentar GraphQL web de Instagram (útil cuando WhatsApp no genera preview)
  if (shortcode) {
    const gqlResult = pickResult(await fetchInstagramGraphQl(shortcode));
    if (gqlResult) return gqlResult;
  }

  // 3. Scraper de OpenGraph + embed/captioned + /media/?size=l
  const ogResult = pickResult(await scrapeInstagramOg(url));
  if (ogResult) return ogResult;

  // 4. Proxies OpenGraph de respaldo (vxinstagram / kkinstagram) cuando Render no tiene preview ni cookies
  const proxyResult = pickResult(await fetchInstagramViaEmbedProxies(url));
  if (proxyResult) return proxyResult;

  // 5. Fallback con Cobalt si está configurado
  const cobaltResult = pickResult(await downloadWithCobalt(url));
  if (cobaltResult) return cobaltResult;

  if (fallbackImage) {
    const img: MediaDownloadResult = fallbackImage;
    return {
      ...img,
      caption: img.caption
        ? `⚠️ No pude descargar el video, te dejo la portada:\n${img.caption}`
        : "⚠️ No pude descargar el video, te dejo la portada.",
    };
  }

  // 6. Si todas las opciones fallan
  const hasIgCookies = Boolean(getInstagramCookieHeader());
  console.warn("[Media Service] Instagram agotó yt-dlp, GraphQL, OpenGraph, proxies y Cobalt para:", url.split("?")[0]);
  return {
    type: "video",
    errorNotice: hasIgCookies
      ? "⚠️ *No se pudo descargar de Instagram:*\nLa publicación es privada, fue eliminada o restringió la descarga para la sesión actual."
      : "⚠️ *No se pudo descargar de Instagram:*\nEsta publicación no tiene vista previa pública (restricción de edad/audiencia o login). Configurá `INSTAGRAM_COOKIES` en Render o `cookies.txt` para desbloquear estos enlaces.",
  };
}

export async function downloadWithCobalt(
  rawUrl: string,
  options?: { audioOnly?: boolean }
): Promise<MediaDownloadResult | null> {
  const url = rawUrl.trim();
  const instances = process.env.COBALT_API_URL
    ? [process.env.COBALT_API_URL]
    : [];

  if (instances.length === 0) return null;

  const isAudio = options?.audioOnly ?? false;

  for (const instance of instances) {
    try {
      const payload: Record<string, any> = {
        url,
        filenameStyle: "basic",
      };

      if (isAudio) {
        payload.downloadMode = "audio";
        payload.audioFormat = "mp3";
      } else {
        payload.videoQuality = "720";
      }

      const res = await axios.post(
        instance,
        payload,
        {
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            "User-Agent": "EmpyBot/1.0",
          },
          timeout: 6000,
        }
      );

      const data = res.data;
      if (data?.url) {
        return {
          url: data.url,
          type: isAudio ? "audio" : "video",
          caption: isAudio ? "Audio descargado" : "Acá tenés tu video descargado",
        };
      } else if (data?.picker && Array.isArray(data.picker) && data.picker.length > 0) {
        const first = data.picker[0];
        return {
          url: first.url,
          type: first.type === "photo" ? "image" : (isAudio ? "audio" : "video"),
          caption: "Acá tenés el contenido descargado",
        };
      }
    } catch (err: any) {
      console.warn("[Media Service] Cobalt falló:", err?.response?.status || err?.message);
    }
  }

  return null;
}

export async function downloadUniversalMedia(rawUrl: string): Promise<MediaDownloadResult | null> {
  const url = rawUrl.trim();

  if (!isSafePublicUrl(url)) {
    return {
      type: "video",
      errorNotice: "❌ URL no permitida por razones de seguridad.",
    };
  }

  // 1. YouTube
  if (/(?:youtube\.com|youtu\.be)/i.test(url)) {
    return await downloadYouTubeVideo(url);
  }

  // 2. Handlers específicos optimizados por plataforma (alta velocidad)
  if (/tiktok\.com/i.test(url)) {
    const res = await downloadTikTok(url);
    if (res) return res;
  }

  if (/(?:twitter\.com|x\.com)/i.test(url)) {
    const res = await downloadTwitter(url);
    if (res) return res;
  }

  if (/(?:facebook\.com|fb\.watch)/i.test(url)) {
    const res = await downloadFacebook(url);
    if (res) return res;
  }

  if (/(?:instagram\.com|instagr\.am)/i.test(url)) {
    return await downloadInstagram(url);
  }

  // 2. Intentar con instancia privada de Cobalt si está configurada
  const cobaltResult = await downloadWithCobalt(url);
  if (cobaltResult) {
    return cobaltResult;
  }

  // 3. Fallback universal con yt-dlp
  return await downloadWithYtDlp(url);
}