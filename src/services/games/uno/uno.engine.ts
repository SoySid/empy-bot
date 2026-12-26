import {
  ActiveUnoGame,
  UNO_COLORS,
  UnoActionValue,
  UnoBotDecision,
  UnoCard,
  UnoColor,
  UnoNumberValue,
  UnoPendingDrawType,
  UnoPlayOutcome,
  UnoPlayer,
  isWildCard,
} from "./uno.types.js";

const NUMBER_VALUES: UnoNumberValue[] = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
const ACTION_VALUES: UnoActionValue[] = ["skip", "reverse", "+2"];

export function createStandardDeck(): UnoCard[] {
  const deck: UnoCard[] = [];

  for (const color of UNO_COLORS) {
    // Un 0 por color
    deck.push({ color, value: "0" });

    // Dos de cada número 1..9 por color
    for (const value of NUMBER_VALUES.slice(1)) {
      deck.push({ color, value });
      deck.push({ color, value });
    }

    // Dos de cada acción por color
    for (const value of ACTION_VALUES) {
      deck.push({ color, value });
      deck.push({ color, value });
    }
  }

  // 4 comodines y 4 +4
  for (let i = 0; i < 4; i++) {
    deck.push({ color: "wild", value: "wild" });
    deck.push({ color: "wild", value: "wild4" });
  }

  return deck;
}

export function shuffleDeck<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function drawFromDeck(
  game: Pick<ActiveUnoGame, "deck" | "discardPile">,
  count: number
): UnoCard[] {
  const drawn: UnoCard[] = [];

  for (let i = 0; i < count; i++) {
    if (game.deck.length === 0) {
      if (game.discardPile.length > 1) {
        const topCard = game.discardPile.pop()!;
        const recycled = shuffleDeck(game.discardPile);
        game.deck.push(...recycled);
        game.discardPile.length = 0;
        game.discardPile.push(topCard);
      } else {
        // Respaldo extremo si todas las cartas están en mano
        game.deck.push(...shuffleDeck(createStandardDeck()));
      }
    }

    const card = game.deck.pop();
    if (card) drawn.push(card);
  }

  return drawn;
}

export function drawInitialTopCard(deck: UnoCard[]): UnoCard {
  const numIdx = deck.findIndex(
    (c) => c.color !== "wild" && NUMBER_VALUES.includes(c.value as UnoNumberValue)
  );
  if (numIdx >= 0) {
    return deck.splice(numIdx, 1)[0];
  }
  return deck.pop() || { color: "red", value: "0" };
}

export function getTopCard(game: Pick<ActiveUnoGame, "discardPile">): UnoCard {
  return game.discardPile[game.discardPile.length - 1];
}

export function canPlayCard(
  card: UnoCard,
  topCard: UnoCard,
  activeColor: UnoColor,
  pendingDraw: number,
  pendingDrawType: UnoPendingDrawType
): boolean {
  if (pendingDraw > 0 && pendingDrawType) {
    if (pendingDrawType === "+2") return card.value === "+2";
    if (pendingDrawType === "wild4") return card.value === "wild4";
    return false;
  }

  if (isWildCard(card)) return true;
  if (card.color === activeColor) return true;
  if (card.value === topCard.value) return true;
  return false;
}

export function getPlayableIndices(
  hand: UnoCard[],
  state: Pick<ActiveUnoGame, "discardPile" | "activeColor" | "pendingDraw" | "pendingDrawType">
): number[] {
  const topCard = getTopCard(state);
  const indices: number[] = [];

  for (let i = 0; i < hand.length; i++) {
    if (canPlayCard(hand[i], topCard, state.activeColor, state.pendingDraw, state.pendingDrawType)) {
      indices.push(i + 1); // 1-based para UI
    }
  }

  return indices;
}

export function getNextPlayerIndex(
  currentIndex: number,
  direction: 1 | -1,
  playerCount: number,
  steps = 1
): number {
  const raw = (currentIndex + direction * steps) % playerCount;
  return (raw + playerCount) % playerCount;
}

export function applyCardEffect(
  game: ActiveUnoGame,
  player: UnoPlayer,
  card: UnoCard,
  chosenColor?: UnoColor
): UnoPlayOutcome {
  game.discardPile.push(card);

  if (isWildCard(card)) {
    game.activeColor = chosenColor || chooseDominantColor(player.hand);
  } else {
    game.activeColor = card.color as UnoColor;
  }

  if (player.hand.length === 0) {
    return {
      reversed: false,
      actedAsSkip: false,
      newPendingDraw: game.pendingDraw,
      won: true,
      nextPlayerIndex: game.currentPlayerIndex,
    };
  }

  const count = game.players.length;
  let reversed = false;
  let actedAsSkip = false;
  let skippedPlayer: UnoPlayer | undefined;
  let nextPlayerIndex = getNextPlayerIndex(game.currentPlayerIndex, game.direction, count, 1);

  if (card.value === "+2") {
    game.pendingDraw += 2;
    game.pendingDrawType = "+2";
  } else if (card.value === "wild4") {
    game.pendingDraw += 4;
    game.pendingDrawType = "wild4";
  } else if (card.value === "skip") {
    actedAsSkip = true;
    skippedPlayer = game.players[nextPlayerIndex];
    nextPlayerIndex = getNextPlayerIndex(game.currentPlayerIndex, game.direction, count, 2);
  } else if (card.value === "reverse") {
    if (count === 2) {
      actedAsSkip = true;
      skippedPlayer = game.players[nextPlayerIndex];
      nextPlayerIndex = getNextPlayerIndex(game.currentPlayerIndex, game.direction, count, 2);
    } else {
      game.direction = (game.direction * -1) as 1 | -1;
      reversed = true;
      nextPlayerIndex = getNextPlayerIndex(game.currentPlayerIndex, game.direction, count, 1);
    }
  }

  game.currentPlayerIndex = nextPlayerIndex;

  return {
    skippedPlayer,
    reversed,
    actedAsSkip,
    newPendingDraw: game.pendingDraw,
    won: false,
    nextPlayerIndex,
  };
}

export function chooseDominantColor(hand: UnoCard[]): UnoColor {
  const counts: Record<UnoColor, number> = {
    red: 0,
    yellow: 0,
    green: 0,
    blue: 0,
  };

  for (const card of hand) {
    if (card.color !== "wild") {
      counts[card.color]++;
    }
  }

  let best: UnoColor = "red";
  let bestCount = -1;
  for (const color of UNO_COLORS) {
    if (counts[color] > bestCount) {
      bestCount = counts[color];
      best = color;
    }
  }
  return best;
}

function getCardPlayScore(card: UnoCard, dominantColor: UnoColor, nextHandSize: number): number {
  const isDanger = nextHandSize <= 2;

  if (card.value === "wild4") return isDanger ? 120 : 10;
  if (card.value === "wild") return 15;

  let score = 40;
  if (card.color === dominantColor) score += 20;

  if (card.value === "+2") return score + (isDanger ? 65 : 15);
  if (card.value === "skip") return score + (isDanger ? 60 : 12);
  if (card.value === "reverse") return score + (isDanger ? 55 : 10);

  const num = parseInt(card.value, 10);
  return score + (Number.isNaN(num) ? 0 : num);
}

export function chooseBotAction(hand: UnoCard[], game: ActiveUnoGame): UnoBotDecision {
  const playable = getPlayableIndices(hand, game);
  if (playable.length === 0) {
    return { action: "draw" };
  }

  const nextIndex = getNextPlayerIndex(game.currentPlayerIndex, game.direction, game.players.length, 1);
  const nextHandSize = game.players[nextIndex]?.hand.length ?? 7;

  // Si hay stacking activo, jugar cualquiera válida
  if (game.pendingDraw > 0) {
    const idx = playable[0];
    const card = hand[idx - 1];
    if (isWildCard(card)) {
      const remaining = hand.filter((_, i) => i !== idx - 1);
      return { action: "play", cardIndex: idx, chosenColor: chooseDominantColor(remaining) };
    }
    return { action: "play", cardIndex: idx };
  }

  const dominantColor = chooseDominantColor(hand);
  let bestIdx = playable[0];
  let bestScore = -1;

  for (const idx of playable) {
    const card = hand[idx - 1];
    const score = getCardPlayScore(card, dominantColor, nextHandSize);
    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
  }

  const chosenCard = hand[bestIdx - 1];
  if (isWildCard(chosenCard)) {
    const remaining = hand.filter((_, i) => i !== bestIdx - 1);
    return { action: "play", cardIndex: bestIdx, chosenColor: chooseDominantColor(remaining) };
  }

  return { action: "play", cardIndex: bestIdx };
}
