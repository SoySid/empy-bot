import axios from "axios";
import { z } from "zod";

const WEATHER_USER_AGENT = "EmpyBot/1.0 (https://github.com/SoySid/empy-bot; soysidarg@gmail.com)";
const WEATHER_CACHE_TTL_MS = 10 * 60 * 1000;
const OPEN_METEO_COOLDOWN_MS = 15 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;
const METAR_MAX_DISTANCE_KM = 55;
const METAR_MAX_AGE_MS = 150 * 60 * 1000;

const EXPLICIT_COUNTRY_REGEX =
  /(,\s*|\s+(en|de)\s+)(españa|espana|mexico|méxico|chile|uruguay|brasil|brazil|peru|perú|colombia|venezuela|paraguay|bolivia|ecuador|eeuu|usa|estados unidos|francia|italia|alemania|inglaterra|reino unido|uk|japon|japón|china|europa|asia)/i;

export const CityQuerySchema = z.string().trim().min(1).max(80);

export interface GeoLocation {
  name: string;
  latitude: number;
  longitude: number;
  country?: string;
  admin1?: string;
}

export interface WeatherSnapshot {
  conditionText: string;
  conditionEmoji: string;
  tempActual: number;
  tempSensacion: number;
  minToday: number | null;
  maxToday: number | null;
  humidity: number;
  windKmh: number;
  windDir?: string;
  precipitationMm: number;
  chanceOfRainToday?: number | null;
  updatedAt?: string;
  sourceLabel: string;
}

export interface WeatherQueryResult {
  locTitle: string;
  location: GeoLocation | null;
  snapshot: WeatherSnapshot;
}

const WMO_WEATHER_MAP: Record<number, { text: string; emoji: string }> = {
  0: { text: "Cielo despejado", emoji: "☀️" },
  1: { text: "Mayormente despejado", emoji: "🌤️" },
  2: { text: "Parcialmente nublado", emoji: "⛅" },
  3: { text: "Nublado", emoji: "☁️" },
  45: { text: "Niebla", emoji: "🌫️" },
  48: { text: "Niebla con escarcha", emoji: "🌫️" },
  51: { text: "Llovizna leve", emoji: "🌦️" },
  53: { text: "Llovizna moderada", emoji: "🌦️" },
  55: { text: "Llovizna densa", emoji: "🌧️" },
  61: { text: "Lluvia leve", emoji: "🌧️" },
  63: { text: "Lluvia moderada", emoji: "🌧️" },
  65: { text: "Lluvia fuerte", emoji: "🌧️" },
  71: { text: "Nevada leve", emoji: "❄️" },
  73: { text: "Nevada moderada", emoji: "❄️" },
  75: { text: "Nevada intensa", emoji: "❄️" },
  80: { text: "Chubascos leves", emoji: "🌦️" },
  81: { text: "Chubascos moderados", emoji: "🌧️" },
  82: { text: "Chubascos violentos", emoji: "⛈️" },
  95: { text: "Tormenta eléctrica", emoji: "⛈️" },
  96: { text: "Tormenta con granizo leve", emoji: "⛈️" },
  99: { text: "Tormenta con granizo fuerte", emoji: "⛈️" },
};

const geoCache = new Map<string, GeoLocation>();
const weatherCache = new Map<string, { result: WeatherQueryResult; expiresAt: number }>();
let openMeteoBlockedUntil = 0;

function setBoundedCache<T>(cache: Map<string, T>, key: string, value: T): void {
  if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(key)) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, value);
}

function normalizeComparable(raw?: string): string {
  return (raw || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildLocationTitle(loc: GeoLocation | null, fallbackCity: string): string {
  if (!loc) return fallbackCity.trim().toUpperCase();
  const baseName = loc.name.trim();
  const normName = normalizeComparable(baseName);
  const normAdmin = normalizeComparable(loc.admin1);

  const includeAdmin =
    Boolean(loc.admin1) &&
    normAdmin !== normName &&
    !normAdmin.includes(normName) &&
    !normName.includes(normAdmin);

  const adminPart = includeAdmin ? `, ${loc.admin1}` : "";
  const countryPart = loc.country ? ` (${loc.country})` : "";
  return `${baseName.toUpperCase()}${adminPart}${countryPart}`;
}

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function calcHumidityFromDewPoint(tempC: number, dewPointC: number): number {
  const rh =
    100 *
    (Math.exp((17.625 * dewPointC) / (243.04 + dewPointC)) /
      Math.exp((17.625 * tempC) / (243.04 + tempC)));
  return Math.max(1, Math.min(100, Math.round(rh)));
}

/**
 * Calcula sensación térmica usando NOAA Heat Index (calor húmedo) y Wind Chill (frío con viento).
 */
export function calculateFeelsLikeC(tempC: number, humidity: number, windKmh: number): number {
  if (tempC >= 26.7 && humidity >= 40) {
    const T = (tempC * 9) / 5 + 32;
    const R = humidity;
    let hi =
      -42.379 +
      2.04901523 * T +
      10.14333127 * R -
      0.22475541 * T * R -
      0.00683783 * T * T -
      0.05481717 * R * R +
      0.00122874 * T * T * R +
      0.00085282 * T * R * R -
      0.00000199 * T * T * R * R;

    if (R > 85 && T >= 80 && T <= 87) {
      hi += ((R - 85) / 10) * ((87 - T) / 5);
    }
    return Math.round(((hi - 32) * 5) / 9);
  }

  if (tempC <= 10 && windKmh >= 4.8) {
    const wc =
      13.12 +
      0.6215 * tempC -
      11.37 * Math.pow(windKmh, 0.16) +
      0.3965 * tempC * Math.pow(windKmh, 0.16);
    return Math.round(wc);
  }

  return Math.round(tempC);
}

function mapWeatherApiEmoji(code: number, isDay: boolean): string {
  if (code === 1000) return isDay ? "☀️" : "🌙";
  if (code === 1003) return isDay ? "⛅" : "☁️";
  if (code === 1006 || code === 1009) return "☁️";
  if ([1030, 1135, 1147].includes(code)) return "🌫️";
  if ([1087, 1273, 1276, 1279, 1282].includes(code)) return "⛈️";
  if ([1063, 1150, 1153, 1180, 1183, 1240].includes(code)) return "🌦️";
  if ([1186, 1189, 1192, 1195, 1243, 1246].includes(code)) return "🌧️";
  if (
    [1066, 1069, 1072, 1114, 1117, 1168, 1171].includes(code) ||
    (code >= 1198 && code <= 1237) ||
    (code >= 1249 && code <= 1264)
  ) {
    return "❄️";
  }
  return "🌡️";
}

function mapMetarCondition(wxString?: string | null, cover?: string | null): { text: string; emoji: string } {
  const wx = (wxString || "").toUpperCase();
  if (wx.includes("TS")) return { text: "Tormenta eléctrica", emoji: "⛈️" };
  if (wx.includes("GR") || wx.includes("GS")) return { text: "Granizo", emoji: "⛈️" };
  if (wx.includes("SN") || wx.includes("SG")) return { text: "Nevada", emoji: "❄️" };
  if (wx.includes("+RA") || wx.includes("SHRA")) return { text: "Lluvia fuerte", emoji: "🌧️" };
  if (wx.includes("-RA") || wx.includes("DZ")) return { text: "Llovizna / lluvia leve", emoji: "🌦️" };
  if (wx.includes("RA")) return { text: "Lluvia", emoji: "🌧️" };
  if (wx.includes("FG") || wx.includes("BR") || wx.includes("HZ")) return { text: "Niebla / bruma", emoji: "🌫️" };

  const c = (cover || "").toUpperCase();
  if (c === "OVC") return { text: "Cubierto", emoji: "☁️" };
  if (c === "BKN") return { text: "Mayormente nublado", emoji: "⛅" };
  if (c === "SCT") return { text: "Parcialmente nublado", emoji: "⛅" };
  if (c === "FEW") return { text: "Mayormente despejado", emoji: "🌤️" };
  if (c === "CLR" || c === "SKC" || c === "CAVOK") return { text: "Cielo despejado", emoji: "☀️" };
  return { text: "Tiempo variable", emoji: "🌡️" };
}

function mapMetSymbol(symbolCode: string): { text: string; emoji: string } {
  const s = symbolCode.toLowerCase();
  if (s.includes("thunder")) return { text: "Tormenta eléctrica", emoji: "⛈️" };
  if (s.includes("snow") || s.includes("sleet")) return { text: "Nevada", emoji: "❄️" };
  if (s.includes("heavyrain")) return { text: "Lluvia fuerte", emoji: "🌧️" };
  if (s.includes("rainshowers")) return { text: "Chubascos", emoji: "🌦️" };
  if (s.includes("lightrain") || s.includes("drizzle")) return { text: "Llovizna leve", emoji: "🌦️" };
  if (s.includes("rain")) return { text: "Lluvia moderada", emoji: "🌧️" };
  if (s.includes("fog")) return { text: "Niebla", emoji: "🌫️" };
  if (s.includes("partlycloudy")) return { text: "Parcialmente nublado", emoji: "⛅" };
  if (s.includes("cloudy")) return { text: "Nublado", emoji: "☁️" };
  if (s.includes("fair")) return { text: "Mayormente despejado", emoji: "🌤️" };
  if (s.includes("clearsky")) return { text: "Cielo despejado", emoji: "☀️" };
  return { text: "Tiempo variable", emoji: "🌡️" };
}

function mapWttrEmoji(code: number): string {
  if ([200, 386, 389, 392, 395].includes(code)) return "⛈️";
  if ([179, 182, 185, 227, 230].includes(code) || (code >= 323 && code <= 377)) return "❄️";
  if ([143, 248, 260].includes(code)) return "🌫️";
  if ([176, 263, 266, 293, 296, 353].includes(code)) return "🌦️";
  if ([299, 302, 305, 308, 356, 359].includes(code) || (code >= 311 && code <= 320)) return "🌧️";
  if ([119, 122].includes(code)) return "☁️";
  if (code === 116) return "⛅";
  if (code === 113) return "☀️";
  return "🌡️";
}

function degToCompass(deg?: number | null): string | undefined {
  if (typeof deg !== "number" || !Number.isFinite(deg)) return undefined;
  const dirs = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSO", "SO", "OSO", "O", "ONO", "NO", "NNO"];
  return dirs[Math.round(((deg % 360) / 22.5)) % 16];
}

function pickBestUrbanNominatim(items: Array<Record<string, unknown>>): Record<string, unknown> | null {
  if (!Array.isArray(items) || items.length === 0) return null;
  const urbanTypes = new Set(["city", "town", "village", "municipality", "hamlet", "suburb", "administrative"]);
  const preferred = items.find((it) => {
    const type = String(it.type || it.addresstype || "").toLowerCase();
    const cls = String(it.class || "").toLowerCase();
    return urbanTypes.has(type) && type !== "state" && cls !== "highway";
  });
  return preferred || items[0];
}

async function queryNominatim(query: string): Promise<GeoLocation | null> {
  const res = await axios.get("https://nominatim.openstreetmap.org/search", {
    params: {
      q: query,
      format: "jsonv2",
      addressdetails: 1,
      limit: 6,
      "accept-language": "es",
    },
    headers: { "User-Agent": WEATHER_USER_AGENT },
    timeout: 6000,
  });

  const items = Array.isArray(res.data) ? (res.data as Array<Record<string, unknown>>) : [];
  const item = pickBestUrbanNominatim(items);
  if (!item || item.lat == null || item.lon == null) return null;

  const address = (item.address || {}) as Record<string, string | undefined>;
  const name =
    address.city ||
    address.town ||
    address.village ||
    String(item.name || String(item.display_name || query).split(",")[0]).trim();

  return {
    name,
    latitude: Number(item.lat),
    longitude: Number(item.lon),
    country: address.country,
    admin1: address.state,
  };
}

async function queryPhoton(query: string): Promise<GeoLocation | null> {
  const res = await axios.get("https://photon.komoot.io/api/", {
    params: { q: query, limit: 6 },
    headers: { "User-Agent": WEATHER_USER_AGENT },
    timeout: 5000,
  });

  const features = Array.isArray(res.data?.features) ? res.data.features : [];
  if (features.length === 0) return null;

  const urbanValues = new Set(["city", "town", "village", "municipality", "hamlet"]);
  const picked =
    features.find((f: any) => urbanValues.has(String(f?.properties?.osm_value || "").toLowerCase())) ||
    features.find((f: any) => String(f?.properties?.type || "").toLowerCase() !== "state") ||
    features[0];

  const coords = picked?.geometry?.coordinates;
  if (!Array.isArray(coords) || coords.length < 2) return null;
  const props = picked.properties || {};

  return {
    name: String(props.name || query).trim(),
    latitude: Number(coords[1]),
    longitude: Number(coords[0]),
    country: props.country,
    admin1: props.state,
  };
}

export async function resolveCityLocation(
  city: string
): Promise<{ location: GeoLocation | null; geocodingErrored: boolean }> {
  const cacheKey = city.toLowerCase().trim();
  const cached = geoCache.get(cacheKey);
  if (cached) return { location: cached, geocodingErrored: false };

  const isExplicitCountry = EXPLICIT_COUNTRY_REGEX.test(city);
  let errored = false;

  // 1. Nominatim (prioridad urbana, Argentina primero salvo país explícito)
  try {
    let loc = await queryNominatim(isExplicitCountry ? city : `${city}, Argentina`);
    if (!loc && !isExplicitCountry) {
      loc = await queryNominatim(city);
    }
    if (loc) {
      setBoundedCache(geoCache, cacheKey, loc);
      return { location: loc, geocodingErrored: false };
    }
  } catch {
    errored = true;
  }

  // 2. Photon (Komoot / OSM)
  try {
    let loc = await queryPhoton(isExplicitCountry ? city : `${city}, Argentina`);
    if (!loc && !isExplicitCountry) {
      loc = await queryPhoton(city);
    }
    if (loc) {
      setBoundedCache(geoCache, cacheKey, loc);
      return { location: loc, geocodingErrored: false };
    }
  } catch {
    errored = true;
  }

  // 3. Open-Meteo Geocoding (respaldo con cooldown 429)
  if (Date.now() >= openMeteoBlockedUntil) {
    try {
      const geoRes = await axios.get("https://geocoding-api.open-meteo.com/v1/search", {
        params: { name: city, count: 10, language: "es", format: "json" },
        timeout: 5000,
      });
      const results = geoRes.data?.results;
      if (Array.isArray(results) && results.length > 0) {
        const arMatch = isExplicitCountry ? null : results.find((r: any) => r.country_code === "AR");
        const picked = arMatch || results[0];
        const loc: GeoLocation = {
          name: picked.name,
          latitude: picked.latitude,
          longitude: picked.longitude,
          country: picked.country,
          admin1: picked.admin1,
        };
        setBoundedCache(geoCache, cacheKey, loc);
        return { location: loc, geocodingErrored: false };
      }
    } catch (err: any) {
      errored = true;
      if (err?.response?.status === 429) {
        openMeteoBlockedUntil = Date.now() + OPEN_METEO_COOLDOWN_MS;
      }
    }
  }

  return { location: null, geocodingErrored: errored };
}

const COORD_QUERY_REGEX = /^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/;

async function fetchFromWeatherApi(rawQuery: string): Promise<WeatherQueryResult | null> {
  const apiKey = process.env.WEATHERAPI_KEY?.trim();
  if (!apiKey) return null;

  const isCoords = COORD_QUERY_REGEX.test(rawQuery.trim());
  const isExplicitCountry = EXPLICIT_COUNTRY_REGEX.test(rawQuery);
  const queriesToTry = isCoords || isExplicitCountry ? [rawQuery.trim()] : [`${rawQuery}, Argentina`, rawQuery];

  for (const q of queriesToTry) {
    try {
      const res = await axios.get("https://api.weatherapi.com/v1/forecast.json", {
        params: {
          key: apiKey,
          q,
          days: 1,
          lang: "es",
          aqi: "no",
          alerts: "no",
        },
        timeout: 7000,
      });

      const locData = res.data?.location;
      const cur = res.data?.current;
      const day = res.data?.forecast?.forecastday?.[0]?.day;
      if (!locData || !cur || cur.temp_c == null) continue;

      const location: GeoLocation = {
        name: String(locData.name || rawQuery),
        latitude: Number(locData.lat),
        longitude: Number(locData.lon),
        country: locData.country ? String(locData.country) : undefined,
        admin1: locData.region ? String(locData.region) : undefined,
      };

      const conditionCode = Number(cur.condition?.code || 0);
      const conditionText = String(cur.condition?.text || "Tiempo variable").trim();
      const updatedTimeMatch = String(cur.last_updated || "").match(/\b(\d{2}:\d{2})\b/);
      const chanceOfRain =
        typeof day?.daily_chance_of_rain === "number" ? Math.round(day.daily_chance_of_rain) : null;

      const snapshot: WeatherSnapshot = {
        conditionText,
        conditionEmoji: mapWeatherApiEmoji(conditionCode, cur.is_day !== 0),
        tempActual: Math.round(Number(cur.temp_c)),
        tempSensacion: Math.round(Number(cur.feelslike_c ?? cur.temp_c)),
        minToday: day?.mintemp_c != null ? Math.round(Number(day.mintemp_c)) : null,
        maxToday: day?.maxtemp_c != null ? Math.round(Number(day.maxtemp_c)) : null,
        humidity: Math.round(Number(cur.humidity ?? 0)),
        windKmh: Math.round(Number(cur.wind_kph ?? 0)),
        windDir: cur.wind_dir ? String(cur.wind_dir) : undefined,
        precipitationMm: Number(cur.precip_mm || 0),
        chanceOfRainToday: chanceOfRain,
        updatedAt: updatedTimeMatch ? `${updatedTimeMatch[1]} hs` : undefined,
        sourceLabel: "WeatherAPI",
      };

      return {
        locTitle: buildLocationTitle(location, rawQuery),
        location,
        snapshot,
      };
    } catch (err: any) {
      const status = err?.response?.status;
      const code = err?.response?.data?.error?.code;
      // 1006 = No matching location found; probar siguiente query sin contaminar logs
      if (status === 400 && code === 1006) continue;
      // Nunca loguear err completo para evitar exponer la API key en err.config.params
      console.warn(`[Clima WeatherAPI] Error HTTP ${status || "network"} (code=${code || "none"}), pasando a respaldo.`);
      return null;
    }
  }

  return null;
}

async function fetchFromMetar(loc: GeoLocation): Promise<WeatherSnapshot | null> {
  try {
    const delta = 0.55;
    const bbox = `${(loc.latitude - delta).toFixed(2)},${(loc.longitude - delta).toFixed(2)},${(loc.latitude + delta).toFixed(2)},${(loc.longitude + delta).toFixed(2)}`;
    const res = await axios.get(`https://aviationweather.gov/api/data/metar?bbox=${bbox}&format=json`, {
      headers: { "User-Agent": WEATHER_USER_AGENT },
      timeout: 6000,
    });

    const list = Array.isArray(res.data) ? res.data : [];
    const now = Date.now();
    const stations = list
      .filter((s: any) => typeof s?.temp === "number" && typeof s?.lat === "number" && typeof s?.lon === "number")
      .map((s: any) => {
        const obsMs = typeof s.obsTime === "number" ? s.obsTime * 1000 : Date.parse(s.reportTime || "");
        return {
          ...s,
          distKm: haversineKm(loc.latitude, loc.longitude, s.lat, s.lon),
          ageMs: Number.isFinite(obsMs) ? now - obsMs : 0,
        };
      })
      .filter((s: any) => s.distKm <= METAR_MAX_DISTANCE_KM && s.ageMs <= METAR_MAX_AGE_MS)
      .sort((a: any, b: any) => a.distKm - b.distKm);

    const best = stations[0];
    if (!best) return null;

    const tempC = Number(best.temp);
    const humidity = typeof best.dewp === "number" ? calcHumidityFromDewPoint(tempC, Number(best.dewp)) : 50;
    const windKmh = typeof best.wspd === "number" ? Math.round(Number(best.wspd) * 1.852) : 0;
    const condition = mapMetarCondition(best.wxString, best.cover);

    return {
      conditionText: condition.text,
      conditionEmoji: condition.emoji,
      tempActual: Math.round(tempC),
      tempSensacion: calculateFeelsLikeC(tempC, humidity, windKmh),
      minToday: null,
      maxToday: null,
      humidity,
      windKmh,
      windDir: degToCompass(best.wdir),
      precipitationMm: 0,
      sourceLabel: `Estación ${best.icaoId} (${best.distKm.toFixed(1)} km)`,
    };
  } catch (err: any) {
    console.warn("[Clima METAR] Falló consulta:", err?.message || "unknown");
    return null;
  }
}

async function fetchFromMetNorway(loc: GeoLocation): Promise<WeatherSnapshot | null> {
  try {
    const res = await axios.get("https://api.met.no/weatherapi/locationforecast/2.0/compact", {
      params: {
        lat: Number(loc.latitude.toFixed(4)),
        lon: Number(loc.longitude.toFixed(4)),
      },
      headers: { "User-Agent": WEATHER_USER_AGENT },
      timeout: 6000,
    });

    const timeseries = res.data?.properties?.timeseries;
    if (!Array.isArray(timeseries) || timeseries.length === 0) return null;

    const first = timeseries[0]?.data;
    const details = first?.instant?.details;
    if (!details || details.air_temperature == null) return null;

    const tempC = Number(details.air_temperature);
    const humidity = Math.round(Number(details.relative_humidity ?? 50));
    const windKmh = Math.round(Number(details.wind_speed ?? 0) * 3.6);

    const temps24h = timeseries
      .slice(0, 24)
      .map((entry: any) => entry?.data?.instant?.details?.air_temperature)
      .filter((val: unknown): val is number => typeof val === "number");

    const next1h = first?.next_1_hours;
    const next6h = first?.next_6_hours;
    const symbolCode = next1h?.summary?.symbol_code || next6h?.summary?.symbol_code || "";
    const condition = mapMetSymbol(symbolCode);

    return {
      conditionText: condition.text,
      conditionEmoji: condition.emoji,
      tempActual: Math.round(tempC),
      tempSensacion: calculateFeelsLikeC(tempC, humidity, windKmh),
      minToday: temps24h.length > 0 ? Math.round(Math.min(...temps24h)) : null,
      maxToday: temps24h.length > 0 ? Math.round(Math.max(...temps24h)) : null,
      humidity,
      windKmh,
      windDir: degToCompass(details.wind_from_direction),
      precipitationMm: Number(next1h?.details?.precipitation_amount ?? next6h?.details?.precipitation_amount ?? 0),
      sourceLabel: "MET Norway (ECMWF)",
    };
  } catch (err: any) {
    console.warn("[Clima MET Norway] Falló respaldo:", err?.message || "unknown");
    return null;
  }
}

async function fetchFromOpenMeteoEcmwf(loc: GeoLocation): Promise<WeatherSnapshot | null> {
  if (Date.now() < openMeteoBlockedUntil) return null;
  try {
    const weatherUrl = `https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min&models=ecmwf_ifs025&timezone=auto`;
    const weatherRes = await axios.get(weatherUrl, { timeout: 5000 });
    const current = weatherRes.data?.current;
    const daily = weatherRes.data?.daily;
    if (!current) return null;

    const condition = WMO_WEATHER_MAP[current.weather_code] || {
      text: "Tiempo variable",
      emoji: "🌡️",
    };

    return {
      conditionText: condition.text,
      conditionEmoji: condition.emoji,
      tempActual: Math.round(current.temperature_2m),
      tempSensacion: Math.round(current.apparent_temperature),
      minToday: daily?.temperature_2m_min?.[0] != null ? Math.round(daily.temperature_2m_min[0]) : null,
      maxToday: daily?.temperature_2m_max?.[0] != null ? Math.round(daily.temperature_2m_max[0]) : null,
      humidity: Math.round(current.relative_humidity_2m),
      windKmh: Math.round(current.wind_speed_10m),
      precipitationMm: Number(current.precipitation || 0),
      sourceLabel: "Open-Meteo (ECMWF)",
    };
  } catch (err: any) {
    if (err?.response?.status === 429) {
      openMeteoBlockedUntil = Date.now() + OPEN_METEO_COOLDOWN_MS;
    }
    console.warn("[Clima Open-Meteo] Falló respaldo:", err?.message || "unknown");
    return null;
  }
}

async function fetchFromWttr(query: string): Promise<WeatherSnapshot | null> {
  try {
    const res = await axios.get(`https://wttr.in/${encodeURIComponent(query)}`, {
      params: { format: "j1", lang: "es" },
      headers: { "User-Agent": WEATHER_USER_AGENT },
      timeout: 6000,
    });
    const cc = res.data?.current_condition?.[0];
    if (!cc || cc.temp_C == null) return null;

    const day = res.data?.weather?.[0];
    const code = Number(cc.weatherCode || 0);
    const desc = cc.lang_es?.[0]?.value || cc.weatherDesc?.[0]?.value || "Tiempo variable";

    return {
      conditionText: desc,
      conditionEmoji: mapWttrEmoji(code),
      tempActual: Math.round(Number(cc.temp_C)),
      tempSensacion: Math.round(Number(cc.FeelsLikeC ?? cc.temp_C)),
      minToday: day?.mintempC != null ? Math.round(Number(day.mintempC)) : null,
      maxToday: day?.maxtempC != null ? Math.round(Number(day.maxtempC)) : null,
      humidity: Math.round(Number(cc.humidity ?? 0)),
      windKmh: Math.round(Number(cc.windspeedKmph ?? 0)),
      precipitationMm: Number(cc.precipMM || 0),
      sourceLabel: "wttr.in",
    };
  } catch (err: any) {
    console.warn("[Clima wttr.in] Falló respaldo:", err?.message || "unknown");
    return null;
  }
}

export async function queryWeatherForCity(
  rawCity: string,
  knownLocation?: GeoLocation | null
): Promise<{ ok: true; data: WeatherQueryResult } | { ok: false; notFound?: boolean; error: string }> {
  const parsed = CityQuerySchema.safeParse(rawCity);
  if (!parsed.success) {
    return { ok: false, error: "Ingresá un nombre de ciudad válido (máximo 80 caracteres)." };
  }

  const city = parsed.data;
  const cityCacheKey = `city:${normalizeComparable(city)}`;
  const coordsCacheKey = knownLocation
    ? `coords:${knownLocation.latitude.toFixed(3)},${knownLocation.longitude.toFixed(3)}`
    : null;

  const cached =
    (coordsCacheKey ? weatherCache.get(coordsCacheKey) : undefined) ||
    weatherCache.get(cityCacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { ok: true, data: cached.result };
  }

  const saveResultToCache = (result: WeatherQueryResult): void => {
    const entry = { result, expiresAt: Date.now() + WEATHER_CACHE_TTL_MS };
    setBoundedCache(weatherCache, cityCacheKey, entry);
    if (coordsCacheKey) {
      setBoundedCache(weatherCache, coordsCacheKey, entry);
    }
    if (result.location) {
      const resolvedCoordsKey = `coords:${result.location.latitude.toFixed(3)},${result.location.longitude.toFixed(3)}`;
      setBoundedCache(weatherCache, resolvedCoordsKey, entry);
    }
  };

  // Prioridad 0: WeatherAPI.com (si WEATHERAPI_KEY está configurada)
  const weatherApiResult = await fetchFromWeatherApi(
    knownLocation ? `${knownLocation.latitude.toFixed(4)},${knownLocation.longitude.toFixed(4)}` : city
  );
  if (weatherApiResult) {
    if (knownLocation) {
      weatherApiResult.locTitle = buildLocationTitle(knownLocation, city);
      weatherApiResult.location = knownLocation;
    }
    saveResultToCache(weatherApiResult);
    return { ok: true, data: weatherApiResult };
  }

  // Geocodificar si no teníamos coordenadas
  let location = knownLocation || null;
  let geocodingErrored = false;
  if (!location) {
    const geo = await resolveCityLocation(city);
    location = geo.location;
    geocodingErrored = geo.geocodingErrored;
    if (!location && !geocodingErrored) {
      return {
        ok: false,
        notFound: true,
        error: `❌ No encontré datos para la localidad "*${city}*". Probá con el nombre exacto del pueblo o ciudad.`,
      };
    }
  }

  // Prioridad 1 & 2: METAR (estación real cercana) + MET Norway (ECMWF) en paralelo
  let snapshot: WeatherSnapshot | null = null;
  if (location) {
    const [metar, metNorway] = await Promise.all([fetchFromMetar(location), fetchFromMetNorway(location)]);
    if (metar && metNorway) {
      snapshot = {
        ...metar,
        minToday: metNorway.minToday,
        maxToday: metNorway.maxToday,
        precipitationMm: metNorway.precipitationMm,
        sourceLabel: `${metar.sourceLabel} • MET Norway`,
      };
    } else {
      snapshot = metar || metNorway;
    }

    // Prioridad 3: Open-Meteo ECMWF
    if (!snapshot) {
      snapshot = await fetchFromOpenMeteoEcmwf(location);
    }
  }

  // Último respaldo: wttr.in
  if (!snapshot) {
    const wttrQuery = location
      ? `${location.name}${location.country ? `, ${location.country}` : ""}`
      : EXPLICIT_COUNTRY_REGEX.test(city)
        ? city
        : `${city}, Argentina`;
    snapshot = await fetchFromWttr(wttrQuery);
  }

  if (!snapshot) {
    return { ok: false, error: "❌ Error al consultar el servicio meteorológico." };
  }

  const result: WeatherQueryResult = {
    locTitle: buildLocationTitle(location, city),
    location,
    snapshot,
  };

  saveResultToCache(result);

  return { ok: true, data: result };
}

export function formatWeatherReport(
  result: WeatherQueryResult,
  footerNote?: string
): string {
  const { locTitle, snapshot } = result;
  let report = `🌤️ *CLIMA EN ${locTitle}*\n\n`;
  report += `• *Estado:* ${snapshot.conditionEmoji} ${snapshot.conditionText}\n`;
  report += `• *Temperatura:* ${snapshot.tempActual}°C\n`;
  report += `• *Sensación térmica:* ${snapshot.tempSensacion}°C\n`;
  if (snapshot.minToday != null && snapshot.maxToday != null) {
    report += `• *Mín / Máx hoy:* ${snapshot.minToday}°C / ${snapshot.maxToday}°C\n`;
  }
  report += `• *Humedad:* ${snapshot.humidity}%\n`;
  report += `• *Viento:* ${snapshot.windKmh} km/h${snapshot.windDir ? ` (${snapshot.windDir})` : ""}\n`;
  if (snapshot.chanceOfRainToday != null && snapshot.chanceOfRainToday > 0) {
    report += `• *Prob. de lluvia hoy:* ${snapshot.chanceOfRainToday}%\n`;
  }
  if (snapshot.precipitationMm > 0) {
    report += `• *Precipitación actual:* ${snapshot.precipitationMm} mm\n`;
  }

  const metaParts: string[] = [];
  if (snapshot.updatedAt) metaParts.push(`Actualizado: ${snapshot.updatedAt}`);
  metaParts.push(snapshot.sourceLabel);

  report += `\n🕒 _${metaParts.join(" • ")}_`;
  if (footerNote) {
    report += `\n${footerNote}`;
  }
  return report.trim();
}
