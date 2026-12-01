import { Command, CommandContext } from "../types.js";
import {
  startAkinatorGame,
  processAkinatorTurn,
  cancelAkinatorGame,
  getActiveAkinatorGame,
  isAkinatorGameActive,
  ActiveAkinatorGame,
  AkinatorStepResult,
  AKINATOR_MAX_QUESTIONS,
} from "../../services/games/akinator.service.js";
import { checkGameCooldown, setGameCooldown } from "../../services/games/game-cooldown.service.js";
import { isBotOwner } from "../../services/admin-economy.service.js";

function formatMention(senderProfile: any, fallbackJid: string): string {
  const digits =
    senderProfile?.phone ||
    (senderProfile?.jid ? senderProfile.jid.split("@")[0].split(":")[0] : fallbackJid.split("@")[0].split(":")[0]);
  return digits ? `@${digits}` : `@${senderProfile?.primaryName || "Jugador"}`;
}

export function formatAkinatorQuestionText(game: ActiveAkinatorGame): string {
  const topicBadge = game.topic ? ` · _Tema: ${game.topic}_` : "";
  return (
    `🧞 *AKINATOR* (${game.questionCount}/${AKINATOR_MAX_QUESTIONS}${topicBadge})\n\n` +
    `❓ *${game.currentQuestion}*\n\n` +
    `1️⃣ Sí · 2️⃣ No · 3️⃣ No sé\n` +
    `4️⃣ Probablemente sí · 5️⃣ Probablemente no\n` +
    `_Respondé directo en el chat (solo ${game.hostName}) o usá \`!aki cancelar\`._`
  );
}

export async function dispatchAkinatorStepResult(
  sock: any,
  remoteJid: string,
  msg: any,
  senderProfile: any,
  res: Exclude<AkinatorStepResult, { ignored: true }>
): Promise<void> {
  const hostJid = res.game.hostJid;
  const mention = formatMention(senderProfile, hostJid);

  if (res.type === "question") {
    await sock.sendMessage(
      remoteJid,
      { text: formatAkinatorQuestionText(res.game) },
      { quoted: msg as any }
    );
    return;
  }

  if (res.type === "guess") {
    const guess = res.game.currentGuess!;
    const descLine = guess.description ? `\n_${guess.description}_` : "";
    const text =
      `🔮 *¡CREO QUE LO TENGO!* (Pregunta ${res.game.questionCount}/${AKINATOR_MAX_QUESTIONS})\n\n` +
      `¿Tu personaje es *${guess.name}*?${descLine}\n\n` +
      `1️⃣ Sí, adivinaste\n` +
      `2️⃣ No, le erraste`;

    await sock.sendMessage(remoteJid, { text }, { quoted: msg as any });
    return;
  }

  if (res.type === "ask_reveal") {
    const text =
      `🤯 *¡ME GANASTE!* (${res.game.questionCount} preguntas y ${res.game.wrongGuessCount} intentos fallidos)\n\n` +
      `${mention}, escribime en el chat *en qué personaje estabas pensando* para validar la ronda y cobrar tu premio.`;

    await sock.sendMessage(
      remoteJid,
      { text, mentions: [hostJid] },
      { quoted: msg as any }
    );
    return;
  }

  if (res.type === "bot_won") {
    setGameCooldown(remoteJid);
    const guessName = res.game.currentGuess?.name || "tu personaje";
    const rewardBlock =
      res.reward > 0
        ? `• *Bonus de ronda:* +*$${res.reward.toLocaleString("es-AR")}* fichas\n` +
          `• *Tu saldo actual:* *$${res.newBalance?.toLocaleString("es-AR")}* fichas`
        : `• *Sin fichas:* Adiviné demasiado rápido (<5 preguntas).`;

    const text =
      `🧞 *¡ADIVINÉ!* Era *${guessName}* en *${res.game.questionCount}* preguntas.\n\n` +
      `👤 *Jugador:* ${mention}\n` +
      rewardBlock;

    await sock.sendMessage(
      remoteJid,
      { text, mentions: [hostJid] },
      { quoted: msg as any }
    );
    return;
  }

  if (res.type === "user_won") {
    setGameCooldown(remoteJid);
    let outcomeBlock = "";
    if (!res.coherent) {
      outcomeBlock =
        `⚠️ *Sin premio:* ${res.comment}\n` +
        `_Si jugás con respuestas coherentes la próxima te llevás el pozo._`;
    } else if (res.onCooldown) {
      outcomeBlock =
        `⏳ *Enfriamiento personal de premio:* Ya cobraste una victoria hace menos de 5 minutos.\n` +
        `💬 _${res.comment}_`;
    } else {
      outcomeBlock =
        `💬 _${res.comment}_\n` +
        `• *Premio cobrado:* +*$${res.reward.toLocaleString("es-AR")}* fichas\n` +
        `• *Tu saldo actual:* *$${res.newBalance?.toLocaleString("es-AR")}* fichas`;
    }

    const text =
      `🏆 *¡DERROTASTE A AKINATOR!* ${mention} pensó en *${res.characterName}*.\n\n` +
      outcomeBlock;

    await sock.sendMessage(
      remoteJid,
      { text, mentions: [hostJid] },
      { quoted: msg as any }
    );
  }
}

export const akinatorCommand: Command = {
  name: "akinator",
  aliases: ["aki", "genio"],
  description: "Juega al Akinator contra Empy-Bot (!akinator [tema] | !aki cancelar).",
  execute: async ({ sock, remoteJid, msg, args, cleanText, senderProfile }: CommandContext) => {
    const senderJid = senderProfile?.jid || msg.key?.participant || remoteJid;
    const senderName = senderProfile?.primaryName || senderProfile?.phone || "Jugador";
    const firstArg = (args[0] || "").trim().toLowerCase();

    if (firstArg === "cancelar" || firstArg === "salir" || firstArg === "rendirse" || firstArg === "stop") {
      const existing = getActiveAkinatorGame(remoteJid);
      if (!existing) {
        await sock.sendMessage(
          remoteJid,
          { text: "No hay ninguna partida de *Akinator* activa en este chat." },
          { quoted: msg as any }
        );
        return;
      }

      const canCancel =
        existing.hostJid === senderJid ||
        isBotOwner(senderProfile, senderJid);

      if (!canCancel) {
        await sock.sendMessage(
          remoteJid,
          { text: `Solo *${existing.hostName}* (o el admin del bot) puede cancelar esta partida de Akinator.` },
          { quoted: msg as any }
        );
        return;
      }

      cancelAkinatorGame(remoteJid);
      setGameCooldown(remoteJid, 30 * 1000);
      await sock.sendMessage(
        remoteJid,
        { text: `🛑 Partida de *Akinator* cancelada (${existing.questionCount} preguntas jugadas).` },
        { quoted: msg as any }
      );
      return;
    }

    // Permitir responder mediante "!aki 1", "!aki si", etc. si la partida es del mismo usuario
    if (args.length > 0 && isAkinatorGameActive(remoteJid)) {
      const existing = getActiveAkinatorGame(remoteJid);
      if (existing && existing.hostJid === senderJid) {
        const stepRes = await processAkinatorTurn(remoteJid, senderJid, cleanText);
        if (!stepRes.ignored) {
          await dispatchAkinatorStepResult(sock, remoteJid, msg, senderProfile, stepRes);
          return;
        }
      }
    }

    const cd = checkGameCooldown(remoteJid, senderProfile, senderJid);
    if (!cd.canStart) {
      await sock.sendMessage(
        remoteJid,
        { text: `⏳ *Minijuegos en enfriamiento:* Esperen *${cd.remainingSeconds}s* antes de iniciar otra partida en el grupo.` },
        { quoted: msg as any }
      );
      return;
    }

    const onTimeout = async (game: ActiveAkinatorGame) => {
      setGameCooldown(remoteJid);
      await sock
        .sendMessage(remoteJid, {
          text: `⏱️ *Akinator cancelado por inactividad.* ${game.hostName} dejó pasar demasiado tiempo sin responder.`,
        })
        .catch(() => {});
    };

    const startRes = await startAkinatorGame(remoteJid, senderJid, senderName, cleanText, onTimeout);
    if (!startRes.success || !startRes.game) {
      await sock.sendMessage(
        remoteJid,
        { text: startRes.error || "No se pudo iniciar Akinator." },
        { quoted: msg as any }
      );
      return;
    }

    const intro =
      `🧠 *Pensá en un personaje* (real o ficticio) y yo voy a intentar adivinarlo.\n\n` +
      formatAkinatorQuestionText(startRes.game);

    await sock.sendMessage(remoteJid, { text: intro }, { quoted: msg as any });
  },
};
