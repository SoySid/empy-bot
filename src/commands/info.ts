import { Command, CommandContext } from "./types.js";
import axios from "axios";
import {
  formatWeatherReport,
  queryWeatherForCity,
  type GeoLocation,
} from "../services/weather.service.js";
import {
  getUserWeatherHistory,
  recordUserWeatherQuery,
} from "../services/weather-history.service.js";
import { resolveToCanonicalJid } from "../services/whatsapp-identity.js";

export const dolarCommand: Command = {
  name: "dolar",
  aliases: ["dólar", "usd", "cotizacion", "cotizaciones"],
  description: "Muestra las cotizaciones actuales del dólar en Argentina.",
  execute: async ({ sock, msg, remoteJid }: CommandContext) => {
    try {
      const res = await axios.get("https://dolarapi.com/v1/dolares", { timeout: 6000 });
      const data: any[] = res.data;

      if (!Array.isArray(data) || data.length === 0) {
        throw new Error("Respuesta inválida de DolarApi");
      }

      const relevant = ["Oficial", "Blue", "Tarjeta", "Bolsa", "Contado con liquidación", "Cripto"];
      const filtered = data.filter((d) => relevant.some((r) => r.toLowerCase() === d.nombre.toLowerCase()));

      const lines = (filtered.length > 0 ? filtered : data.slice(0, 5)).map((d) => {
        return `💵 *${d.nombre}:*\n  • Compra: *$${d.compra}* | Venta: *$${d.venta}*`;
      });

      const updated = data[0]?.fechaActualizacion
        ? new Date(data[0].fechaActualizacion).toLocaleTimeString("es-AR", {
            hour: "2-digit",
            minute: "2-digit",
          })
        : "";

      const text = `📈 *COTIZACIÓN DÓLAR (ARGENTINA)*\n\n${lines.join("\n\n")}${
        updated ? `\n\n🕒 _Actualizado: ${updated} hs_` : ""
      }`;

      await sock.sendMessage(remoteJid, { text }, { quoted: msg as any });
    } catch (err) {
      console.error("[Dolar Command] Error:", err);
      await sock.sendMessage(
        remoteJid,
        { text: "❌ No pude obtener las cotizaciones del dólar en este momento." },
        { quoted: msg as any }
      );
    }
  },
};

export { resolveCityLocation, type GeoLocation, type WeatherSnapshot } from "../services/weather.service.js";

export const climaCommand: Command = {
  name: "clima",
  aliases: ["tiempo", "temperatura", "weather"],
  description: "Consulta el clima actual con sensación térmica e historial automático por usuario (!clima [ciudad|historial]).",
  execute: async ({ sock, msg, remoteJid, cleanText, senderProfile }: CommandContext) => {
    const rawUserJid = senderProfile?.jid || msg.key?.participant || remoteJid;
    const userJid = rawUserJid ? await resolveToCanonicalJid(rawUserJid) : "";
    const trimmedInput = cleanText.trim();
    const normalizedInput = trimmedInput
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();

    try {
      // Subcomando: !clima historial
      if (normalizedInput === "historial" || normalizedInput === "history") {
        const history = userJid ? await getUserWeatherHistory(userJid) : null;
        if (!history || history.recent.length === 0) {
          await sock.sendMessage(
            remoteJid,
            { text: "📍 Todavía no tenés ciudades guardadas. Probá con `!clima corrientes` y la guardo para la próxima." },
            { quoted: msg as any }
          );
          return;
        }

        const lines = history.recent.map((item, idx) =>
          `${idx + 1}. *${item.displayName}*${idx === 0 ? " _(última consulta)_" : ""}`
        );
        const text =
          `📍 *TU HISTORIAL DE CLIMA*\n\n` +
          `${lines.join("\n")}\n\n` +
          `_Escribí \`!clima\` para consultar la última o \`!clima <ciudad>\` para cambiar._`;

        await sock.sendMessage(remoteJid, { text }, { quoted: msg as any });
        return;
      }

      let cityToQuery = trimmedInput;
      let knownLocation: GeoLocation | null = null;
      let isFromHistory = false;
      let usedDefault = false;

      if (!cityToQuery) {
        const history = userJid ? await getUserWeatherHistory(userJid) : null;
        if (history?.lastCity) {
          cityToQuery = history.lastCity.query;
          isFromHistory = true;
          if (
            typeof history.lastCity.latitude === "number" &&
            typeof history.lastCity.longitude === "number"
          ) {
            knownLocation = {
              name: history.lastCity.displayName,
              latitude: history.lastCity.latitude,
              longitude: history.lastCity.longitude,
              country: history.lastCity.country,
              admin1: history.lastCity.admin1,
            };
          }
        } else {
          cityToQuery = "Buenos Aires";
          usedDefault = true;
        }
      }

      const res = await queryWeatherForCity(cityToQuery, knownLocation);
      if (!res.ok) {
        await sock.sendMessage(remoteJid, { text: res.error }, { quoted: msg as any });
        return;
      }

      let footerNote: string | undefined;
      if (trimmedInput && userJid) {
        const resolvedName = res.data.location?.name || trimmedInput;
        await recordUserWeatherQuery(userJid, {
          query: trimmedInput,
          displayName: resolvedName,
          latitude: res.data.location?.latitude,
          longitude: res.data.location?.longitude,
          country: res.data.location?.country,
          admin1: res.data.location?.admin1,
          queriedAt: new Date().toISOString(),
        });
        footerNote = "💾 _Ciudad guardada para próximas consultas con `!clima`_";
      } else if (isFromHistory) {
        const label = res.data.location?.name || cityToQuery;
        footerNote = `📍 _Usando tu última ciudad: ${label} (cambiá con \`!clima <ciudad>\`)_`;
      } else if (usedDefault) {
        footerNote = "💡 _Tip: escribí `!clima <tu ciudad>` una vez y la guardo para la próxima._";
      }

      const report = formatWeatherReport(res.data, footerNote);
      await sock.sendMessage(remoteJid, { text: report }, { quoted: msg as any });
    } catch (err) {
      console.error("[Clima Command] Error:", err);
      await sock.sendMessage(
        remoteJid,
        { text: "❌ Error al consultar el servicio meteorológico." },
        { quoted: msg as any }
      );
    }
  },
};

export const tiempoCommand = climaCommand;

export const hoyCommand: Command = {
  name: "hoy",
  aliases: ["efemerides", "undiacomohoy", "efemeride"],
  description: "Muestra acontecimientos históricos y efemérides ocurridas un día como hoy.",
  execute: async ({ sock, msg, remoteJid }: CommandContext) => {
    try {
      const now = new Date();
      const month = String(now.getMonth() + 1).padStart(2, "0");
      const day = String(now.getDate()).padStart(2, "0");

      const url = `https://es.wikipedia.org/api/rest_v1/feed/onthisday/events/${month}/${day}`;
      const res = await axios.get(url, {
        headers: {
          "User-Agent": "EmpyBot/1.0 (https://github.com/empy-bot; bot@empy.local)",
        },
        timeout: 6000,
      });

      const events: Array<{ year: number; text: string }> = res.data?.events || [];
      if (!events || events.length === 0) {
        await sock.sendMessage(
          remoteJid,
          { text: `📜 No encontré efemérides registradas para el día ${day}/${month}.` },
          { quoted: msg as any }
        );
        return;
      }

      // Tomar una muestra representativa de 4 o 5 eventos variados a lo largo de la historia
      const step = Math.max(1, Math.floor(events.length / 5));
      const picked: Array<{ year: number; text: string }> = [];
      for (let i = 0; i < events.length && picked.length < 5; i += step) {
        picked.push(events[i]);
      }

      const lines = picked.map((ev) => `• *Año ${ev.year}:* ${ev.text}`);

      const header = `📜 *UN DÍA COMO HOY (${day}/${month})*\n_Efemérides destacadas de la historia:_\n\n`;
      const text = header + lines.join("\n\n");

      await sock.sendMessage(remoteJid, { text }, { quoted: msg as any });
    } catch (err) {
      console.error("[Hoy Command] Error:", err);
      await sock.sendMessage(
        remoteJid,
        { text: "❌ No pude obtener las efemérides del día en este momento." },
        { quoted: msg as any }
      );
    }
  },
};

export const cumpleCommand: Command = {
  name: "cumple",
  aliases: ["cumpleanos", "cumpleaños", "aniversario", "bday"],
  description: "Muestra la fecha oficial de cumpleaños y aniversario de Empy-Bot.",
  execute: async ({ sock, remoteJid, msg }: CommandContext) => {
    const text =
      `🎂 *CUMPLEAÑOS OFICIAL DE EMPY-BOT* 🎉\n\n` +
      `• *Fecha de Nacimiento:* 22 de Agosto\n` +
      `• *Signo Zodiacal:* Leo en cúspide con Virgo ♌♍\n` +
      `• *Creador:* Alfred (Sid)\n\n` +
      `_¡Anoten la fecha para los festejos y las empanadas!_ 🥟🍾`;

    await sock.sendMessage(remoteJid, { text }, { quoted: msg as any });
  },
};

