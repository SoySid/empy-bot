import "dotenv/config";
import assert from "node:assert/strict";
import { climaCommand } from "../src/commands/info.js";
import { calculateFeelsLikeC, queryWeatherForCity } from "../src/services/weather.service.js";
import {
  deleteUserWeatherHistory,
  getUserWeatherHistory,
} from "../src/services/weather-history.service.js";
import {
  cleanDisplayName,
  isValidHumanDisplayName,
  normalizeCompactName,
  normalizeName,
  startQuienGame,
} from "../src/services/games/quien.service.js";
import { prisma } from "../src/services/db/prisma.js";

async function runWeatherSimulation() {
  const testUserJid = "5490000000099@s.whatsapp.net";
  const sentMessages: string[] = [];

  const mockSock: any = {
    sendMessage: async (_jid: string, payload: { text?: string }) => {
      if (payload.text) sentMessages.push(payload.text);
    },
  };

  const baseCtx: any = {
    sock: mockSock,
    msg: { key: { remoteJid: "test@g.us", participant: testUserJid } },
    remoteJid: "test@g.us",
    body: "!clima corrientes",
    args: ["corrientes"],
    cleanText: "corrientes",
    senderProfile: { jid: testUserJid, primaryName: "TestUser" },
  };

  try {
    await deleteUserWeatherHistory(testUserJid);

    // 1. Primera consulta: !clima corrientes
    await climaCommand.execute(baseCtx);
    assert.equal(sentMessages.length, 1, "Debe responder 1 mensaje para !clima corrientes");
    const firstMsg = sentMessages[0];
    assert.match(firstMsg, /CLIMA EN CORRIENTES/i, "Debe mostrar Corrientes en el título");
    assert.match(firstMsg, /Sensación térmica:/i, "Debe incluir línea explícita de Sensación térmica");
    assert.match(firstMsg, /Ciudad guardada/i, "Debe confirmar guardado en historial");

    const saved = await getUserWeatherHistory(testUserJid);
    assert.ok(saved, "Debe persistir el historial del usuario");
    assert.equal(saved.lastCity.query.toLowerCase(), "corrientes");

    // 2. Segunda consulta sin ciudad: !clima
    await climaCommand.execute({ ...baseCtx, body: "!clima", args: [], cleanText: "" });
    assert.equal(sentMessages.length, 2, "Debe responder 1 mensaje para !clima sin ciudad");
    const secondMsg = sentMessages[1];
    assert.match(secondMsg, /CLIMA EN CORRIENTES/i, "Debe reutilizar Corrientes automáticamente");
    assert.match(secondMsg, /Usando tu última ciudad/i, "Debe indicar que usó la última ciudad guardada");
    const temp1 = firstMsg.match(/\*Temperatura:\*\s*([^\n]+)/)?.[1];
    const temp2 = secondMsg.match(/\*Temperatura:\*\s*([^\n]+)/)?.[1];
    assert.equal(temp2, temp1, `La temperatura del auto-historial (${temp2}) debe coincidir con la consulta directa (${temp1})`);

    // 2b. Validar consulta directa por coordenadas sin caché previa (Corrientes lat/lon)
    const coordRes = await queryWeatherForCity("Corrientes Test", {
      name: "Corrientes",
      latitude: -27.4668,
      longitude: -58.8334,
      country: "Argentina",
      admin1: "Corrientes",
    });
    assert.equal(coordRes.ok, true, "La consulta directa por coordenadas debe responder correctamente");
    if (coordRes.ok) {
      assert.ok(
        coordRes.data.snapshot.humidity >= 30,
        `La humedad en Corrientes por coordenadas (${coordRes.data.snapshot.humidity}%) no debe apuntar a otra región`
      );
    }

    // 3. Subcomando historial: !clima historial
    await climaCommand.execute({
      ...baseCtx,
      body: "!clima historial",
      args: ["historial"],
      cleanText: "historial",
    });
    assert.equal(sentMessages.length, 3, "Debe responder 1 mensaje para !clima historial");
    assert.match(sentMessages[2], /TU HISTORIAL DE CLIMA/i);
    assert.match(sentMessages[2], /Corrientes/i);

    // 4. Test de sensación térmica (Heat Index, Wind Chill y templado)
    assert.ok(calculateFeelsLikeC(30, 75, 10) >= 35, "Calor húmedo debe elevar la ST");
    assert.ok(calculateFeelsLikeC(5, 60, 25) <= 2, "Frío con viento debe bajar la ST");
    assert.equal(calculateFeelsLikeC(30, 30, 10), 30, "Calor seco no debe restar grados artificialmente");

    // 5. Fallback sin API key (METAR + MET Norway)
    const prevKey = process.env.WEATHERAPI_KEY;
    delete process.env.WEATHERAPI_KEY;
    try {
      const fallbackRes = await queryWeatherForCity("Chivilcoy");
      assert.equal(fallbackRes.ok, true, "Fallback sin WEATHERAPI_KEY debe funcionar (Chivilcoy)");
      if (fallbackRes.ok) {
        console.log("[Fallback Chivilcoy] Fuente:", fallbackRes.data.snapshot.sourceLabel, "| Temp:", fallbackRes.data.snapshot.tempActual + "°C | ST:", fallbackRes.data.snapshot.tempSensacion + "°C");
      }
    } finally {
      if (prevKey) process.env.WEATHERAPI_KEY = prevKey;
    }

    console.log("\n=== SIMULACIÓN 1: !clima corrientes ===\n" + firstMsg);
    console.log("\n=== SIMULACIÓN 2: !clima (auto-historial) ===\n" + secondMsg);
    console.log("\n=== SIMULACIÓN 3: !clima historial ===\n" + sentMessages[2]);
  } finally {
    await deleteUserWeatherHistory(testUserJid);
  }
}

async function runQuienTests() {
  // 1. Normalización y limpieza de nombres decorados
  assert.equal(normalizeName("꧁Dani꧂"), "dani");
  assert.equal(normalizeName("%dani%"), "dani");
  assert.equal(normalizeName("亗Dani亗"), "dani");
  assert.equal(normalizeName("Dani ツ"), "dani");
  assert.equal(normalizeName("𝕯𝖆𝖓𝖎"), "dani");
  assert.equal(normalizeCompactName("%da%ni%"), "dani");
  assert.equal(normalizeCompactName("d.a.n.i"), "dani");
  assert.equal(cleanDisplayName("꧁Dani꧂"), "Dani");
  assert.equal(cleanDisplayName("%dani%"), "dani");
  assert.equal(cleanDisplayName("Estelita 👑✨"), "Estelita");
  assert.equal(cleanDisplayName("Ezequiel Lagraña"), "Ezequiel Lagraña");

  // 2. Exclusión de códigos numéricos / LIDs / placeholders
  assert.equal(isValidHumanDisplayName("@5493513598819"), false);
  assert.equal(isValidHumanDisplayName("23123343233423321"), false);
  assert.equal(isValidHumanDisplayName("Usuario"), false);
  assert.equal(isValidHumanDisplayName("Usuario_2384"), false);
  assert.equal(isValidHumanDisplayName("Empy"), false);
  assert.equal(isValidHumanDisplayName("lid_1234567890"), false);

  assert.equal(isValidHumanDisplayName("꧁Dani꧂"), true);
  assert.equal(isValidHumanDisplayName("Dany"), true);
  assert.equal(isValidHumanDisplayName("Sid"), true);
  assert.equal(isValidHumanDisplayName("Vel"), true);
  assert.equal(isValidHumanDisplayName("arita"), true);
  assert.equal(isValidHumanDisplayName("Jesús"), true);

  // 3. Prueba en vivo contra DB del grupo (restaurando estado de historial al terminar)
  const groupJid = process.env.GROUP_JID;
  if (groupJid) {
    const historyKey = `state:quien_history:${groupJid}`;
    const prevRow = await prisma.baileysSession.findUnique({ where: { key: historyKey } });
    try {
      const startRes = await startQuienGame(groupJid, async () => {});
      assert.equal(startRes.success, true, `startQuienGame debe iniciar bien: ${startRes.error}`);
      assert.ok(startRes.game);
      clearTimeout(startRes.game.timer);

      const suspectNames = startRes.game.candidates.map((c) => c.name);
      const uniqueJids = new Set(startRes.game.candidates.map((c) => c.jid));
      const uniqueNormNames = new Set(suspectNames.map((n) => normalizeName(n)));
      assert.equal(uniqueJids.size, startRes.game.candidates.length, "No debe haber JIDs duplicados en sospechosos");
      assert.equal(
        uniqueNormNames.size,
        suspectNames.length,
        `No debe haber nombres repetidos en sospechosos (recibido: ${suspectNames.join(" • ")})`
      );

      for (const c of startRes.game.candidates) {
        assert.equal(
          isValidHumanDisplayName(c.name),
          true,
          `Ningún sospechoso puede tener nombre numérico/inválido (encontrado: ${c.name})`
        );
        assert.equal(c.jid.endsWith("@g.us"), false, "Ningún sospechoso puede ser un JID de grupo");
      }

      // Verificar que si Dani está entre los candidatos, acepta "dani" sin símbolos
      const daniCandidate = startRes.game.candidates.find((c) => normalizeName(c.name) === "dani");
      if (daniCandidate) {
        const accepted = startRes.game.acceptedNamesByJid.get(daniCandidate.jid);
        assert.ok(accepted?.has("dani"), "Dani debe aceptar 'dani' sin símbolos");
        assert.equal(daniCandidate.name, "Dani", "Dani debe mostrarse limpio sin adornos ꧁꧂");
      }

      console.log("\n=== SIMULACIÓN !quien (DB real del grupo) ===");
      console.log("Sospechosos:", suspectNames.join(" • "));
      console.log("Autor elegido (limpio):", startRes.game.winnerName);
    } finally {
      if (prevRow) {
        await prisma.baileysSession.upsert({
          where: { key: historyKey },
          update: { value: prevRow.value },
          create: { key: historyKey, value: prevRow.value },
        });
      }
    }
  }
}

async function main() {
  await runWeatherSimulation();
  await runQuienTests();
  console.log("\n✅ TODAS LAS PRUEBAS DE !clima Y !quien PASARON CORRECTAMENTE.");
  await prisma.$disconnect();
}

main().catch(async (err) => {
  console.error("❌ FALLÓ PRUEBA:", err);
  await prisma.$disconnect();
  process.exit(1);
});
