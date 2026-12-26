import { WASocket } from "@whiskeysockets/baileys";
import { prisma, withWriteLock } from "../db/prisma.js";
import { resolveOrRegisterUser, updateCachedUser } from "../db/user.service.js";
import { isUserEconomyFrozen } from "../admin-economy.service.js";
import {
  ActiveUnoGame,
  UNO_BOT_DELAY_MS,
  UNO_BOT_JID,
  UNO_INITIAL_HAND_SIZE,
  UNO_LOBBY_DURATION_MS,
  UNO_MAX_PLAYERS,
  UNO_MAX_TIMEOUTS,
  UNO_MIN_PLAYERS,
  UNO_TURN_TIMEOUT_MS,
  UnoCard,
  UnoColor,
  UnoPlayer,
  formatCard,
  formatColorBadge,
  getUnoHouseReward,
  isWildCard,
  sortHand,
} from "./uno/uno.types.js";
import {
  applyCardEffect,
  canPlayCard,
  chooseBotAction,
  createStandardDeck,
  drawFromDeck,
  drawInitialTopCard,
  getNextPlayerIndex,
  getPlayableIndices,
  getTopCard,
  shuffleDeck,
} from "./uno/uno.engine.js";

const activeUnoGames = new Map<string, ActiveUnoGame>();
const chatLocks = new Set<string>();

function formatMention(jid: string, isBot = false): string {
  if (isBot || jid === UNO_BOT_JID) return "🤖 Empy";
  return `@${jid.split("@")[0].split(":")[0]}`;
}

function formatPlayerLabel(player: UnoPlayer): string {
  if (player.isBot) return "🤖 Empy";
  return formatMention(player.userJid);
}

function clearGameTimers(game: ActiveUnoGame): void {
  if (game.lobbyTimer) {
    clearTimeout(game.lobbyTimer);
    game.lobbyTimer = undefined;
  }
  if (game.turnTimer) {
    clearTimeout(game.turnTimer);
    game.turnTimer = undefined;
  }
  if (game.botTimer) {
    clearTimeout(game.botTimer);
    game.botTimer = undefined;
  }
}

async function withChatLock<T>(chatJid: string, fn: () => Promise<T>): Promise<T> {
  while (chatLocks.has(chatJid)) {
    await new Promise((r) => setTimeout(r, 25));
  }
  chatLocks.add(chatJid);
  try {
    return await fn();
  } finally {
    chatLocks.delete(chatJid);
  }
}

async function chargeBetAtomically(userJid: string, amount: number): Promise<{ ok: true; newBalance: number } | { ok: false; error: string }> {
  try {
    const user = await resolveOrRegisterUser(userJid);
    const frozen =
      isUserEconomyFrozen(userJid).frozen ||
      (user.lid ? isUserEconomyFrozen(user.lid).frozen : false) ||
      isUserEconomyFrozen(user.phone).frozen;
    if (frozen) {
      return { ok: false, error: "🧊 Tu economía está congelada. No podés apostar." };
    }

    let newBalance = 0;
    await withWriteLock(async () => {
      await prisma.$transaction(async (tx) => {
        const res = await tx.userProfile.updateMany({
          where: { id: user.id, balance: { gte: amount } },
          data: { balance: { decrement: amount } },
        });
        if (res.count === 0) {
          throw new Error(`Saldo insuficiente. Necesitás *$${amount.toLocaleString("es-AR")}* fichas (tenés *$${user.balance.toLocaleString("es-AR")}*).`);
        }
        const updated = await tx.userProfile.findUnique({
          where: { id: user.id },
          select: { balance: true },
        });
        newBalance = updated?.balance ?? user.balance - amount;
      });
    });

    updateCachedUser(user.jid, { balance: newBalance });
    return { ok: true, newBalance };
  } catch (err: any) {
    return { ok: false, error: err?.message || "No se pudo descontar la apuesta." };
  }
}

async function creditBalanceAtomically(userJid: string, amount: number): Promise<number | null> {
  if (amount <= 0 || userJid === UNO_BOT_JID) return null;
  try {
    const user = await resolveOrRegisterUser(userJid);
    let newBalance = 0;
    await withWriteLock(async () => {
      await prisma.$transaction(async (tx) => {
        const updated = await tx.userProfile.update({
          where: { id: user.id },
          data: { balance: { increment: amount } },
          select: { balance: true },
        });
        newBalance = updated.balance;
      });
    });
    updateCachedUser(user.jid, { balance: newBalance });
    return newBalance;
  } catch (err) {
    console.error(`[UNO Economy] Error acreditando $${amount} a ${userJid}:`, err);
    return null;
  }
}

async function refundAllBettors(game: ActiveUnoGame): Promise<void> {
  if (game.betAmount <= 0 || game.paidJids.size === 0) return;
  for (const jid of game.paidJids) {
    await creditBalanceAtomically(jid, game.betAmount);
  }
  game.paidJids.clear();
  game.pot = 0;
}

function buildHandText(game: ActiveUnoGame, player: UnoPlayer, isYourTurn: boolean): string {
  const topCard = getTopCard(game);
  const playable = new Set(getPlayableIndices(player.hand, game));
  const title = isYourTurn
    ? `🃏 *TU TURNO DE UNO* (${player.hand.length} ${player.hand.length === 1 ? "carta" : "cartas"})`
    : `🃏 *TU MANO DE UNO* (${player.hand.length} ${player.hand.length === 1 ? "carta" : "cartas"})`;

  const lines = player.hand.map((card, i) => {
    const num = i + 1;
    const mark = isYourTurn && playable.has(num) ? " ✅" : "";
    return `${num}. ${formatCard(card)}${mark}`;
  });

  const stackLine =
    game.pendingDraw > 0
      ? `\n⚠️ Acumulado: *+${game.pendingDraw}* (solo podés apilar *${game.pendingDrawType === "wild4" ? "+4" : "+2"}* o levantar)`
      : "";

  const footer = isYourTurn
    ? `\n\n💡 Grupo: \`!tirar <n>\` (comodín: \`!tirar <n> azul\`) o \`!mazo\``
    : `\n\n💡 Esperá tu turno en el grupo.`;

  return (
    `${title}\n` +
    `Mesa: ${formatCard(topCard)} (${formatColorBadge(game.activeColor)})` +
    `${stackLine}\n\n` +
    lines.join("\n") +
    footer
  );
}

async function sendPlayerHandDm(
  sock: WASocket,
  game: ActiveUnoGame,
  player: UnoPlayer,
  isYourTurn: boolean
): Promise<boolean> {
  if (player.isBot) return true;
  const text = buildHandText(game, player, isYourTurn);
  try {
    await sock.sendMessage(player.userJid, { text });
    return true;
  } catch (err) {
    console.warn(`[UNO DM] No se pudo enviar mano a ${player.userJid}:`, err);
    return false;
  }
}

function buildCompactTurnText(game: ActiveUnoGame, actionLine: string): { text: string; mentions: string[] } {
  const topCard = getTopCard(game);
  const current = game.players[game.currentPlayerIndex];
  const dirArrow = game.direction === 1 ? "↻" : "↺";
  const mentions: string[] = [];

  for (const p of game.players) {
    if (!p.isBot) mentions.push(p.userJid);
  }

  const stackPart = game.pendingDraw > 0 ? ` · ⚠️ *+${game.pendingDraw}*` : "";
  const turnHint =
    game.pendingDraw > 0
      ? ` — Apilá *${game.pendingDrawType === "wild4" ? "+4" : "+2"}* o \`!mazo\``
      : ` — \`!tirar <n>\` | \`!mazo\` | \`!mano\``;

  const text =
    `${actionLine}${stackPart}\n` +
    `🎴 Mesa: ${formatCard(topCard)} | 🎨 ${formatColorBadge(game.activeColor)} | 🔄 ${dirArrow}\n` +
    `👉 Turno de ${formatPlayerLabel(current)} (${current.hand.length})${current.isBot ? "..." : turnHint}`;

  return { text, mentions };
}

function scheduleNextTurn(game: ActiveUnoGame, sock: WASocket): void {
  if (game.turnTimer) {
    clearTimeout(game.turnTimer);
    game.turnTimer = undefined;
  }
  if (game.botTimer) {
    clearTimeout(game.botTimer);
    game.botTimer = undefined;
  }

  if (game.status !== "playing") return;
  const current = game.players[game.currentPlayerIndex];
  if (!current) return;

  if (current.isBot) {
    game.botTimer = setTimeout(() => {
      void executeBotTurn(game.chatJid, sock);
    }, UNO_BOT_DELAY_MS);
    return;
  }

  game.turnTimer = setTimeout(() => {
    void handleTurnTimeout(game.chatJid, current.userJid, sock);
  }, UNO_TURN_TIMEOUT_MS);
}

async function finishGameWithWinner(
  game: ActiveUnoGame,
  winner: UnoPlayer,
  lastCard: UnoCard,
  sock: WASocket
): Promise<void> {
  clearGameTimers(game);
  activeUnoGames.delete(game.chatJid);

  const mentions = game.players.filter((p) => !p.isBot).map((p) => p.userJid);
  const standings = game.players
    .filter((p) => p.userJid !== winner.userJid)
    .map((p) => `• ${formatPlayerLabel(p)}: ${p.hand.length} ${p.hand.length === 1 ? "carta" : "cartas"}`)
    .join("\n");

  const chosenColorInfo = isWildCard(lastCard) ? ` (eligió ${formatColorBadge(game.activeColor)})` : "";
  let prizeLine = "";

  if (winner.isBot) {
    prizeLine =
      game.betAmount > 0
        ? `💸 La casa se quedó con el pozo (*$${game.pot.toLocaleString("es-AR")}* fichas).`
        : `😏 _Esta vez ganó Empy. ¡Mandá \`!uno solo\` para la revancha!_`;
  } else if (game.betAmount > 0) {
    const payout = game.isSolo ? game.betAmount * 2 : game.pot;
    const newBalance = await creditBalanceAtomically(winner.userJid, payout);
    const balNote = newBalance !== null ? ` · Saldo: *$${newBalance.toLocaleString("es-AR")}*` : "";
    prizeLine = `💰 *Premio:* +*$${payout.toLocaleString("es-AR")}* fichas${balNote}`;
  } else {
    const reward = getUnoHouseReward(game.players.length, game.isSolo);
    const newBalance = await creditBalanceAtomically(winner.userJid, reward);
    const balNote = newBalance !== null ? ` · Saldo: *$${newBalance.toLocaleString("es-AR")}*` : "";
    prizeLine = `💰 *Premio de la casa:* +*$${reward.toLocaleString("es-AR")}* fichas${balNote}`;
  }

  const text =
    `🏆 *¡${formatPlayerLabel(winner)} GANÓ EL UNO!* 🎉\n` +
    `🎴 Última carta: ${formatCard(lastCard)}${chosenColorInfo}\n\n` +
    (standings ? `📊 *Restantes:*\n${standings}\n\n` : "") +
    `${prizeLine}`;

  await sock.sendMessage(game.chatJid, { text, mentions }).catch(() => {});
}

async function launchUnoRound(chatJid: string, sock: WASocket): Promise<void> {
  await withChatLock(chatJid, async () => {
    const game = activeUnoGames.get(chatJid);
    if (!game || game.status !== "lobby") return;

    clearGameTimers(game);

    if (game.players.length < UNO_MIN_PLAYERS) {
      activeUnoGames.delete(chatJid);
      await refundAllBettors(game);
      await sock
        .sendMessage(chatJid, {
          text: `⏱️ *Convocatoria de UNO cancelada:* se necesitan al menos *${UNO_MIN_PLAYERS} jugadores*.${game.betAmount > 0 ? " Apuestas reembolsadas." : ""}`,
        })
        .catch(() => {});
      return;
    }

    game.status = "playing";
    game.deck = shuffleDeck(createStandardDeck());
    game.discardPile = [];
    game.direction = 1;
    game.pendingDraw = 0;
    game.pendingDrawType = null;

    // El primer turno arranca en un humano si hay alguno
    const humanIndices = game.players
      .map((p, i) => (!p.isBot ? i : -1))
      .filter((i) => i >= 0);
    game.currentPlayerIndex =
      humanIndices.length > 0
        ? humanIndices[Math.floor(Math.random() * humanIndices.length)]
        : 0;

    for (const player of game.players) {
      player.hand = sortHand(drawFromDeck(game, UNO_INITIAL_HAND_SIZE));
      player.consecutiveTimeouts = 0;
    }

    const topCard = drawInitialTopCard(game.deck);
    game.discardPile.push(topCard);
    game.activeColor = topCard.color as UnoColor;

    // Enviar mano por DM a todos los jugadores humanos al inicio
    const dmFailures: string[] = [];
    for (let i = 0; i < game.players.length; i++) {
      const p = game.players[i];
      if (p.isBot) continue;
      const isTurn = i === game.currentPlayerIndex;
      const ok = await sendPlayerHandDm(sock, game, p, isTurn);
      if (!ok) dmFailures.push(formatPlayerLabel(p));
    }

    const current = game.players[game.currentPlayerIndex];
    const mentions = game.players.filter((p) => !p.isBot).map((p) => p.userJid);
    const playersSummary = game.players
      .map((p) => `${formatPlayerLabel(p)} (${p.hand.length})`)
      .join(" · ");
    const potText = game.betAmount > 0
      ? ` · Pozo: *$${(game.isSolo ? game.betAmount * 2 : game.pot).toLocaleString("es-AR")}*`
      : ` · Gratis`;

    const dmWarning =
      dmFailures.length > 0
        ? `\n⚠️ _No pude enviar DM a ${dmFailures.join(", ")}. Escribime al privado primero y usá \`!mano\`._`
        : "";

    const startText =
      `🃏 *¡ARRANCÓ EL UNO!*${potText}\n` +
      `🎴 Mesa: ${formatCard(topCard)} | 🎨 ${formatColorBadge(game.activeColor)} | 🔄 ↻\n` +
      `👥 ${playersSummary}\n` +
      `👉 Turno de ${formatPlayerLabel(current)} · \`!tirar <n> [color]\` | \`!mazo\` (o \`!robar\`) | \`!mano\`` +
      dmWarning;

    await sock.sendMessage(chatJid, { text: startText, mentions }).catch(() => {});
    scheduleNextTurn(game, sock);
  });
}

async function executeBotTurn(chatJid: string, sock: WASocket): Promise<void> {
  await withChatLock(chatJid, async () => {
    const game = activeUnoGames.get(chatJid);
    if (!game || game.status !== "playing") return;

    const bot = game.players[game.currentPlayerIndex];
    if (!bot || !bot.isBot) return;

    const decision = chooseBotAction(bot.hand, game);

    if (decision.action === "draw") {
      const drawCount = game.pendingDraw > 0 ? game.pendingDraw : 1;
      const drawn = drawFromDeck(game, drawCount);
      bot.hand = sortHand([...bot.hand, ...drawn]);
      game.pendingDraw = 0;
      game.pendingDrawType = null;
      game.currentPlayerIndex = getNextPlayerIndex(game.currentPlayerIndex, game.direction, game.players.length, 1);

      const actionLine = `🤖 *Empy* levantó *${drawn.length}* ${drawn.length === 1 ? "carta" : "cartas"}`;
      const { text, mentions } = buildCompactTurnText(game, actionLine);
      await sock.sendMessage(chatJid, { text, mentions }).catch(() => {});

      const next = game.players[game.currentPlayerIndex];
      if (next && !next.isBot) await sendPlayerHandDm(sock, game, next, true);
      scheduleNextTurn(game, sock);
      return;
    }

    const [card] = bot.hand.splice(decision.cardIndex - 1, 1);
    bot.hand = sortHand(bot.hand);

    const outcome = applyCardEffect(game, bot, card, decision.chosenColor);
    if (outcome.won) {
      await finishGameWithWinner(game, bot, card, sock);
      return;
    }

    let extra = "";
    if (isWildCard(card)) extra += ` → ${formatColorBadge(game.activeColor)}`;
    if (outcome.skippedPlayer) extra += ` (salta a ${formatPlayerLabel(outcome.skippedPlayer)})`;
    if (outcome.reversed) extra += ` (reversa)`;
    if (bot.hand.length === 1) extra += ` · ⚠️ *¡UNO!*`;

    const { text, mentions } = buildCompactTurnText(game, `🤖 *Empy* tiró ${formatCard(card)}${extra}`);
    await sock.sendMessage(chatJid, { text, mentions }).catch(() => {});

    const next = game.players[game.currentPlayerIndex];
    if (next && !next.isBot) await sendPlayerHandDm(sock, game, next, true);
    scheduleNextTurn(game, sock);
  });
}

async function handleTurnTimeout(chatJid: string, timedOutJid: string, sock: WASocket): Promise<void> {
  await withChatLock(chatJid, async () => {
    const game = activeUnoGames.get(chatJid);
    if (!game || game.status !== "playing") return;

    const current = game.players[game.currentPlayerIndex];
    if (!current || current.isBot || current.userJid !== timedOutJid) return;

    current.consecutiveTimeouts++;

    if (current.consecutiveTimeouts >= UNO_MAX_TIMEOUTS) {
      // Expulsar jugador por AFK y devolver sus cartas al mazo
      game.deck.push(...current.hand);
      game.deck = shuffleDeck(game.deck);
      game.players.splice(game.currentPlayerIndex, 1);

      if (game.players.length < UNO_MIN_PLAYERS) {
        const survivor = game.players[0];
        if (survivor) {
          await finishGameWithWinner(game, survivor, getTopCard(game), sock);
        } else {
          clearGameTimers(game);
          activeUnoGames.delete(chatJid);
        }
        return;
      }

      if (game.currentPlayerIndex >= game.players.length) {
        game.currentPlayerIndex = 0;
      }

      const { text, mentions } = buildCompactTurnText(
        game,
        `⏱️ ${formatPlayerLabel(current)} fue expulsado por inactividad`
      );
      await sock.sendMessage(chatJid, { text, mentions }).catch(() => {});

      const next = game.players[game.currentPlayerIndex];
      if (next && !next.isBot) await sendPlayerHandDm(sock, game, next, true);
      scheduleNextTurn(game, sock);
      return;
    }

    const drawCount = game.pendingDraw > 0 ? game.pendingDraw : 1;
    const drawn = drawFromDeck(game, drawCount);
    current.hand = sortHand([...current.hand, ...drawn]);
    game.pendingDraw = 0;
    game.pendingDrawType = null;
    game.currentPlayerIndex = getNextPlayerIndex(game.currentPlayerIndex, game.direction, game.players.length, 1);

    const actionLine = `⏱️ ${formatPlayerLabel(current)} tardó mucho y robó *${drawn.length}* (${current.consecutiveTimeouts}/${UNO_MAX_TIMEOUTS})`;
    const { text, mentions } = buildCompactTurnText(game, actionLine);
    await sock.sendMessage(chatJid, { text, mentions }).catch(() => {});

    const next = game.players[game.currentPlayerIndex];
    if (next && !next.isBot) await sendPlayerHandDm(sock, game, next, true);
    scheduleNextTurn(game, sock);
  });
}

export function isUnoGameActive(chatJid: string): boolean {
  return activeUnoGames.has(chatJid);
}

export function isUnoLobbyActive(chatJid: string): boolean {
  const game = activeUnoGames.get(chatJid);
  return Boolean(game && game.status === "lobby");
}

export function isPlayerInActiveUno(chatJid: string, userJid: string): boolean {
  const game = activeUnoGames.get(chatJid);
  if (!game || game.status !== "playing") return false;
  return game.players.some((p) => !p.isBot && p.userJid === userJid);
}

export function getActiveUnoGame(chatJid: string): ActiveUnoGame | undefined {
  return activeUnoGames.get(chatJid);
}

export async function startUnoLobby(
  chatJid: string,
  hostJid: string,
  hostName: string,
  betAmount: number,
  sock: WASocket
): Promise<{ success: boolean; error?: string; game?: ActiveUnoGame }> {
  if (!chatJid.endsWith("@g.us")) {
    return { success: false, error: "⚠️ El *UNO* solo se puede jugar en grupos." };
  }

  return withChatLock(chatJid, async () => {
    const existing = activeUnoGames.get(chatJid);
    if (existing) {
      return {
        success: false,
        error:
          existing.status === "lobby"
            ? "⚠️ Ya hay una convocatoria de UNO abierta. Sumate con `!unirme`."
            : "⚠️ Ya hay una partida de UNO en curso. Usá `!uno estado`.",
      };
    }

    const paidJids = new Set<string>();
    let pot = 0;

    if (betAmount > 0) {
      const charge = await chargeBetAtomically(hostJid, betAmount);
      if (!charge.ok) return { success: false, error: charge.error };
      paidJids.add(hostJid);
      pot = betAmount;
    }

    const lobbyTimer = setTimeout(() => {
      void launchUnoRound(chatJid, sock);
    }, UNO_LOBBY_DURATION_MS);

    const game: ActiveUnoGame = {
      chatJid,
      hostJid,
      status: "lobby",
      isSolo: false,
      betAmount,
      pot,
      paidJids,
      startedAt: Date.now(),
      lobbyTimer,
      players: [
        {
          userJid: hostJid,
          userName: hostName,
          isBot: false,
          hand: [],
          consecutiveTimeouts: 0,
        },
      ],
      currentPlayerIndex: 0,
      direction: 1,
      deck: [],
      discardPile: [],
      activeColor: "red",
      pendingDraw: 0,
      pendingDrawType: null,
    };

    activeUnoGames.set(chatJid, game);
    return { success: true, game };
  });
}

export async function startUnoSolo(
  chatJid: string,
  hostJid: string,
  hostName: string,
  betAmount: number,
  sock: WASocket
): Promise<{ success: boolean; error?: string }> {
  if (!chatJid.endsWith("@g.us")) {
    return { success: false, error: "⚠️ El *UNO* solo se puede jugar en grupos." };
  }

  const created = await withChatLock(chatJid, async () => {
    if (activeUnoGames.has(chatJid)) {
      return { success: false as const, error: "⚠️ Ya hay una partida o convocatoria de UNO activa en este grupo." };
    }

    const paidJids = new Set<string>();
    let pot = 0;

    if (betAmount > 0) {
      const charge = await chargeBetAtomically(hostJid, betAmount);
      if (!charge.ok) return { success: false as const, error: charge.error };
      paidJids.add(hostJid);
      pot = betAmount;
    }

    const game: ActiveUnoGame = {
      chatJid,
      hostJid,
      status: "lobby",
      isSolo: true,
      betAmount,
      pot,
      paidJids,
      startedAt: Date.now(),
      players: [
        { userJid: hostJid, userName: hostName, isBot: false, hand: [], consecutiveTimeouts: 0 },
        { userJid: UNO_BOT_JID, userName: "Empy", isBot: true, hand: [], consecutiveTimeouts: 0 },
      ],
      currentPlayerIndex: 0,
      direction: 1,
      deck: [],
      discardPile: [],
      activeColor: "red",
      pendingDraw: 0,
      pendingDrawType: null,
    };

    activeUnoGames.set(chatJid, game);
    return { success: true as const };
  });

  if (!created.success) return created;

  await launchUnoRound(chatJid, sock);
  return { success: true };
}

export async function joinUnoGame(
  chatJid: string,
  userJid: string,
  userName: string
): Promise<{ success: boolean; error?: string; totalPlayers?: number; pot?: number; betAmount?: number }> {
  return withChatLock(chatJid, async () => {
    const game = activeUnoGames.get(chatJid);
    if (!game || game.status !== "lobby") {
      return { success: false, error: "⚠️ No hay ninguna convocatoria de UNO abierta." };
    }

    if (game.players.some((p) => p.userJid === userJid)) {
      return { success: false, error: "⚠️ Ya estás anotado en esta partida de UNO." };
    }

    if (game.players.length >= UNO_MAX_PLAYERS) {
      return { success: false, error: `⚠️ La mesa está llena (máximo ${UNO_MAX_PLAYERS} jugadores).` };
    }

    if (game.betAmount > 0) {
      const charge = await chargeBetAtomically(userJid, game.betAmount);
      if (!charge.ok) return { success: false, error: charge.error };
      game.paidJids.add(userJid);
      game.pot += game.betAmount;
    }

    game.players.push({
      userJid,
      userName,
      isBot: false,
      hand: [],
      consecutiveTimeouts: 0,
    });

    return {
      success: true,
      totalPlayers: game.players.length,
      pot: game.pot,
      betAmount: game.betAmount,
    };
  });
}

export async function addBotToUnoLobby(
  chatJid: string
): Promise<{ success: boolean; error?: string; totalPlayers?: number }> {
  return withChatLock(chatJid, async () => {
    const game = activeUnoGames.get(chatJid);
    if (!game || game.status !== "lobby") {
      return { success: false, error: "⚠️ No hay ninguna convocatoria de UNO abierta." };
    }

    if (game.players.some((p) => p.isBot)) {
      return { success: false, error: "⚠️ Empy ya está sentado en la mesa." };
    }

    if (game.players.length >= UNO_MAX_PLAYERS) {
      return { success: false, error: `⚠️ La mesa está llena (máximo ${UNO_MAX_PLAYERS} jugadores).` };
    }

    game.players.push({
      userJid: UNO_BOT_JID,
      userName: "Empy",
      isBot: true,
      hand: [],
      consecutiveTimeouts: 0,
    });

    return { success: true, totalPlayers: game.players.length };
  });
}

export async function startUnoEarly(
  chatJid: string,
  requesterJid: string,
  isOwner: boolean,
  sock: WASocket
): Promise<{ success: boolean; error?: string }> {
  const check = await withChatLock(chatJid, async () => {
    const game = activeUnoGames.get(chatJid);
    if (!game || game.status !== "lobby") {
      return { success: false, error: "⚠️ No hay ninguna convocatoria de UNO abierta." };
    }
    if (game.hostJid !== requesterJid && !isOwner) {
      return { success: false, error: "⚠️ Solo quien abrió la mesa puede arrancarla antes." };
    }
    if (game.players.length < UNO_MIN_PLAYERS) {
      return {
        success: false,
        error: `⚠️ Se necesitan al menos *${UNO_MIN_PLAYERS} jugadores* (usá \`!uno bot\` para sumar a Empy).`,
      };
    }
    return { success: true };
  });

  if (!check.success) return check;
  await launchUnoRound(chatJid, sock);
  return { success: true };
}

export async function playUnoCard(
  chatJid: string,
  userJid: string,
  cardIndex: number,
  chosenColor: UnoColor | undefined,
  sock: WASocket
): Promise<{ success: boolean; error?: string }> {
  return withChatLock(chatJid, async () => {
    const game = activeUnoGames.get(chatJid);
    if (!game || game.status !== "playing") {
      return { success: false, error: "⚠️ No hay ninguna partida de UNO en curso." };
    }

    const playerIdx = game.players.findIndex((p) => p.userJid === userJid);
    if (playerIdx === -1) {
      return { success: false, error: "⚠️ No estás jugando en esta partida de UNO." };
    }

    if (playerIdx !== game.currentPlayerIndex) {
      const turnPlayer = game.players[game.currentPlayerIndex];
      return { success: false, error: `⏳ No es tu turno. Le toca a *${turnPlayer.userName}*.` };
    }

    const player = game.players[playerIdx];
    if (cardIndex < 1 || cardIndex > player.hand.length) {
      return {
        success: false,
        error: `⚠️ Número inválido. Tenés *${player.hand.length}* cartas (usá \`!mano\` para verlas).`,
      };
    }

    const card = player.hand[cardIndex - 1];
    const topCard = getTopCard(game);

    if (!canPlayCard(card, topCard, game.activeColor, game.pendingDraw, game.pendingDrawType)) {
      if (game.pendingDraw > 0) {
        const needed = game.pendingDrawType === "wild4" ? "+4" : "+2";
        return {
          success: false,
          error: `⚠️ Hay *+${game.pendingDraw}* acumulado. Solo podés apilar *${needed}* o robar con \`!mazo\`.`,
        };
      }
      return {
        success: false,
        error: `⚠️ No podés tirar ${formatCard(card)} sobre ${formatCard(topCard)} (${formatColorBadge(game.activeColor)}).`,
      };
    }

    if (isWildCard(card) && !chosenColor) {
      return {
        success: false,
        error: `🎨 Para tirar ${formatCard(card)} tenés que elegir color. Ejemplo: \`!tirar ${cardIndex} azul\`.`,
      };
    }

    player.consecutiveTimeouts = 0;
    player.hand.splice(cardIndex - 1, 1);
    player.hand = sortHand(player.hand);

    const outcome = applyCardEffect(game, player, card, chosenColor);
    if (outcome.won) {
      await finishGameWithWinner(game, player, card, sock);
      return { success: true };
    }

    let extra = "";
    if (isWildCard(card)) extra += ` → ${formatColorBadge(game.activeColor)}`;
    if (outcome.skippedPlayer) extra += ` (salta a ${formatPlayerLabel(outcome.skippedPlayer)})`;
    if (outcome.reversed) extra += ` (reversa)`;
    if (player.hand.length === 1) extra += ` · ⚠️ *¡UNO!*`;

    const actionLine = `🃏 ${formatPlayerLabel(player)} tiró ${formatCard(card)}${extra}`;
    const { text, mentions } = buildCompactTurnText(game, actionLine);
    await sock.sendMessage(chatJid, { text, mentions }).catch(() => {});

    const next = game.players[game.currentPlayerIndex];
    if (next && !next.isBot) await sendPlayerHandDm(sock, game, next, true);
    scheduleNextTurn(game, sock);
    return { success: true };
  });
}

export async function drawUnoCards(
  chatJid: string,
  userJid: string,
  sock: WASocket
): Promise<{ success: boolean; error?: string }> {
  return withChatLock(chatJid, async () => {
    const game = activeUnoGames.get(chatJid);
    if (!game || game.status !== "playing") {
      return { success: false, error: "⚠️ No hay ninguna partida de UNO en curso." };
    }

    const playerIdx = game.players.findIndex((p) => p.userJid === userJid);
    if (playerIdx === -1) {
      return { success: false, error: "⚠️ No estás jugando en esta partida de UNO." };
    }

    if (playerIdx !== game.currentPlayerIndex) {
      const turnPlayer = game.players[game.currentPlayerIndex];
      return { success: false, error: `⏳ No es tu turno. Le toca a *${turnPlayer.userName}*.` };
    }

    const player = game.players[playerIdx];
    const drawCount = game.pendingDraw > 0 ? game.pendingDraw : 1;
    const wasStack = game.pendingDraw > 0;
    const drawn = drawFromDeck(game, drawCount);

    player.consecutiveTimeouts = 0;
    player.hand = sortHand([...player.hand, ...drawn]);
    game.pendingDraw = 0;
    game.pendingDrawType = null;
    game.currentPlayerIndex = getNextPlayerIndex(game.currentPlayerIndex, game.direction, game.players.length, 1);

    const actionLine = wasStack
      ? `💀 ${formatPlayerLabel(player)} comió *${drawn.length}* cartas acumuladas`
      : `📥 ${formatPlayerLabel(player)} levantó 1 carta del mazo`;

    const { text, mentions } = buildCompactTurnText(game, actionLine);
    await sock.sendMessage(chatJid, { text, mentions }).catch(() => {});

    const next = game.players[game.currentPlayerIndex];
    if (next && !next.isBot) await sendPlayerHandDm(sock, game, next, true);
    scheduleNextTurn(game, sock);
    return { success: true };
  });
}

export async function resendUnoHand(
  chatJid: string,
  userJid: string,
  sock: WASocket
): Promise<{ success: boolean; error?: string }> {
  const game = activeUnoGames.get(chatJid);
  if (!game || game.status !== "playing") {
    return { success: false, error: "⚠️ No hay ninguna partida de UNO en curso." };
  }

  const playerIdx = game.players.findIndex((p) => p.userJid === userJid);
  if (playerIdx === -1) {
    return { success: false, error: "⚠️ No estás participando en esta partida de UNO." };
  }

  const player = game.players[playerIdx];
  const isTurn = playerIdx === game.currentPlayerIndex;
  const ok = await sendPlayerHandDm(sock, game, player, isTurn);
  if (!ok) {
    return {
      success: false,
      error: "⚠️ No pude enviarte el DM. Escribime un mensaje al privado primero y volvé a tirar `!mano`.",
    };
  }
  return { success: true };
}

export async function leaveUnoGame(
  chatJid: string,
  userJid: string,
  sock: WASocket
): Promise<{ success: boolean; error?: string; message?: string }> {
  return withChatLock(chatJid, async () => {
    const game = activeUnoGames.get(chatJid);
    if (!game) {
      return { success: false, error: "⚠️ No hay ninguna partida de UNO activa." };
    }

    const idx = game.players.findIndex((p) => p.userJid === userJid);
    if (idx === -1) {
      return { success: false, error: "⚠️ No estás en esta partida de UNO." };
    }

    const [leaving] = game.players.splice(idx, 1);

    if (game.status === "lobby") {
      if (game.paidJids.has(userJid)) {
        game.paidJids.delete(userJid);
        game.pot = Math.max(0, game.pot - game.betAmount);
        await creditBalanceAtomically(userJid, game.betAmount);
      }

      if (game.players.length === 0) {
        clearGameTimers(game);
        activeUnoGames.delete(chatJid);
      }
      return {
        success: true,
        message: `🚪 ${formatPlayerLabel(leaving)} salió del lobby.${game.betAmount > 0 ? " Apuesta reembolsada." : ""}`,
      };
    }

    // En partida en curso: sus cartas vuelven al mazo; su apuesta queda en el pozo
    game.deck.push(...leaving.hand);
    game.deck = shuffleDeck(game.deck);

    if (game.players.length < UNO_MIN_PLAYERS) {
      const survivor = game.players[0];
      if (survivor) {
        await finishGameWithWinner(game, survivor, getTopCard(game), sock);
        return { success: true };
      }
      clearGameTimers(game);
      activeUnoGames.delete(chatJid);
      return { success: true, message: "🛑 Partida cerrada." };
    }

    const wasTurn = idx === game.currentPlayerIndex;
    if (idx < game.currentPlayerIndex) {
      game.currentPlayerIndex--;
    } else if (game.currentPlayerIndex >= game.players.length) {
      game.currentPlayerIndex = 0;
    }

    if (wasTurn) {
      const { text, mentions } = buildCompactTurnText(
        game,
        `🚪 ${formatPlayerLabel(leaving)} abandonó la partida`
      );
      await sock.sendMessage(chatJid, { text, mentions }).catch(() => {});
      const next = game.players[game.currentPlayerIndex];
      if (next && !next.isBot) await sendPlayerHandDm(sock, game, next, true);
      scheduleNextTurn(game, sock);
      return { success: true };
    }

    return {
      success: true,
      message: `🚪 ${formatPlayerLabel(leaving)} abandonó la partida.`,
    };
  });
}

export async function abortUnoGame(
  chatJid: string,
  requesterJid: string,
  isOwner: boolean
): Promise<{ success: boolean; error?: string; refunded?: boolean }> {
  return withChatLock(chatJid, async () => {
    const game = activeUnoGames.get(chatJid);
    if (!game) {
      return { success: false, error: "⚠️ No hay ninguna partida de UNO activa." };
    }

    if (game.status === "lobby") {
      if (game.hostJid !== requesterJid && !isOwner) {
        return { success: false, error: "⚠️ Solo quien abrió el lobby (o el owner) puede cancelarlo." };
      }
    } else if (game.betAmount > 0 && !isOwner) {
      return {
        success: false,
        error: "⚠️ Esta partida tiene apuestas en juego. Solo el owner puede anularla; si querés irte usá `!uno salir`.",
      };
    }

    clearGameTimers(game);
    activeUnoGames.delete(chatJid);

    const refunded = game.betAmount > 0 && game.paidJids.size > 0;
    if (refunded) {
      await refundAllBettors(game);
    }

    return { success: true, refunded };
  });
}
