import { z } from "zod";
import { prisma } from "../db/prisma.js";
import { modifyBalance } from "../economy.service.js";
import { cleanJid, resolveToCanonicalJid } from "../whatsapp-identity.js";

const MIN_CANDIDATES = 2;
const SUSPECT_DISPLAY_MAX = 8;
const GAME_DURATION_MS = 45 * 1000;
const BASE_REWARD_MIN = 12000;
const BASE_REWARD_MAX = 20000;

const RAW_RECENT_TAKE = 250;
const RAW_RANDOM_TAKE = 150;
const EMB_RANDOM_TAKE = 200;
const MAX_PLAYED_QUOTES = 300;
const QUOTE_MIN_LENGTH = 22;
const QUOTE_MAX_LENGTH = 220;

const GuessSchema = z.string().trim().min(1).max(60);

const QuienHistorySchema = z.object({
  playedQuotes: z.array(z.string()).max(MAX_PLAYED_QUOTES),
  lastWinnerJid: z.string().optional(),
});

type QuienHistory = z.infer<typeof QuienHistorySchema>;

interface CleanMessageEntry {
  userJid: string;
  senderName: string;
  body: string;
}

interface UserMessageBucket {
  latestName: string;
  seenBodies: Set<string>;
  messages: string[];
}

export interface ActiveQuienGame {
  remoteJid: string;
  secretQuote: string;
  winnerJid: string;
  winnerName: string;
  candidates: Array<{ jid: string; name: string }>;
  acceptedNamesByJid: Map<string, Set<string>>;
  baseReward: number;
  startedAt: number;
  expiresAt: number;
  timer: NodeJS.Timeout;
}

export type QuienGuessResult =
  | { matched: false }
  | { matched: true; isCorrect: false; guessedName: string }
  | {
      matched: true;
      isCorrect: true;
      game: ActiveQuienGame;
      reward: number;
      newBalance?: number;
    };

const activeQuienGames = new Map<string, ActiveQuienGame>();
const historyCacheByGroup = new Map<string, QuienHistory>();

function getHistoryKey(remoteJid: string): string {
  return `state:quien_history:${remoteJid}`;
}

function toQuoteHistoryKey(quote: string): string {
  return quote.trim().toLowerCase().slice(0, 120);
}

async function loadQuienHistory(remoteJid: string): Promise<QuienHistory> {
  const cached = historyCacheByGroup.get(remoteJid);
  try {
    const row = await prisma.baileysSession.findUnique({
      where: { key: getHistoryKey(remoteJid) },
    });
    if (row?.value) {
      const parsed = QuienHistorySchema.safeParse(JSON.parse(row.value));
      if (parsed.success) {
        historyCacheByGroup.set(remoteJid, parsed.data);
        return parsed.data;
      }
    }
  } catch (err) {
    console.error("[QuienService] Error leyendo historial desde DB:", err);
    if (cached) return cached;
  }

  if (cached) return cached;
  const empty: QuienHistory = { playedQuotes: [] };
  historyCacheByGroup.set(remoteJid, empty);
  return empty;
}

async function saveQuienHistory(remoteJid: string, history: QuienHistory): Promise<void> {
  const normalized: QuienHistory = {
    playedQuotes: history.playedQuotes.slice(-MAX_PLAYED_QUOTES),
    ...(history.lastWinnerJid ? { lastWinnerJid: history.lastWinnerJid } : {}),
  };
  historyCacheByGroup.set(remoteJid, normalized);

  try {
    const key = getHistoryKey(remoteJid);
    const value = JSON.stringify(normalized);
    await prisma.baileysSession.upsert({
      where: { key },
      update: { value },
      create: { key, value },
    });
  } catch (err) {
    console.error("[QuienService] Error guardando historial en DB:", err);
  }
}

function shuffleArray<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

const GENERIC_PLACEHOLDER_REGEX =
  /^(usuario(_\d+)?|user(_\d+)?|desconocido|unknown|anonimo|empy(\s*-?\s*bot)?|bot|lid_\d+)$/i;

export function normalizeName(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/@/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeCompactName(raw: string): string {
  return normalizeName(raw).replace(/\s+/g, "");
}

export function cleanDisplayName(raw: string): string {
  if (!raw) return "";
  return raw
    .normalize("NFKC")
    .replace(/[^\p{Script=Latin}0-9\s'._-]/gu, " ")
    .replace(/^[^a-zA-ZÀ-ÿ0-9]+|[^a-zA-ZÀ-ÿ0-9]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function isValidHumanDisplayName(raw?: string | null): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;

  if (/^[@+]?\s*\d[\d\s\-().]{5,}$/.test(trimmed)) return false;

  const cleaned = cleanDisplayName(trimmed);
  if (!cleaned) return false;

  const norm = normalizeName(cleaned);
  if (!norm) return false;
  if (GENERIC_PLACEHOLDER_REGEX.test(cleaned) || GENERIC_PLACEHOLDER_REGEX.test(norm)) {
    return false;
  }

  if (/\d{7,}/.test(norm.replace(/\s+/g, ""))) return false;

  const letterCount = (norm.match(/[a-z]/g) || []).length;
  return letterCount >= 2;
}

function sanitizeCandidateJid(rawJid?: string | null): string | null {
  if (!rawJid) return null;
  const trimmed = rawJid.trim();
  if (!trimmed || !trimmed.includes("@")) return null;
  if (
    trimmed.includes("@g.us") ||
    trimmed.includes("@broadcast") ||
    trimmed.includes("bot@s.whatsapp.net") ||
    trimmed.includes("empy@s.whatsapp.net")
  ) {
    return null;
  }

  // Extrae un JID válido incluso si vino envuelto en texto/paréntesis (ej: "Nombre (549...@s.whatsapp.net)")
  const match = trimmed.match(/(\d{8,20}(?::\d+)?@(?:s\.whatsapp\.net|lid))/i);
  if (!match) return null;

  const cleaned = cleanJid(match[1]);
  return cleaned || null;
}

function addAcceptedVariants(target: Set<string>, raw?: string | null): void {
  if (!raw || !isValidHumanDisplayName(raw)) return;
  const norm = normalizeName(raw);
  if (norm) target.add(norm);
  const compact = normalizeCompactName(raw);
  if (compact && compact.length >= 2) target.add(compact);
}

function resolveQuienDisplayName(
  profile:
    | {
        primaryName: string;
        realName: string | null;
        pushName: string | null;
        aliases: Array<{ alias: string; normalized: string }>;
      }
    | undefined,
  latestName: string
): string | null {
  const candidates: Array<string | null | undefined> = [
    profile?.primaryName,
    profile?.realName,
    profile?.pushName,
    ...(profile?.aliases?.map((a) => a.alias) ?? []),
    latestName,
  ];

  for (const raw of candidates) {
    if (isValidHumanDisplayName(raw)) {
      const cleaned = cleanDisplayName(raw!);
      if (cleaned) return cleaned;
    }
  }
  return null;
}

function sanitizeQuoteBody(rawBody: string): string {
  return rawBody
    .replace(/\s*\[Respondiendo a @[^\]]*\]\s*$/i, "")
    .replace(/\s*\[Respondiendo a @[^\]]*\]\s*/gi, " ")
    .trim();
}

function isCleanGameMessage(body: string): boolean {
  if (body.length < QUOTE_MIN_LENGTH || body.length > QUOTE_MAX_LENGTH) return false;
  if (body.startsWith("!") || body.startsWith(".") || body.startsWith("/")) return false;
  if (/^(https?:\/\/\S+|www\.\S+)$/i.test(body)) return false;
  return true;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function quoteMentionsAuthor(quote: string, acceptedNames: Set<string>): boolean {
  const normQuote = normalizeName(quote);
  if (!normQuote) return false;

  for (const name of acceptedNames) {
    if (name.length < 3) continue;
    const pattern = new RegExp(`\\b${escapeRegExp(name)}\\b`, "i");
    if (pattern.test(normQuote)) return true;
  }
  return false;
}

function collectCleanMessages(
  rows: CleanMessageEntry[],
  byUser: Map<string, UserMessageBucket>
): void {
  for (const row of rows) {
    const sanitizedJid = sanitizeCandidateJid(row.userJid);
    if (!sanitizedJid) continue;
    if (row.senderName && /^empy(\s*-?\s*bot)?$/i.test(row.senderName.trim())) continue;

    const cleaned = sanitizeQuoteBody(row.body || "");
    if (!isCleanGameMessage(cleaned)) continue;

    const dedupKey = cleaned.toLowerCase();
    let bucket = byUser.get(sanitizedJid);
    if (!bucket) {
      bucket = {
        latestName: row.senderName || "",
        seenBodies: new Set<string>(),
        messages: [],
      };
      byUser.set(sanitizedJid, bucket);
    } else if (!isValidHumanDisplayName(bucket.latestName) && isValidHumanDisplayName(row.senderName)) {
      bucket.latestName = row.senderName;
    }

    if (bucket.seenBodies.has(dedupKey)) continue;
    bucket.seenBodies.add(dedupKey);
    bucket.messages.push(cleaned);
  }
}

function buildRandomOffsets(minSkip: number, maxSkip: number, count: number): number[] {
  if (maxSkip <= minSkip) return [minSkip];
  if (count === 1) {
    return [minSkip + Math.floor(Math.random() * (maxSkip - minSkip + 1))];
  }

  const mid = Math.floor((minSkip + maxSkip) / 2);
  const first = minSkip + Math.floor(Math.random() * (mid - minSkip + 1));
  const second =
    mid + 1 <= maxSkip
      ? mid + 1 + Math.floor(Math.random() * (maxSkip - mid))
      : maxSkip;
  return [first, second];
}

export function isQuienGameActive(remoteJid: string): boolean {
  return activeQuienGames.has(remoteJid);
}

export async function startQuienGame(
  remoteJid: string,
  onTimeout: (game: ActiveQuienGame) => Promise<void>
): Promise<{ success: boolean; error?: string; game?: ActiveQuienGame }> {
  if (!remoteJid) {
    return { success: false, error: "Chat inválido para iniciar la partida." };
  }

  if (activeQuienGames.has(remoteJid)) {
    return {
      success: false,
      error: "⚠️ Ya hay una partida activa de *¿Quién lo dijo?* en este grupo. ¡Adivinen antes de iniciar otra!",
    };
  }

  try {
    const rawWhere = { chatJid: remoteJid, isBot: false };
    const embWhere = { chatJid: remoteJid };

    const [rawCount, embCount, history] = await Promise.all([
      prisma.rawMessage.count({ where: rawWhere }),
      prisma.messageEmbedding.count({ where: embWhere }),
      loadQuienHistory(remoteJid),
    ]);

    const rawQueries: Array<Promise<CleanMessageEntry[]>> = [];
    if (rawCount > 0) {
      rawQueries.push(
        prisma.rawMessage.findMany({
          where: rawWhere,
          orderBy: { createdAt: "desc" },
          take: RAW_RECENT_TAKE,
          select: { userJid: true, senderName: true, body: true },
        })
      );

      if (rawCount > RAW_RECENT_TAKE) {
        const minSkip = RAW_RECENT_TAKE;
        const maxSkip = Math.max(minSkip, rawCount - RAW_RANDOM_TAKE);
        const skips = buildRandomOffsets(minSkip, maxSkip, 2);
        for (const skip of skips) {
          rawQueries.push(
            prisma.rawMessage.findMany({
              where: rawWhere,
              orderBy: { createdAt: "desc" },
              skip,
              take: RAW_RANDOM_TAKE,
              select: { userJid: true, senderName: true, body: true },
            })
          );
        }
      }
    }

    let embQuery: Promise<CleanMessageEntry[]> = Promise.resolve([]);
    if (embCount > 0) {
      const maxEmbSkip = Math.max(0, embCount - EMB_RANDOM_TAKE);
      const embSkip = Math.floor(Math.random() * (maxEmbSkip + 1));
      embQuery = prisma.messageEmbedding.findMany({
        where: embWhere,
        orderBy: { createdAt: "desc" },
        skip: embSkip,
        take: EMB_RANDOM_TAKE,
        select: { userJid: true, senderName: true, body: true },
      });
    }

    const [rawWindows, embRows] = await Promise.all([Promise.all(rawQueries), embQuery]);

    const rawByUser = new Map<string, UserMessageBucket>();
    for (const windowRows of rawWindows) {
      collectCleanMessages(windowRows, rawByUser);
    }
    collectCleanMessages(embRows, rawByUser);

    // Unificar buckets que resuelven al mismo JID canónico (ej: LID + teléfono o JID corrupto)
    const byUser = new Map<string, UserMessageBucket>();
    for (const [rawJid, bucket] of rawByUser.entries()) {
      const canonical = (await resolveToCanonicalJid(rawJid)) || rawJid;
      const existing = byUser.get(canonical);
      if (!existing) {
        byUser.set(canonical, bucket);
      } else {
        if (!isValidHumanDisplayName(existing.latestName) && isValidHumanDisplayName(bucket.latestName)) {
          existing.latestName = bucket.latestName;
        }
        for (const msgText of bucket.messages) {
          const dedupKey = msgText.toLowerCase();
          if (!existing.seenBodies.has(dedupKey)) {
            existing.seenBodies.add(dedupKey);
            existing.messages.push(msgText);
          }
        }
      }
    }

    const eligible = Array.from(byUser.entries()).filter(([, data]) => data.messages.length >= 1);
    if (eligible.length < MIN_CANDIDATES) {
      return {
        success: false,
        error:
          "Todavía no hay suficientes frases limpias en este grupo para jugar (se necesitan al menos 2 participantes con frases reales).",
      };
    }

    const candidateJids = eligible.map(([jid]) => jid);
    const profiles = await prisma.userProfile.findMany({
      where: { jid: { in: candidateJids } },
      select: {
        jid: true,
        primaryName: true,
        realName: true,
        pushName: true,
        aliases: {
          select: {
            alias: true,
            normalized: true,
          },
        },
      },
    });

    const profileMap = new Map(profiles.map((p) => [p.jid, p]));
    const acceptedNamesByJid = new Map<string, Set<string>>();
    const candidateInfos: Array<{ jid: string; name: string; messages: string[] }> = [];

    for (const [jid, data] of eligible) {
      const profile = profileMap.get(jid);
      const displayName = resolveQuienDisplayName(profile, data.latestName);
      if (!displayName) continue;

      const accepted = new Set<string>();
      addAcceptedVariants(accepted, displayName);
      addAcceptedVariants(accepted, profile?.primaryName);
      addAcceptedVariants(accepted, profile?.realName);
      addAcceptedVariants(accepted, profile?.pushName);
      addAcceptedVariants(accepted, data.latestName);

      if (profile?.aliases) {
        for (const a of profile.aliases) {
          addAcceptedVariants(accepted, a.alias);
          addAcceptedVariants(accepted, a.normalized);
        }
      }

      acceptedNamesByJid.set(jid, accepted);
      candidateInfos.push({
        jid,
        name: displayName,
        messages: data.messages,
      });
    }

    // Permitir adivinar por nombre individual en nombres compuestos si no colisiona con otro sospechoso
    const primaryNamesSet = new Set(candidateInfos.map((c) => normalizeName(c.name)));
    const tokenOwners = new Map<string, string[]>();
    for (const c of candidateInfos) {
      const tokens = normalizeName(c.name).split(" ").filter((t) => t.length >= 3);
      if (tokens.length <= 1) continue;
      for (const token of tokens) {
        const owners = tokenOwners.get(token) ?? [];
        if (!owners.includes(c.jid)) owners.push(c.jid);
        tokenOwners.set(token, owners);
      }
    }
    for (const [token, owners] of tokenOwners.entries()) {
      if (owners.length === 1 && !primaryNamesSet.has(token)) {
        acceptedNamesByJid.get(owners[0])?.add(token);
      }
    }

    if (candidateInfos.length < MIN_CANDIDATES) {
      return {
        success: false,
        error:
          "Todavía no hay suficientes participantes con nombre registrado y frases limpias para jugar a *¿Quién lo dijo?*.",
      };
    }

    interface QuotePoolItem {
      candidate: { jid: string; name: string; messages: string[] };
      quote: string;
    }

    const safeEntries: QuotePoolItem[] = [];
    const allEntries: QuotePoolItem[] = [];
    for (const candidate of candidateInfos) {
      const accepted = acceptedNamesByJid.get(candidate.jid) ?? new Set<string>();
      for (const quote of candidate.messages) {
        allEntries.push({ candidate, quote });
        if (!quoteMentionsAuthor(quote, accepted)) {
          safeEntries.push({ candidate, quote });
        }
      }
    }

    const baseQuotePool = safeEntries.length > 0 ? safeEntries : allEntries;
    let playedQuotes = [...history.playedQuotes];
    const playedSet = new Set(playedQuotes);

    let freshEntries = baseQuotePool.filter(
      (entry) => !playedSet.has(toQuoteHistoryKey(entry.quote))
    );

    if (freshEntries.length === 0) {
      playedQuotes = [];
      freshEntries = baseQuotePool;
    }

    const rotatedEntries = history.lastWinnerJid
      ? freshEntries.filter((entry) => entry.candidate.jid !== history.lastWinnerJid)
      : freshEntries;
    const selectionPool = rotatedEntries.length > 0 ? rotatedEntries : freshEntries;
    const chosen = selectionPool[Math.floor(Math.random() * selectionPool.length)];

    const chosenKey = toQuoteHistoryKey(chosen.quote);
    const updatedPlayed = playedQuotes.includes(chosenKey)
      ? playedQuotes
      : [...playedQuotes, chosenKey].slice(-MAX_PLAYED_QUOTES);

    await saveQuienHistory(remoteJid, {
      playedQuotes: updatedPlayed,
      lastWinnerJid: chosen.candidate.jid,
    });

    const chosenNormName = normalizeName(chosen.candidate.name);
    const seenSuspectNames = new Set<string>([chosenNormName]);
    const otherCandidates = candidateInfos.filter((c) => {
      if (c.jid === chosen.candidate.jid) return false;
      const n = normalizeName(c.name);
      if (seenSuspectNames.has(n)) return false;
      seenSuspectNames.add(n);
      return true;
    });
    const sampledOthers = shuffleArray(otherCandidates).slice(0, SUSPECT_DISPLAY_MAX - 1);
    const displayedSuspects = shuffleArray([chosen.candidate, ...sampledOthers]);

    const baseReward =
      Math.floor(Math.random() * (BASE_REWARD_MAX - BASE_REWARD_MIN + 1)) + BASE_REWARD_MIN;

    const game: ActiveQuienGame = {
      remoteJid,
      secretQuote: chosen.quote,
      winnerJid: chosen.candidate.jid,
      winnerName: chosen.candidate.name,
      candidates: displayedSuspects.map((c) => ({ jid: c.jid, name: c.name })),
      acceptedNamesByJid,
      baseReward,
      startedAt: Date.now(),
      expiresAt: Date.now() + GAME_DURATION_MS,
      timer: setTimeout(() => {
        const current = activeQuienGames.get(remoteJid);
        if (current) {
          activeQuienGames.delete(remoteJid);
          onTimeout(current).catch(() => {});
        }
      }, GAME_DURATION_MS),
    };

    activeQuienGames.set(remoteJid, game);
    return { success: true, game };
  } catch (err) {
    console.error("[QuienService] Error iniciando partida:", err);
    return {
      success: false,
      error: "No se pudo iniciar la partida de *¿Quién lo dijo?* en este momento. Intentá de nuevo.",
    };
  }
}

export async function checkQuienGuess(
  remoteJid: string,
  guesserJid: string,
  rawGuess: string
): Promise<QuienGuessResult> {
  const game = activeQuienGames.get(remoteJid);
  if (!game) return { matched: false };

  const parsed = GuessSchema.safeParse(rawGuess);
  if (!parsed.success) return { matched: false };

  const normGuess = normalizeName(parsed.data);
  const compactGuess = normalizeCompactName(parsed.data);
  if (!normGuess) return { matched: false };

  const matchesAccepted = (accepted?: Set<string>): boolean => {
    if (!accepted) return false;
    return accepted.has(normGuess) || (compactGuess.length >= 2 && accepted.has(compactGuess));
  };

  // Priorizar validación directa contra el ganador para evitar falsos negativos si existen nombres similares
  if (matchesAccepted(game.acceptedNamesByJid.get(game.winnerJid))) {
    clearTimeout(game.timer);
    activeQuienGames.delete(remoteJid);

    const reward = game.baseReward;
    const balanceRes = await modifyBalance(guesserJid, reward);

    return {
      matched: true,
      isCorrect: true,
      game,
      reward,
      newBalance: balanceRes.newBalance,
    };
  }

  let matchedCandidate: { jid: string; name: string } | null = null;
  for (const candidate of game.candidates) {
    if (candidate.jid === game.winnerJid) continue;
    if (matchesAccepted(game.acceptedNamesByJid.get(candidate.jid))) {
      matchedCandidate = candidate;
      break;
    }
  }

  if (!matchedCandidate) {
    return { matched: false };
  }

  return {
    matched: true,
    isCorrect: false,
    guessedName: matchedCandidate.name,
  };
}
