import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";
import { z } from "zod";
import { clearAuthFromDb } from "./services/db/auth-sync.service.js";
import { renderAdminLoginHtml, renderAdminDashboardHtml } from "./views/admin-panel.view.js";

export interface BotController {
  suspend: () => Promise<void>;
  resume: () => Promise<void>;
  unlink: () => Promise<void>;
  isSuspended: () => boolean;
}

let botController: BotController | null = null;

export function registerBotController(controller: BotController) {
  botController = controller;
}

interface ServerState {
  isConnected: boolean;
  isSuspended: boolean;
  userPhone?: string;
  userName?: string;
  qrCode?: string;
  qrGeneratedAt?: Date;
  lastConnectedAt?: Date;
  waVersion?: string;
  lastDisconnectCode?: number;
  lastDisconnectReason?: string;
}

const state: ServerState = {
  isConnected: false,
  isSuspended: false,
};

export function updateServerBotState(partial: Partial<ServerState>) {
  Object.assign(state, partial);
}

function formatUptime(seconds: number): string {
  const d = Math.floor(seconds / (3600 * 24));
  const h = Math.floor((seconds % (3600 * 24)) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const parts = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0) parts.push(`${h}h`);
  if (m > 0) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return parts.join(" ");
}

function isConstantTimeMatch(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

const IS_ADMIN_AUTH_CONFIGURED = Boolean(process.env.ADMIN_PASSWORD || process.env.RESET_AUTH_SECRET);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || process.env.RESET_AUTH_SECRET || "";

if (!IS_ADMIN_AUTH_CONFIGURED) {
  console.warn(
    "[Server Security] 🔒 ADMIN_PASSWORD no está configurado en .env. El panel administrativo web permanece deshabilitado por seguridad (Fail-Closed)."
  );
}

const SERVER_SESSION_SECRET = crypto.randomBytes(32);
const ADMIN_SESSION_TOKEN = IS_ADMIN_AUTH_CONFIGURED
  ? crypto.createHmac("sha256", SERVER_SESSION_SECRET).update(ADMIN_PASSWORD).digest("hex")
  : "";

const LoginPayloadSchema = z.object({
  password: z.string().min(1).max(256),
});

function parseCookies(req: http.IncomingMessage): Record<string, string> {
  const list: Record<string, string> = {};
  const rc = req.headers.cookie;
  if (rc) {
    rc.split(";").forEach((cookie) => {
      const parts = cookie.split("=");
      const key = parts.shift()?.trim();
      if (key) {
        list[key] = decodeURIComponent(parts.join("="));
      }
    });
  }
  return list;
}

function isSameOriginRequest(req: http.IncomingMessage, host: string): boolean {
  const origin = req.headers.origin || req.headers.referer;
  if (!origin) {
    const cookies = parseCookies(req);
    if (cookies.admin_session && req.method && !["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      return false;
    }
    return true;
  }
  try {
    const originUrl = new URL(origin);
    return originUrl.host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

function checkAdminAuth(req: http.IncomingMessage, _parsedUrl: URL): boolean {
  if (!IS_ADMIN_AUTH_CONFIGURED || !ADMIN_PASSWORD) {
    return false;
  }
  const cookies = parseCookies(req);
  if (cookies.admin_session && isConstantTimeMatch(cookies.admin_session, ADMIN_SESSION_TOKEN)) {
    return true;
  }
  const token =
    (req.headers["x-reset-token"] as string) ||
    (req.headers["authorization"]?.replace(/^Bearer\s+/i, "")) ||
    "";
  if (token && (isConstantTimeMatch(token, ADMIN_PASSWORD) || isConstantTimeMatch(token, ADMIN_SESSION_TOKEN))) {
    return true;
  }
  return false;
}

function parseJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 50000) {
        req.destroy();
        resolve({});
      }
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body));
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

const MAX_RATE_LIMIT_KEYS = 2000;
function pruneRateLimitMap(map: Map<string, { count: number; resetAt: number }>, now: number) {
  if (map.size <= MAX_RATE_LIMIT_KEYS) return;
  for (const [key, val] of map.entries()) {
    if (now > val.resetAt) map.delete(key);
  }
  if (map.size > MAX_RATE_LIMIT_KEYS) {
    const keysToDelete = Array.from(map.keys()).slice(0, 500);
    for (const k of keysToDelete) map.delete(k);
  }
}

// Rate Limiter estricto para intentos de login (máx 5 intentos en 15 minutos)
const loginAttempts = new Map<string, { count: number; resetAt: number }>();
function isLoginRateLimited(ip: string, maxAttempts = 5, windowMs = 15 * 60 * 1000): boolean {
  const now = Date.now();
  pruneRateLimitMap(loginAttempts, now);
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + windowMs });
    return false;
  }
  entry.count++;
  return entry.count > maxAttempts;
}

// Rate Limiter por IP para el servidor web (máx 60 req/min por IP)
const ipRequestCounts = new Map<string, { count: number; resetAt: number }>();
function isIpRateLimited(ip: string, maxRequests = 60, windowMs = 60000): boolean {
  const now = Date.now();
  pruneRateLimitMap(ipRequestCounts, now);
  const entry = ipRequestCounts.get(ip);
  if (!entry || now > entry.resetAt) {
    ipRequestCounts.set(ip, { count: 1, resetAt: now + windowMs });
    return false;
  }
  entry.count++;
  return entry.count > maxRequests;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");

const STATIC_MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".ico": "image/x-icon",
};

interface SecurityHeaderOptions {
  allowQrCdn?: boolean;
  isHttps?: boolean;
  noStore?: boolean;
}

function isHttpsRequest(req: http.IncomingMessage): boolean {
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0]?.trim().toLowerCase();
  return process.env.NODE_ENV === "production" || forwardedProto === "https";
}

function setSecurityHeaders(
  res: http.ServerResponse,
  contentType: string,
  options: SecurityHeaderOptions = {}
) {
  const scriptSrc = options.allowQrCdn
    ? "'self' https://cdnjs.cloudflare.com"
    : "'self'";

  res.setHeader("Content-Type", contentType);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
  if (options.isHttps) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  if (options.noStore) {
    res.setHeader("Cache-Control", "no-store");
  }
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'self'; script-src ${scriptSrc}; style-src 'self' https://fonts.googleapis.com 'unsafe-inline'; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: https:; connect-src 'self'; form-action 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self';`
  );
}

/**
 * Sirve de forma segura un archivo estático dentro de `PUBLIC_DIR` validando traversal, symlinks y whitelist MIME.
 */
async function tryServePublicFile(
  res: http.ServerResponse,
  method: string | undefined,
  pathname: string,
  isHttps: boolean
): Promise<boolean> {
  if (method !== "GET" && method !== "HEAD") {
    return false;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return false;
  }

  if (decodedPath.includes("\0") || decodedPath.includes("\\")) {
    return false;
  }

  const safeRelPath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
  if (!safeRelPath) {
    return false;
  }

  const segments = safeRelPath.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return false;
  }

  const resolvedPath = path.resolve(PUBLIC_DIR, safeRelPath);
  const publicPrefix = PUBLIC_DIR.endsWith(path.sep) ? PUBLIC_DIR : `${PUBLIC_DIR}${path.sep}`;
  if (!resolvedPath.startsWith(publicPrefix)) {
    return false;
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(STATIC_MIME_TYPES, ext)) {
    return false;
  }
  const mimeType = STATIC_MIME_TYPES[ext];

  let realPublicDir: string;
  let realFilePath: string;
  let lstat: fs.Stats;
  try {
    realPublicDir = fs.realpathSync(PUBLIC_DIR);
    lstat = fs.lstatSync(resolvedPath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return false;
    }
    realFilePath = fs.realpathSync(resolvedPath);
  } catch {
    return false;
  }

  const realPrefix = realPublicDir.endsWith(path.sep) ? realPublicDir : `${realPublicDir}${path.sep}`;
  if (!realFilePath.startsWith(realPrefix)) {
    return false;
  }

  let content: Buffer | null = null;
  if (method === "GET") {
    try {
      content = await fs.promises.readFile(realFilePath);
    } catch {
      return false;
    }
  }

  setSecurityHeaders(res, mimeType, { isHttps });
  res.setHeader("Cache-Control", ext === ".html" ? "no-cache" : "public, max-age=300");
  res.setHeader("Content-Length", String(content ? content.byteLength : lstat.size));
  res.writeHead(200);
  res.end(content ?? undefined);
  return true;
}

/**
 * Inicia el servidor HTTP para Render y monitores de Uptime.
 */
export function startHttpServer(port = Number(process.env.PORT) || 3000): http.Server {
  const server = http.createServer(async (req, res) => {
    const isHttps = isHttpsRequest(req);
    const socketIp = req.socket.remoteAddress || "127.0.0.1";
    const forwardedHeader = req.headers["x-forwarded-for"] as string;
    const hops = forwardedHeader ? forwardedHeader.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const clientIp = hops.length > 0 ? (hops[hops.length - 1] || socketIp) : socketIp;
    const rawIp = `${clientIp}#${socketIp}`;

    if (isIpRateLimited(rawIp)) {
      setSecurityHeaders(res, "application/json", { isHttps, noStore: true });
      res.writeHead(429);
      res.end(JSON.stringify({ error: "Demasiadas peticiones. Intenta más tarde." }));
      return;
    }

    const host = req.headers.host || "localhost";
    const parsedUrl = new URL(req.url || "/", `http://${host}`);
    const pathname = parsedUrl.pathname;

    // 1. Health check público para Render, UptimeRobot, cron-job.org
    if ((req.method === "GET" || req.method === "HEAD") && (pathname === "/health" || pathname === "/ping")) {
      setSecurityHeaders(res, "application/json", { isHttps, noStore: true });
      res.writeHead(200);
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      res.end(
        JSON.stringify({
          status: "ok",
          bot: "Empy Bot",
          connected: state.isConnected,
          suspended: state.isSuspended,
          uptime: formatUptime(process.uptime()),
          uptimeSeconds: Math.floor(process.uptime()),
          timestamp: new Date().toISOString(),
        })
      );
      return;
    }

    // Validación preventiva de CSRF para métodos que alteran estado
    if (req.method === "POST" && pathname.startsWith("/api/")) {
      if (!isSameOriginRequest(req, host)) {
        setSecurityHeaders(res, "application/json", { isHttps, noStore: true });
        res.writeHead(403);
        res.end(JSON.stringify({ error: "Origen no permitido (CSRF check fallido)." }));
        return;
      }
    }

    // 2. API: Login con contraseña
    if (req.method === "POST" && pathname === "/api/login") {
      setSecurityHeaders(res, "application/json", { isHttps, noStore: true });
      if (!IS_ADMIN_AUTH_CONFIGURED) {
        res.writeHead(503);
        res.end(JSON.stringify({ error: "Panel de administración deshabilitado por seguridad (ADMIN_PASSWORD no configurado)." }));
        return;
      }
      if (isLoginRateLimited(rawIp)) {
        res.writeHead(429);
        res.end(JSON.stringify({ error: "Demasiados intentos fallidos. Intenta nuevamente en 15 minutos." }));
        return;
      }
      const rawBody = await parseJsonBody(req);
      const parsedPayload = LoginPayloadSchema.safeParse(rawBody);
      if (!parsedPayload.success) {
        res.writeHead(400);
        res.end(JSON.stringify({ error: "Formato de contraseña inválido." }));
        return;
      }
      const provided = parsedPayload.data.password;
      if (isConstantTimeMatch(provided, ADMIN_PASSWORD)) {
        loginAttempts.delete(rawIp);
        const secureFlag = isHttps ? "; Secure" : "";
        res.setHeader("Set-Cookie", `admin_session=${ADMIN_SESSION_TOKEN}; Path=/; HttpOnly; SameSite=Strict${secureFlag}; Max-Age=86400`);
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, message: "Acceso autorizado." }));
      } else {
        res.writeHead(401);
        res.end(JSON.stringify({ error: "Contraseña incorrecta." }));
      }
      return;
    }

    // 3. API: Logout
    if (req.method === "POST" && pathname === "/api/logout") {
      setSecurityHeaders(res, "application/json", { isHttps, noStore: true });
      const secureFlag = isHttps ? "; Secure" : "";
      res.setHeader("Set-Cookie", `admin_session=; Path=/; HttpOnly; SameSite=Strict${secureFlag}; Max-Age=0`);
      res.writeHead(200);
      res.end(JSON.stringify({ success: true }));
      return;
    }

    // 4. API: Estado en vivo del bot
    if (req.method === "GET" && pathname === "/api/bot/status") {
      setSecurityHeaders(res, "application/json", { isHttps, noStore: true });
      const isAuthorized = checkAdminAuth(req, parsedUrl);
      if (!isAuthorized) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: "No autorizado.", isAuthorized: false }));
        return;
      }
      res.writeHead(200);
      res.end(
        JSON.stringify({
          isConnected: state.isConnected,
          isSuspended: state.isSuspended,
          qrCode: !state.isSuspended ? state.qrCode : undefined,
          qrGeneratedAt: !state.isSuspended && state.qrGeneratedAt ? state.qrGeneratedAt.toISOString() : undefined,
          lastConnectedAt: state.lastConnectedAt ? state.lastConnectedAt.toISOString() : undefined,
          userPhone: state.userPhone,
          userName: state.userName,
          waVersion: state.waVersion,
          lastDisconnectCode: state.lastDisconnectCode,
          lastDisconnectReason: state.lastDisconnectReason,
          uptime: formatUptime(process.uptime()),
          uptimeSeconds: Math.floor(process.uptime()),
          heapMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
          targetGroup: process.env.GROUP_JID ? "Exclusivo" : "Global",
          isAuthorized: true,
        })
      );
      return;
    }

    // 5. API: Suspender / Apagar el Bot
    if (req.method === "POST" && pathname === "/api/bot/suspend") {
      setSecurityHeaders(res, "application/json", { isHttps, noStore: true });
      if (!checkAdminAuth(req, parsedUrl)) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: "No autorizado." }));
        return;
      }
      try {
        if (botController) {
          await botController.suspend();
        } else {
          updateServerBotState({ isSuspended: true, isConnected: false });
        }
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, message: "Bot suspendido correctamente." }));
      } catch (err: any) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: err?.message || "Error al suspender." }));
      }
      return;
    }

    // 6. API: Reanudar / Encender el Bot
    if (req.method === "POST" && pathname === "/api/bot/resume") {
      setSecurityHeaders(res, "application/json", { isHttps, noStore: true });
      if (!checkAdminAuth(req, parsedUrl)) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: "No autorizado." }));
        return;
      }
      try {
        if (botController) {
          await botController.resume();
        } else {
          updateServerBotState({ isSuspended: false });
        }
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, message: "Bot reanudado correctamente." }));
      } catch (err: any) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: err?.message || "Error al reanudar." }));
      }
      return;
    }

    // 7. API: Desvincular / Cambiar Número
    if (req.method === "POST" && (pathname === "/api/bot/unlink" || pathname === "/reset-auth" || pathname === "/api/reset-session")) {
      setSecurityHeaders(res, "application/json", { isHttps, noStore: true });
      if (!checkAdminAuth(req, parsedUrl)) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: "No autorizado." }));
        return;
      }
      try {
        if (botController) {
          await botController.unlink();
        } else {
          await clearAuthFromDb().catch(() => {});
          try {
            fs.rmSync("auth_info", { recursive: true, force: true });
          } catch {}
          updateServerBotState({ isConnected: false, isSuspended: false, qrCode: undefined, userPhone: undefined, userName: undefined });
        }
        res.writeHead(200);
        res.end(JSON.stringify({ success: true, message: "Sesión eliminada. Generando nuevo código QR..." }));
      } catch (err: any) {
        res.writeHead(500);
        res.end(JSON.stringify({ error: err?.message || "Error al desvincular sesión." }));
      }
      return;
    }

    // 8. Panel de Control Web y Visor de QR
    if (pathname === "/admin" || pathname === "/qr") {
      const isAuthorized = checkAdminAuth(req, parsedUrl);
      setSecurityHeaders(res, "text/html; charset=utf-8", {
        allowQrCdn: isAuthorized,
        isHttps,
        noStore: true,
      });
      res.writeHead(200);
      res.end(isAuthorized ? renderAdminDashboardHtml() : renderAdminLoginHtml(IS_ADMIN_AUTH_CONFIGURED));
      return;
    }

    // 9. Landing page pública y archivos estáticos desde public/
    if (await tryServePublicFile(res, req.method, pathname, isHttps)) {
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && pathname === "/") {
      setSecurityHeaders(res, "text/html; charset=utf-8", { isHttps, noStore: true });
      res.writeHead(404);
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      res.end(
        '<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><title>Empy Bot - 404</title></head><body style="font-family:sans-serif;background:#090d16;color:#f1f5f9;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0"><div style="text-align:center"><h1>404</h1><p>Landing page no disponible todav&iacute;a.</p></div></body></html>'
      );
      return;
    }

    setSecurityHeaders(res, "text/plain", { isHttps, noStore: true });
    res.writeHead(404);
    res.end("Not Found");
  });

  server.listen(port, "0.0.0.0", () => {
    console.log(`[Web Server] 🌐 Servidor HTTP activo en http://0.0.0.0:${port} (Panel & Keep-Alive)`);
  });

  initSelfPing();

  return server;
}

/**
 * Pinger interno que envía peticiones GET a la URL de Render para evitar suspensión por inactividad.
 */
function initSelfPing() {
  const externalUrl = process.env.RENDER_EXTERNAL_URL || process.env.APP_URL;
  if (!externalUrl) {
    return;
  }

  const pingUrl = `${externalUrl.replace(/\/+$/, "")}/health`;
  const PING_INTERVAL_MS = 9 * 60 * 1000;

  console.log(`[Self-Ping] 🔄 Activado pinger interno hacia ${pingUrl} cada 9 minutos.`);

  setInterval(async () => {
    try {
      await fetch(pingUrl, { signal: AbortSignal.timeout(10000) });
      console.log(`[Self-Ping] ✅ Ping exitoso a ${pingUrl}`);
    } catch (err: any) {
      console.warn(`[Self-Ping] ⚠️ Advertencia en ping a ${pingUrl}:`, err?.message || err);
    }
  }, PING_INTERVAL_MS);
}
