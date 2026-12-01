import assert from "node:assert/strict";
import "dotenv/config";
import {
  parseAkinatorAnswer,
  extractJsonObject,
  startAkinatorGame,
  processAkinatorTurn,
  cancelAkinatorGame,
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
  console.log("🧪 Probando parser, esquemas y flujo de Akinator...\n");

  // 1. Parser de respuestas 1..5 y lenguaje natural
  assert.equal(parseAkinatorAnswer("1"), "yes");
  assert.equal(parseAkinatorAnswer("Sí!"), "yes");
  assert.equal(parseAkinatorAnswer("2"), "no");
  assert.equal(parseAkinatorAnswer("nop"), "no");
  assert.equal(parseAkinatorAnswer("3"), "unknown");
  assert.equal(parseAkinatorAnswer("no sé"), "unknown");
  assert.equal(parseAkinatorAnswer("4"), "probably");
  assert.equal(parseAkinatorAnswer("probablemente sí"), "probably");
  assert.equal(parseAkinatorAnswer("5"), "probably_not");
  assert.equal(parseAkinatorAnswer("creo que no"), "probably_not");
  assert.equal(parseAkinatorAnswer("hola chicos como va"), null);
  assert.equal(parseAkinatorAnswer("este mensaje es demasiado largo para ser respuesta"), null);

  // 2. Sanitización de tema y extracción JSON
  const cleanTopic = AkinatorTopicSchema.parse("  fútbol\n<script>alert(1)</script>  ");
  assert.ok(!cleanTopic.includes("\n"));
  assert.ok(!cleanTopic.includes("<"));

  const parsedJson = extractJsonObject('```json\n{"action":"ask","question":"¿Es real?","confidence":25}\n```');
  const validatedTurn = AkinatorTurnResponseSchema.parse(parsedJson);
  assert.equal(validatedTurn.action, "ask");
  assert.equal(validatedTurn.confidence, 25);

  // 3. Constantes de premio (*4 respecto al base)
  assert.equal(AKINATOR_BOT_GUESS_REWARD, 12000);
  assert.equal(AKINATOR_USER_WIN_REWARD_MIN, 60000);
  assert.equal(AKINATOR_USER_WIN_REWARD_MAX, 100000);

  // 4. Flujo de partida en vivo (si hay clave configurada) o fallback
  const groupJid = "test-akinator-group@g.us";
  const hostJid = "5491100000000@s.whatsapp.net";
  const otherJid = "5491199999999@s.whatsapp.net";

  const startRes = await startAkinatorGame(groupJid, hostJid, "Tester", "fútbol", () => {});
  assert.equal(startRes.success, true);
  assert.ok(startRes.game?.currentQuestion);
  assert.equal(isAkinatorGameActive(groupJid), true);
  console.log("  • Pregunta 1:", startRes.game?.currentQuestion);

  // Otro usuario no debe interferir
  const otherTurn = await processAkinatorTurn(groupJid, otherJid, "1");
  assert.equal(otherTurn.ignored, true);

  // Turno del anfitrión
  const step2 = await processAkinatorTurn(groupJid, hostJid, "1");
  assert.equal(step2.ignored, false);
  if (!step2.ignored && step2.type === "question") {
    console.log("  • Pregunta 2:", step2.game.currentQuestion);
  }

  // Cancelación limpia
  const cancelled = cancelAkinatorGame(groupJid);
  assert.ok(cancelled);
  assert.equal(isAkinatorGameActive(groupJid), false);

  console.log("\n✅ Todas las pruebas de Akinator pasaron correctamente.");
  process.exit(0);
}

runTests().catch((err) => {
  console.error("❌ Falló test-akinator:", err);
  process.exit(1);
});
