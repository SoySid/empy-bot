import { Command, CommandContext } from "../types.js";
import {
  startAkinatorGame,
  processAkinatorTurn,
  cancelAkinatorGame,
  getActiveAkinatorGame,
  isAkinatorGameActive,
  ActiveAkinatorGame,
  AkinatorStepResult,
  AkinatorPayoutEntry,
  AKINATOR_MAX_QUESTIONS,
} from "../../services/games/akinator.service.js";
import { checkGameCooldown, setGameCooldown } from "../../services/games/game-cooldown.service.js";

function formatJidMention(jid: string): string {
  const digits = jid.split("@")[0].split(":")[0];
  return digits ? `@${digits}` : "@Jugador";
}

function formatPayoutLines(payouts: AkinatorPayoutEntry[]): string {
  if (payouts.length === 1) {
    const p = payouts[0];
    const balLine =
      p.newBalance !== undefined
        ? `\n• *Tu saldo actual:* *$${p.newBalance.toLocaleString("es-AR")}* fichas`
        : "";
    return `• *Premio cobrado:* +*$${p.amount.toLocaleString("es-AR")}* fichas${balLine}`;
  }
  return payouts
    .map((p) => `• ${formatJidMention(p.jid)}: +*$${p.amount.toLocaleString("es-AR")}* fichas`)
    .join("\n");
}

export function formatAkinatorQuestionText(game: ActiveAkinatorGame): string {
  const topicBadge = game.topic ? ` · _Tema: ${game.topic}_` : "";
  return (
    `🧞 *AKINATOR* (${game.questionCount}/${AKINATOR_MAX_QUESTIONS}${topicBadge})\n\n` +
    `❓ *${game.currentQuestion}*\n\n` +
    `1️⃣ Sí · 2️⃣ No · 3️⃣ No sé\n` +
    `4️⃣ Probablemente sí · 5️⃣ Probablemente no\n` +
    `_Respondan directo en el chat o usen \`!aki cancelar\`._`
  );
}

export async function dispatchAkinatorStepResult(
  sock: any,
  remoteJid: string,
  msg: any,
  _senderProfile: any,
  res: Exclude<AkinatorStepResult, { ignored: true }>
): Promise<void> {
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
      `¿El personaje es *${guess.name}*?${descLine}\n\n` +
      `1️⃣ Sí, adivinaste\n` +
      `2️⃣ No, le erraste`;

    await sock.sendMessage(remoteJid, { text }, { quoted: msg as any });
    return;
  }

  if (res.type === "ask_reveal") {
    const text =
      `🤯 *¡ME GANARON!* (${res.game.questionCount} preguntas y ${res.game.wrongGuessCount} intentos fallidos)\n\n` +
      `Respondan *citando este mensaje* o con \`!aki <personaje>\` para validar la ronda y cobrar el premio.`;

    await sock.sendMessage(remoteJid, { text }, { quoted: msg as any });
    return;
  }

  if (res.type === "bot_won") {
    setGameCooldown(remoteJid);
    const guessName = res.game.currentGuess?.name || "el personaje";
    const mentions = res.payouts.map((p) => p.jid);
    const rewardBlock =
      res.payouts.length > 0
        ? formatPayoutLines(res.payouts)
        : `• *Sin fichas:* Adiviné demasiado rápido (<5 preguntas).`;

    const text =
      `🧞 *¡ADIVINÉ!* Era *${guessName}* en *${res.game.questionCount}* preguntas.\n\n` +
      rewardBlock;

    await sock.sendMessage(
      remoteJid,
      { text, mentions },
      { quoted: msg as any }
    );
    return;
  }

  if (res.type === "user_won") {
    setGameCooldown(remoteJid);
    const mentions = res.payouts.map((p) => p.jid);
    let outcomeBlock = "";
    if (!res.coherent) {
      outcomeBlock =
        `⚠️ *Sin premio:* ${res.comment}\n` +
        `_Si juegan con respuestas coherentes la próxima se llevan el pozo._`;
    } else if (res.allOnCooldown) {
      outcomeBlock =
        `⏳ *Enfriamiento personal de premio:* Ya cobraron una victoria hace menos de 5 minutos.\n` +
        `💬 _${res.comment}_`;
    } else {
      outcomeBlock =
        `💬 _${res.comment}_\n` +
        formatPayoutLines(res.payouts);
    }

    const text =
      `🏆 *¡DERROTARON A AKINATOR!* El personaje era *${res.characterName}*.\n\n` +
      outcomeBlock;

    await sock.sendMessage(
      remoteJid,
      { text, mentions },
      { quoted: msg as any }
    );
  }
}

export const akinatorCommand: Command = {
  name: "akinator",
  aliases: ["aki", "genio"],
  description: "Juega al Akinator grupal contra Empy-Bot (!akinator [tema] | !aki cancelar).",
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

      cancelAkinatorGame(remoteJid);
      setGameCooldown(remoteJid, 30 * 1000);
      await sock.sendMessage(
        remoteJid,
        { text: `🛑 Partida de *Akinator* cancelada (${existing.questionCount} preguntas jugadas).` },
        { quoted: msg as any }
      );
      return;
    }

    // Permitir responder mediante "!aki 1", "!aki si" o revelar con "!aki <personaje>"
    if (args.length > 0 && isAkinatorGameActive(remoteJid)) {
      const stepRes = await processAkinatorTurn(remoteJid, senderJid, cleanText, {
        isExplicitCommand: true,
      });
      if (!stepRes.ignored) {
        await dispatchAkinatorStepResult(sock, remoteJid, msg, senderProfile, stepRes);
        return;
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
          text: `⏱️ *Akinator cancelado por inactividad.* Pasaron 90s sin respuesta (${game.questionCount} preguntas jugadas).`,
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
      `🧠 *Piensen en un personaje* (real o ficticio) y voy a intentar adivinarlo.\n\n` +
      formatAkinatorQuestionText(startRes.game);

    await sock.sendMessage(remoteJid, { text: intro }, { quoted: msg as any });
  },
};
