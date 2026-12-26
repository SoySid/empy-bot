import assert from "node:assert/strict";
import {
  applyCardEffect,
  canPlayCard,
  chooseBotAction,
  createStandardDeck,
  drawFromDeck,
  getPlayableIndices,
} from "../src/services/games/uno/uno.engine.js";
import type { ActiveUnoGame, UnoCard } from "../src/services/games/uno/uno.types.js";
import {
  normalizeUnoColor,
  parseUnoPlayArgs,
  unoBetSchema,
  unoSoloBetSchema,
} from "../src/schemas/uno.schema.js";

function makeBaseGame(): ActiveUnoGame {
  return {
    chatJid: "test@g.us",
    hostJid: "p1@s.whatsapp.net",
    status: "playing",
    isSolo: false,
    betAmount: 0,
    pot: 0,
    paidJids: new Set(),
    startedAt: Date.now(),
    players: [
      { userJid: "p1@s.whatsapp.net", userName: "P1", isBot: false, hand: [], consecutiveTimeouts: 0 },
      { userJid: "p2@s.whatsapp.net", userName: "P2", isBot: false, hand: [], consecutiveTimeouts: 0 },
      { userJid: "p3@s.whatsapp.net", userName: "P3", isBot: false, hand: [], consecutiveTimeouts: 0 },
    ],
    currentPlayerIndex: 0,
    direction: 1,
    deck: [],
    discardPile: [{ color: "red", value: "5" }],
    activeColor: "red",
    pendingDraw: 0,
    pendingDrawType: null,
  };
}

// 1. Mazo oficial de 108 cartas
const deck = createStandardDeck();
assert.equal(deck.length, 108, "El mazo oficial debe tener 108 cartas");
assert.equal(deck.filter((c) => c.value === "0").length, 4, "Debe haber 4 ceros");
assert.equal(deck.filter((c) => c.value === "+2").length, 8, "Debe haber 8 cartas +2");
assert.equal(deck.filter((c) => c.value === "skip").length, 8, "Debe haber 8 cartas skip");
assert.equal(deck.filter((c) => c.value === "reverse").length, 8, "Debe haber 8 cartas reverse");
assert.equal(deck.filter((c) => c.value === "wild").length, 4, "Debe haber 4 comodines");
assert.equal(deck.filter((c) => c.value === "wild4").length, 4, "Debe haber 4 +4");

// 2. Compatibilidad normal
const topRed5: UnoCard = { color: "red", value: "5" };
assert.equal(canPlayCard({ color: "red", value: "9" }, topRed5, "red", 0, null), true);
assert.equal(canPlayCard({ color: "blue", value: "5" }, topRed5, "red", 0, null), true);
assert.equal(canPlayCard({ color: "wild", value: "wild" }, topRed5, "red", 0, null), true);
assert.equal(canPlayCard({ color: "wild", value: "wild4" }, topRed5, "red", 0, null), true);
assert.equal(canPlayCard({ color: "blue", value: "9" }, topRed5, "red", 0, null), false);

// 3. Stacking estricto de +2 y +4
const topPlus2: UnoCard = { color: "red", value: "+2" };
assert.equal(canPlayCard({ color: "yellow", value: "+2" }, topPlus2, "red", 2, "+2"), true);
assert.equal(canPlayCard({ color: "wild", value: "wild4" }, topPlus2, "red", 2, "+2"), false);
assert.equal(canPlayCard({ color: "red", value: "9" }, topPlus2, "red", 2, "+2"), false);

const topPlus4: UnoCard = { color: "wild", value: "wild4" };
assert.equal(canPlayCard({ color: "wild", value: "wild4" }, topPlus4, "blue", 4, "wild4"), true);
assert.equal(canPlayCard({ color: "blue", value: "+2" }, topPlus4, "blue", 4, "wild4"), false);
assert.equal(canPlayCard({ color: "blue", value: "3" }, topPlus4, "blue", 4, "wild4"), false);

// 4. Acumulación +2 -> +4 -> +6 y reversa en 3 jugadores
const g3 = makeBaseGame();
g3.players[0].hand = [{ color: "yellow", value: "1" }];
const outPlus2 = applyCardEffect(g3, g3.players[0], { color: "red", value: "+2" });
assert.equal(outPlus2.newPendingDraw, 2);
assert.equal(g3.pendingDrawType, "+2");
assert.equal(g3.currentPlayerIndex, 1);

g3.players[1].hand = [{ color: "green", value: "2" }];
const outPlus2b = applyCardEffect(g3, g3.players[1], { color: "blue", value: "+2" });
assert.equal(outPlus2b.newPendingDraw, 4);
assert.equal(g3.currentPlayerIndex, 2);

g3.pendingDraw = 0;
g3.pendingDrawType = null;
g3.players[2].hand = [{ color: "blue", value: "3" }];
const outRev = applyCardEffect(g3, g3.players[2], { color: "blue", value: "reverse" });
assert.equal(outRev.reversed, true);
assert.equal(g3.direction, -1);
assert.equal(g3.currentPlayerIndex, 1);

// 5. Reversa con 2 jugadores actúa como salto (repite turno)
const g2 = makeBaseGame();
g2.players = g2.players.slice(0, 2);
g2.players[0].hand = [{ color: "red", value: "8" }];
const outRev2 = applyCardEffect(g2, g2.players[0], { color: "red", value: "reverse" });
assert.equal(outRev2.actedAsSkip, true);
assert.equal(g2.currentPlayerIndex, 0);

// 6. Rebarajado automático cuando se vacía el mazo
const recycleGame = {
  deck: [] as UnoCard[],
  discardPile: [
    { color: "red", value: "1" },
    { color: "blue", value: "2" },
    { color: "green", value: "3" },
  ] as UnoCard[],
};
const drawn = drawFromDeck(recycleGame, 2);
assert.equal(drawn.length, 2);
assert.equal(recycleGame.discardPile[recycleGame.discardPile.length - 1].value, "3");

// 7. IA heurística de Empy
const botGame = makeBaseGame();
const botHand: UnoCard[] = [
  { color: "blue", value: "9" },
  { color: "red", value: "+2" },
  { color: "wild", value: "wild4" },
];
botGame.pendingDraw = 2;
botGame.pendingDrawType = "+2";
const botDecisionStack = chooseBotAction(botHand, botGame);
assert.equal(botDecisionStack.action, "play");
if (botDecisionStack.action === "play") {
  assert.equal(botDecisionStack.cardIndex, 2, "Bajo +2 debe apilar el +2");
}

botGame.pendingDraw = 0;
botGame.pendingDrawType = null;
const noPlay = getPlayableIndices([{ color: "green", value: "9" }], botGame);
assert.deepEqual(noPlay, []);

// 8. Validación Zod de colores y apuestas
assert.equal(normalizeUnoColor("rojo"), "red");
assert.equal(normalizeUnoColor("AZ"), "blue");
assert.equal(normalizeUnoColor("🟡"), "yellow");
assert.equal(normalizeUnoColor("verde"), "green");
assert.equal(normalizeUnoColor("violeta"), null);

assert.equal(unoBetSchema.safeParse("1000").success, true);
assert.equal(unoBetSchema.safeParse("100").success, false);
assert.equal(unoSoloBetSchema.safeParse("25000").success, true);
assert.equal(unoSoloBetSchema.safeParse("30000").success, false);

const parsedPlay = parseUnoPlayArgs(["4", "azul"]);
assert.equal(parsedPlay.ok, true);
if (parsedPlay.ok) {
  assert.equal(parsedPlay.cardIndex, 4);
  assert.equal(parsedPlay.color, "blue");
}
assert.equal(parseUnoPlayArgs(["abc"]).ok, false);
assert.equal(parseUnoPlayArgs(["2", "magenta"]).ok, false);

console.log("✅ Todos los tests unitarios del motor y esquemas de UNO pasaron correctamente.");
