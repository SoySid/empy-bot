export type UnoColor = "red" | "yellow" | "green" | "blue";

export type UnoCardColor = UnoColor | "wild";

export type UnoNumberValue = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9";

export type UnoActionValue = "skip" | "reverse" | "+2";

export type UnoWildValue = "wild" | "wild4";

export type UnoCardValue = UnoNumberValue | UnoActionValue | UnoWildValue;

export interface UnoCard {
  color: UnoCardColor;
  value: UnoCardValue;
}

export interface UnoPlayer {
  userJid: string;
  userName: string;
  isBot: boolean;
  hand: UnoCard[];
  consecutiveTimeouts: number;
}

export type UnoPendingDrawType = "+2" | "wild4" | null;

export interface ActiveUnoGame {
  chatJid: string;
  hostJid: string;
  status: "lobby" | "playing";
  isSolo: boolean;
  betAmount: number;
  pot: number;
  paidJids: Set<string>;
  startedAt: number;
  lobbyTimer?: NodeJS.Timeout;
  turnTimer?: NodeJS.Timeout;
  botTimer?: NodeJS.Timeout;
  players: UnoPlayer[];
  currentPlayerIndex: number;
  direction: 1 | -1;
  deck: UnoCard[];
  discardPile: UnoCard[];
  activeColor: UnoColor;
  pendingDraw: number;
  pendingDrawType: UnoPendingDrawType;
}

export interface UnoPlayOutcome {
  skippedPlayer?: UnoPlayer;
  reversed: boolean;
  actedAsSkip: boolean;
  newPendingDraw: number;
  won: boolean;
  nextPlayerIndex: number;
}

export type UnoBotDecision =
  | { action: "play"; cardIndex: number; chosenColor?: UnoColor }
  | { action: "draw" };

export const UNO_INITIAL_HAND_SIZE = 7;
export const UNO_MIN_PLAYERS = 2;
export const UNO_MAX_PLAYERS = 8;
export const UNO_LOBBY_DURATION_MS = 45_000;
export const UNO_TURN_TIMEOUT_MS = 90_000;
export const UNO_BOT_DELAY_MS = 1_800;
export const UNO_MAX_TIMEOUTS = 3;
export const UNO_BOT_JID = "empy-bot@uno.local";

export const UNO_COLORS: UnoColor[] = ["red", "yellow", "green", "blue"];

const COLOR_EMOJI: Record<UnoCardColor, string> = {
  red: "🔴",
  yellow: "🟡",
  green: "🟢",
  blue: "🔵",
  wild: "🌈",
};

const COLOR_LABEL: Record<UnoColor, string> = {
  red: "Rojo",
  yellow: "Amarillo",
  green: "Verde",
  blue: "Azul",
};

const VALUE_LABEL: Record<UnoCardValue, string> = {
  "0": "0",
  "1": "1",
  "2": "2",
  "3": "3",
  "4": "4",
  "5": "5",
  "6": "6",
  "7": "7",
  "8": "8",
  "9": "9",
  skip: "⊘",
  reverse: "⇄",
  "+2": "+2",
  wild: "★",
  wild4: "+4",
};

const COLOR_ORDER: Record<UnoCardColor, number> = {
  red: 0,
  yellow: 1,
  green: 2,
  blue: 3,
  wild: 4,
};

const VALUE_ORDER: Record<UnoCardValue, number> = {
  "0": 0,
  "1": 1,
  "2": 2,
  "3": 3,
  "4": 4,
  "5": 5,
  "6": 6,
  "7": 7,
  "8": 8,
  "9": 9,
  skip: 10,
  reverse: 11,
  "+2": 12,
  wild: 13,
  wild4: 14,
};

export function formatCard(card: UnoCard): string {
  return `${COLOR_EMOJI[card.color]} ${VALUE_LABEL[card.value]}`;
}

export function formatColorBadge(color: UnoColor): string {
  return `${COLOR_EMOJI[color]} ${COLOR_LABEL[color]}`;
}

export function isWildCard(card: UnoCard): boolean {
  return card.color === "wild" || card.value === "wild" || card.value === "wild4";
}

export function sortHand(hand: UnoCard[]): UnoCard[] {
  return [...hand].sort((a, b) => {
    const colorDiff = COLOR_ORDER[a.color] - COLOR_ORDER[b.color];
    if (colorDiff !== 0) return colorDiff;
    return VALUE_ORDER[a.value] - VALUE_ORDER[b.value];
  });
}

export function getUnoHouseReward(playerCount: number, isSolo: boolean): number {
  if (isSolo) return 15_000;
  const base = 20_000 + Math.max(0, playerCount - 1) * 5_000;
  return Math.min(base, 60_000);
}
