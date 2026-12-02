import { z } from "zod";

const optionalCleanString = (maxLen: number) =>
  z
    .string()
    .nullable()
    .optional()
    .transform((val) => {
      if (typeof val !== "string") return undefined;
      const trimmed = val.trim();
      return trimmed.length > 0 ? trimmed.slice(0, maxLen) : undefined;
    });

export const AkinatorTopicSchema = z
  .string()
  .trim()
  .max(40)
  .transform((val) => val.replace(/[\r\n\t<>`"]/g, " ").replace(/\s+/g, " ").trim());

export const AkinatorRevealSchema = z
  .string()
  .trim()
  .min(2)
  .max(80)
  .transform((val) => val.replace(/[\r\n\t<>`"]/g, " ").replace(/\s+/g, " ").trim())
  .refine((val) => val.length >= 2, { message: "Nombre de personaje inválido." });

export const AkinatorTurnResponseSchema = z.object({
  action: z.enum(["ask", "guess"]),
  question: optionalCleanString(220),
  guessName: optionalCleanString(100),
  guessDescription: optionalCleanString(180),
  topCandidates: z
    .array(z.string().trim().max(80))
    .max(15)
    .nullable()
    .optional()
    .transform((arr) => {
      if (!Array.isArray(arr)) return undefined;
      const cleaned = arr.map((s) => s.trim()).filter((s) => s.length > 0);
      return cleaned.length > 0 ? Array.from(new Set(cleaned)).slice(0, 12) : undefined;
    }),
  confidence: z.coerce.number().min(0).max(100),
});

export const AkinatorConsistencySchema = z.object({
  coherent: z.boolean(),
  comment: z.string().trim().max(180),
});

export type AkinatorTurnResponse = z.infer<typeof AkinatorTurnResponseSchema>;
export type AkinatorConsistencyResponse = z.infer<typeof AkinatorConsistencySchema>;
