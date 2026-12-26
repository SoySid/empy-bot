import { z } from "zod";
import type { UnoColor } from "../services/games/uno/uno.types.js";

export const UNO_MIN_BET = 500;
export const UNO_MAX_BET_MULTI = 50_000;
export const UNO_MAX_BET_SOLO = 25_000;

export function normalizeUnoColor(raw: string | undefined): UnoColor | null {
  if (!raw) return null;
  const clean = raw
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  if (["rojo", "roja", "r", "red", "🔴"].includes(clean)) return "red";
  if (["amarillo", "amarilla", "am", "a", "yellow", "y", "🟡"].includes(clean)) return "yellow";
  if (["verde", "v", "green", "g", "🟢"].includes(clean)) return "green";
  if (["azul", "az", "blue", "b", "🔵"].includes(clean)) return "blue";
  return null;
}

export const unoColorSchema = z
  .string()
  .trim()
  .transform((val, ctx) => {
    const color = normalizeUnoColor(val);
    if (!color) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Color inválido. Usá: rojo, amarillo, verde o azul.",
      });
      return z.NEVER;
    }
    return color;
  });

export function createUnoBetSchema(maxBet: number) {
  return z
    .string()
    .trim()
    .regex(/^\d+$/, "La apuesta debe ser un número entero positivo.")
    .transform((val) => parseInt(val, 10))
    .refine(
      (n) => Number.isSafeInteger(n) && n >= UNO_MIN_BET && n <= maxBet,
      `La apuesta debe estar entre $${UNO_MIN_BET.toLocaleString("es-AR")} y $${maxBet.toLocaleString("es-AR")} fichas.`
    );
}

export const unoBetSchema = createUnoBetSchema(UNO_MAX_BET_MULTI);
export const unoSoloBetSchema = createUnoBetSchema(UNO_MAX_BET_SOLO);

export const unoPlayArgsSchema = z.object({
  cardIndex: z
    .number()
    .int("El número de carta debe ser un entero.")
    .min(1, "El número de carta debe ser mayor o igual a 1."),
  color: z.enum(["red", "yellow", "green", "blue"]).optional(),
});

export function parseUnoPlayArgs(args: string[]): {
  ok: true;
  cardIndex: number;
  color?: UnoColor;
} | {
  ok: false;
  error: string;
} {
  const indexRaw = args[0]?.trim();
  if (!indexRaw || !/^\d+$/.test(indexRaw)) {
    return { ok: false, error: "Indicá el número de carta. Ejemplo: `!tirar 3` o `!tirar 5 azul`." };
  }

  const cardIndex = parseInt(indexRaw, 10);
  let color: UnoColor | undefined;

  if (args[1]) {
    const parsedColor = normalizeUnoColor(args[1]);
    if (!parsedColor) {
      return {
        ok: false,
        error: "Color inválido. Usá: `rojo`, `amarillo`, `verde` o `azul` (ej: `!tirar 5 azul`).",
      };
    }
    color = parsedColor;
  }

  const validated = unoPlayArgsSchema.safeParse({ cardIndex, color });
  if (!validated.success) {
    return { ok: false, error: validated.error.issues[0]?.message || "Jugada inválida." };
  }

  return { ok: true, cardIndex: validated.data.cardIndex, color: validated.data.color };
}
