import { Command, CommandContext } from "../types.js";
import { isBotOwner } from "../../services/admin-economy.service.js";
import {
  parseUnoPlayArgs,
  unoBetSchema,
  unoSoloBetSchema,
} from "../../schemas/uno.schema.js";
import {
  abortUnoGame,
  addBotToUnoLobby,
  drawUnoCards,
  getActiveUnoGame,
  isUnoLobbyActive,
  joinUnoGame,
  leaveUnoGame,
  playUnoCard,
  resendUnoHand,
  startUnoEarly,
  startUnoLobby,
  startUnoSolo,
} from "../../services/games/uno.service.js";
import {
  formatCard,
  formatColorBadge,
} from "../../services/games/uno/uno.types.js";
import { getTopCard } from "../../services/games/uno/uno.engine.js";

function parseOptionalBet(raw: string | undefined, isSolo: boolean): { ok: true; amount: number } | { ok: false; error: string } {
  if (!raw) return { ok: true, amount: 0 };
  const schema = isSolo ? unoSoloBetSchema : unoBetSchema;
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: `⚠️ ${parsed.error.issues[0]?.message || "Apuesta inválida."}` };
  }
  return { ok: true, amount: parsed.data };
}

export const unoCommand: Command = {
  name: "uno",
  aliases: ["unogame", "unocartas"],
  description: "Inicia o gestiona una partida de UNO (!uno [apuesta] | !uno solo [apuesta]).",
  execute: async (ctx: CommandContext) => {
    const { sock, remoteJid, msg, args, senderProfile } = ctx;
    const senderJid = senderProfile?.jid || msg.key?.participant || remoteJid;
    const senderName = senderProfile?.primaryName || "Jugador";
    const owner = isBotOwner(senderProfile || null, senderJid);
    const sub = args[0]?.toLowerCase();

    if (sub === "solo") {
      const betRes = parseOptionalBet(args[1], true);
      if (!betRes.ok) {
        await sock.sendMessage(remoteJid, { text: betRes.error }, { quoted: msg as any });
        return;
      }
      const res = await startUnoSolo(remoteJid, senderJid, senderName, betRes.amount, sock);
      if (!res.success) {
        await sock.sendMessage(remoteJid, { text: res.error || "No se pudo iniciar la partida." }, { quoted: msg as any });
      }
      return;
    }

    if (sub === "bot") {
      if (isUnoLobbyActive(remoteJid)) {
        const res = await addBotToUnoLobby(remoteJid);
        if (!res.success) {
          await sock.sendMessage(remoteJid, { text: res.error || "No se pudo sumar a Empy." }, { quoted: msg as any });
          return;
        }
        await sock.sendMessage(
          remoteJid,
          { text: `🤖 *Empy* se sentó a la mesa (${res.totalPlayers} jugadores).` },
          { quoted: msg as any }
        );
        return;
      }

      const betRes = parseOptionalBet(args[1], true);
      if (!betRes.ok) {
        await sock.sendMessage(remoteJid, { text: betRes.error }, { quoted: msg as any });
        return;
      }
      const res = await startUnoSolo(remoteJid, senderJid, senderName, betRes.amount, sock);
      if (!res.success) {
        await sock.sendMessage(remoteJid, { text: res.error || "No se pudo iniciar la partida." }, { quoted: msg as any });
      }
      return;
    }

    if (sub === "unirme" || sub === "entrar" || sub === "join") {
      const res = await joinUnoGame(remoteJid, senderJid, senderName);
      if (!res.success) {
        await sock.sendMessage(remoteJid, { text: res.error || "No te pudiste unir." }, { quoted: msg as any });
        return;
      }
      const potNote = res.betAmount && res.betAmount > 0 ? ` · Pozo: *$${res.pot?.toLocaleString("es-AR")}*` : "";
      await sock.sendMessage(
        remoteJid,
        { text: `✅ *${senderName}* se unió al UNO (${res.totalPlayers} jugadores${potNote}).` },
        { quoted: msg as any }
      );
      return;
    }

    if (sub === "empezar" || sub === "ya" || sub === "iniciar" || sub === "start") {
      const res = await startUnoEarly(remoteJid, senderJid, owner, sock);
      if (!res.success) {
        await sock.sendMessage(remoteJid, { text: res.error || "No se pudo iniciar." }, { quoted: msg as any });
      }
      return;
    }

    if (sub === "tirar" || sub === "jugar") {
      const parsed = parseUnoPlayArgs(args.slice(1));
      if (!parsed.ok) {
        await sock.sendMessage(remoteJid, { text: `⚠️ ${parsed.error}` }, { quoted: msg as any });
        return;
      }
      const res = await playUnoCard(remoteJid, senderJid, parsed.cardIndex, parsed.color, sock);
      if (!res.success) {
        await sock.sendMessage(remoteJid, { text: res.error || "No se pudo tirar la carta." }, { quoted: msg as any });
      }
      return;
    }

    if (sub === "robar" || sub === "mazo" || sub === "levantar" || sub === "draw") {
      const res = await drawUnoCards(remoteJid, senderJid, sock);
      if (!res.success) {
        await sock.sendMessage(remoteJid, { text: res.error || "No se pudo robar carta." }, { quoted: msg as any });
      }
      return;
    }

    if (sub === "mano" || sub === "cartas") {
      const res = await resendUnoHand(remoteJid, senderJid, sock);
      if (!res.success) {
        await sock.sendMessage(remoteJid, { text: res.error || "No se pudo enviar tu mano." }, { quoted: msg as any });
        return;
      }
      await sock.sendMessage(remoteJid, { react: { text: "📩", key: msg.key } }).catch(() => {});
      return;
    }

    if (sub === "salir" || sub === "abandonar") {
      const res = await leaveUnoGame(remoteJid, senderJid, sock);
      if (!res.success) {
        await sock.sendMessage(remoteJid, { text: res.error || "No pudiste salir." }, { quoted: msg as any });
        return;
      }
      if (res.message) {
        await sock.sendMessage(remoteJid, { text: res.message }, { quoted: msg as any });
      }
      return;
    }

    if (sub === "terminar" || sub === "cancelar" || sub === "abortar" || sub === "fin") {
      const res = await abortUnoGame(remoteJid, senderJid, owner);
      if (!res.success) {
        await sock.sendMessage(remoteJid, { text: res.error || "No se pudo cancelar." }, { quoted: msg as any });
        return;
      }
      await sock.sendMessage(
        remoteJid,
        { text: `🛑 Partida de UNO cerrada.${res.refunded ? " Apuestas reembolsadas." : ""}` },
        { quoted: msg as any }
      );
      return;
    }

    if (sub === "estado" || sub === "status" || sub === "mesa") {
      const game = getActiveUnoGame(remoteJid);
      if (!game) {
        await sock.sendMessage(
          remoteJid,
          { text: "ℹ️ No hay partida de UNO activa. Iniciá una con `!uno` o `!uno solo`." },
          { quoted: msg as any }
        );
        return;
      }

      const mentions = game.players.filter((p) => !p.isBot).map((p) => p.userJid);
      const list = game.players
        .map((p, i) => {
          const label = p.isBot ? "🤖 Empy" : `@${p.userJid.split("@")[0].split(":")[0]}`;
          const ptr = game.status === "playing" && i === game.currentPlayerIndex ? "👉 " : "";
          const count = game.status === "playing" ? ` (${p.hand.length})` : "";
          return `${ptr}${label}${count}`;
        })
        .join(" · ");

      if (game.status === "lobby") {
        const potInfo = game.betAmount > 0 ? ` · Pozo: *$${game.pot.toLocaleString("es-AR")}*` : " · Gratis";
        await sock.sendMessage(
          remoteJid,
          { text: `⏳ *Lobby de UNO*${potInfo}\n👥 ${list}\nSumate con \`!unirme\`, agregá al bot con \`!uno bot\` o arrancá con \`!uno empezar\`.`, mentions },
          { quoted: msg as any }
        );
        return;
      }

      const topCard = getTopCard(game);
      const dir = game.direction === 1 ? "↻" : "↺";
      const stack = game.pendingDraw > 0 ? ` · ⚠️ *+${game.pendingDraw}*` : "";
      await sock.sendMessage(
        remoteJid,
        {
          text:
            `🎴 Mesa: ${formatCard(topCard)} | 🎨 ${formatColorBadge(game.activeColor)} | 🔄 ${dir}${stack}\n` +
            `👥 ${list}`,
          mentions,
        },
        { quoted: msg as any }
      );
      return;
    }

    // !uno [apuesta] → abrir lobby
    const betRes = parseOptionalBet(args[0], false);
    if (!betRes.ok) {
      await sock.sendMessage(remoteJid, { text: betRes.error }, { quoted: msg as any });
      return;
    }

    const res = await startUnoLobby(remoteJid, senderJid, senderName, betRes.amount, sock);
    if (!res.success) {
      await sock.sendMessage(remoteJid, { text: res.error || "No se pudo abrir la mesa." }, { quoted: msg as any });
      return;
    }

    const betLine =
      betRes.amount > 0
        ? `💰 Apuesta: *$${betRes.amount.toLocaleString("es-AR")}* fichas por jugador\n`
        : `💰 Modo gratis (premio de la casa)\n`;

    const text =
      `🃏 *¡CONVOCATORIA DE UNO!*\n` +
      betLine +
      `• \`!unirme\` · \`!uno bot\` · \`!uno empezar\`\n` +
      `⏳ _Arranca en 45s (mín. 2 jugadores)._`;

    await sock.sendMessage(remoteJid, { text }, { quoted: msg as any });
  },
};

export const tirarCommand: Command = {
  name: "tirar",
  aliases: ["jugar"],
  description: "Tira una carta de tu mano en la partida activa de UNO (!tirar <n> [color]).",
  execute: async ({ sock, remoteJid, msg, args, senderProfile }: CommandContext) => {
    const senderJid = senderProfile?.jid || msg.key?.participant || remoteJid;
    const parsed = parseUnoPlayArgs(args);
    if (!parsed.ok) {
      await sock.sendMessage(remoteJid, { text: `⚠️ ${parsed.error}` }, { quoted: msg as any });
      return;
    }

    const res = await playUnoCard(remoteJid, senderJid, parsed.cardIndex, parsed.color, sock);
    if (!res.success) {
      await sock.sendMessage(remoteJid, { text: res.error || "No se pudo tirar la carta." }, { quoted: msg as any });
    }
  },
};

export const mazoCommand: Command = {
  name: "mazo",
  aliases: ["levantar", "sacar", "draw"],
  description: "Roba carta del mazo en tu turno de UNO y pasa automáticamente al siguiente.",
  execute: async ({ sock, remoteJid, msg, senderProfile }: CommandContext) => {
    const senderJid = senderProfile?.jid || msg.key?.participant || remoteJid;
    const res = await drawUnoCards(remoteJid, senderJid, sock);
    if (!res.success) {
      await sock.sendMessage(remoteJid, { text: res.error || "No se pudo robar del mazo." }, { quoted: msg as any });
    }
  },
};

export const manoCommand: Command = {
  name: "mano",
  aliases: ["miscartas", "vermano"],
  description: "Te reenvía tu mano actualizada de UNO por privado.",
  execute: async ({ sock, remoteJid, msg, senderProfile }: CommandContext) => {
    const senderJid = senderProfile?.jid || msg.key?.participant || remoteJid;
    const res = await resendUnoHand(remoteJid, senderJid, sock);
    if (!res.success) {
      await sock.sendMessage(remoteJid, { text: res.error || "No se pudo enviar tu mano." }, { quoted: msg as any });
      return;
    }
    await sock.sendMessage(remoteJid, { react: { text: "📩", key: msg.key } }).catch(() => {});
  },
};
