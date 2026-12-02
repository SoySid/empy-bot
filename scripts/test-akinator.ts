import assert from "node:assert/strict";
import "dotenv/config";
import {
  parseAkinatorAnswer,
  extractJsonObject,
  isDuplicateQuestion,
  startAkinatorGame,
  processAkinatorTurn,
  cancelAkinatorGame,
  getActiveAkinatorGame,
  isAkinatorGameActive,
  AKINATOR_BOT_GUESS_REWARD,
  AKINATOR_USER_WIN_REWARD_MIN,
  AKINATOR_USER_WIN_REWARD_MAX,
} from "../src/services/games/akinator.service.js";
import {
  AkinatorTopicSchema,
  AkinatorTurnResponseSchema,
} from "../src/schemas/akinator.schema.js";

async function runTests() {
  console.log("🧪 Probando parser, esquemas, deduplicación y flujo grupal de Akinator...\n");

  // 1. Parser de respuestas 1..5 y lenguaje natural
  assert.equal(parseAkinatorAnswer("1"), "yes");
  assert.equal(parseAkinatorAnswer("Sí!"), "yes");
  assert.equal(parseAkinatorAnswer("2"), "no");
  assert.equal(parseAkinatorAnswer("3"), "unknown");
  assert.equal(parseAkinatorAnswer("4"), "probably");
  assert.equal(parseAkinatorAnswer("5"), "probably_not");
  assert.equal(parseAkinatorAnswer("obvio"), null);
  assert.equal(parseAkinatorAnswer("obvio", true), "yes");
  assert.equal(parseAkinatorAnswer("hola chicos como va"), null);

  // 2. Sanitización de tema y extracción JSON con campos vacíos/null
  const cleanTopic = AkinatorTopicSchema.parse("  fútbol\n<script>alert(1)</script>  ");
  assert.ok(!cleanTopic.includes("\n"));
  assert.ok(!cleanTopic.includes("<"));

  const parsedWithEmpties = extractJsonObject(
    '```json\n{"action":"ask","question":"¿Es real?","guessName":"","guessDescription":null,"confidence":25}\n```'
  );
  const validatedTurn = AkinatorTurnResponseSchema.parse(parsedWithEmpties);
  assert.equal(validatedTurn.action, "ask");
  assert.equal(validatedTurn.guessName, undefined);
  assert.equal(validatedTurn.guessDescription, undefined);

  // 3. Deduplicación exacta y por solapamiento léxico
  const mockHistory = [
    { question: "¿El futbolista nació en Sudamérica?", answerCode: "yes" as const, answerLabel: "Sí" },
    { question: "¿Ganó el Mundial de la FIFA con su selección?", answerCode: "yes" as const, answerLabel: "Sí" },
  ];
  assert.equal(isDuplicateQuestion("¿El futbolista nació en Sudamérica?", mockHistory), true);
  assert.equal(isDuplicateQuestion("¿Tu personaje nació en Sudamérica?", mockHistory), true);
  assert.equal(isDuplicateQuestion("¿Juega actualmente en Europa?", mockHistory), false);

  // 4. Constantes de premio (*4 respecto al base)
  assert.equal(AKINATOR_BOT_GUESS_REWARD, 12000);
  assert.equal(AKINATOR_USER_WIN_REWARD_MIN, 60000);
  assert.equal(AKINATOR_USER_WIN_REWARD_MAX, 100000);

  // 5. Flujo grupal multi-usuario en vivo (5 turnos sin preguntas repetidas)
  const groupJid = "test-akinator-group@g.us";
  const hostJid = "5491100000000@s.whatsapp.net";
  const otherJid = "5491199999999@s.whatsapp.net";

  const startRes = await startAkinatorGame(groupJid, hostJid, "Tester", "fútbol", () => {});
  assert.equal(startRes.success, true);
  assert.ok(startRes.game?.currentQuestion);
  assert.equal(isAkinatorGameActive(groupJid), true);

  const seenQuestions: string[] = [startRes.game!.currentQuestion!];
  console.log("  • P1:", seenQuestions[0]);

  const turns: Array<{ jid: string; ans: string }> = [
    { jid: otherJid, ans: "1" }, // Otro jugador responde y debe ser aceptado
    { jid: hostJid, ans: "1" },
    { jid: otherJid, ans: "2" },
    { jid: hostJid, ans: "1" },
  ];

  for (let i = 0; i < turns.length; i++) {
    const t = turns[i];
    const step = await processAkinatorTurn(groupJid, t.jid, t.ans);
    assert.equal(step.ignored, false, `Turno ${i + 2} no debería ser ignorado`);
    if (!step.ignored) {
      if (step.type === "question") {
        const q = step.game.currentQuestion!;
        console.log(`  • P${i + 2}:`, q);
        const prior = seenQuestions.map((pq) => ({ question: pq, answerCode: "yes" as const, answerLabel: "Sí" }));
        assert.equal(isDuplicateQuestion(q, prior), false, `Pregunta repetida detectada: "${q}"`);
        seenQuestions.push(q);
      } else if (step.type === "guess") {
        console.log(`  • GUESS:`, step.game.currentGuess?.name);
        break;
      }
    }
  }

  const activeBeforeCancel = getActiveAkinatorGame(groupJid);
  assert.ok(activeBeforeCancel);
  console.log("  • Pool de candidatos:", activeBeforeCancel.candidatePool.join(", ") || "(vacío)");

  // Verificar que en fase reveal grupal no capture charla suelta sin citar al bot
  activeBeforeCancel.phase = "reveal";
  const unquotedReveal = await processAkinatorTurn(groupJid, otherJid, "jaja que malo");
  assert.equal(unquotedReveal.ignored, true);

  const cancelled = cancelAkinatorGame(groupJid);
  assert.ok(cancelled);
  assert.ok(cancelled.participants.has(hostJid));
  assert.ok(cancelled.participants.has(otherJid));
  assert.equal(isAkinatorGameActive(groupJid), false);

  console.log("\n✅ Todas las pruebas de Akinator (grupal + anti-repetición) pasaron correctamente.");
  process.exit(0);
}

runTests().catch((err) => {
  console.error("❌ Falló test-akinator:", err);
  process.exit(1);
});
