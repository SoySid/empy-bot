import { z } from "zod";
import { prisma, withWriteLock } from "./db/prisma.js";

const MAX_RECENT_CITIES = 5;
const MAX_HISTORY_CACHE_USERS = 300;

export const WeatherHistoryEntrySchema = z.object({
  query: z.string().trim().min(1).max(80),
  displayName: z.string().trim().min(1).max(140),
  latitude: z.number().finite().optional(),
  longitude: z.number().finite().optional(),
  country: z.string().max(80).optional(),
  admin1: z.string().max(80).optional(),
  queriedAt: z.string(),
});

export const UserWeatherHistorySchema = z.object({
  lastCity: WeatherHistoryEntrySchema,
  recent: z.array(WeatherHistoryEntrySchema).max(MAX_RECENT_CITIES),
});

export type WeatherHistoryEntry = z.infer<typeof WeatherHistoryEntrySchema>;
export type UserWeatherHistory = z.infer<typeof UserWeatherHistorySchema>;

const historyCache = new Map<string, UserWeatherHistory>();

function getHistoryKey(userJid: string): string {
  return `state:weather_history:${userJid}`;
}

function normalizeCityKey(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function setBoundedHistoryCache(userJid: string, value: UserWeatherHistory): void {
  if (historyCache.size >= MAX_HISTORY_CACHE_USERS && !historyCache.has(userJid)) {
    const oldestKey = historyCache.keys().next().value;
    if (oldestKey !== undefined) historyCache.delete(oldestKey);
  }
  historyCache.set(userJid, value);
}

export async function getUserWeatherHistory(userJid: string): Promise<UserWeatherHistory | null> {
  if (!userJid) return null;
  const cached = historyCache.get(userJid);
  if (cached) return cached;

  try {
    const row = await prisma.baileysSession.findUnique({
      where: { key: getHistoryKey(userJid) },
    });
    if (!row?.value) return null;

    const parsed = UserWeatherHistorySchema.safeParse(JSON.parse(row.value));
    if (!parsed.success) return null;

    setBoundedHistoryCache(userJid, parsed.data);
    return parsed.data;
  } catch (err) {
    console.error("[WeatherHistory] Error leyendo historial desde DB:", err);
    return null;
  }
}

export async function recordUserWeatherQuery(
  userJid: string,
  entry: WeatherHistoryEntry
): Promise<UserWeatherHistory | null> {
  if (!userJid) return null;

  const validated = WeatherHistoryEntrySchema.safeParse(entry);
  if (!validated.success) return null;

  const existing = await getUserWeatherHistory(userJid);
  const newKey = normalizeCityKey(validated.data.displayName || validated.data.query);
  const previousRecent = existing?.recent ?? [];
  const filteredRecent = previousRecent.filter(
    (item) => normalizeCityKey(item.displayName || item.query) !== newKey
  );

  const updated: UserWeatherHistory = {
    lastCity: validated.data,
    recent: [validated.data, ...filteredRecent].slice(0, MAX_RECENT_CITIES),
  };

  setBoundedHistoryCache(userJid, updated);

  try {
    const key = getHistoryKey(userJid);
    const value = JSON.stringify(updated);
    await withWriteLock(async () => {
      await prisma.baileysSession.upsert({
        where: { key },
        update: { value },
        create: { key, value },
      });
    });
  } catch (err) {
    console.error("[WeatherHistory] Error guardando historial en DB:", err);
  }

  return updated;
}

export async function deleteUserWeatherHistory(userJid: string): Promise<void> {
  if (!userJid) return;
  historyCache.delete(userJid);
  try {
    await withWriteLock(async () => {
      await prisma.baileysSession.deleteMany({
        where: { key: getHistoryKey(userJid) },
      });
    });
  } catch (err) {
    console.error("[WeatherHistory] Error eliminando historial en DB:", err);
  }
}
