import { z } from "zod";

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
  question: z.string().trim().min(4).max(220).optional(),
  guessName: z.string().trim().min(1).max(100).optional(),
  guessDescription: z.string().trim().min(4).max(180).optional(),
  confidence: z.coerce.number().min(0).max(100),
});

export const AkinatorConsistencySchema = z.object({
  coherent: z.boolean(),
  comment: z.string().trim().max(180),
});

export type AkinatorTurnResponse = z.infer<typeof AkinatorTurnResponseSchema>;
export type AkinatorConsistencyResponse = z.infer<typeof AkinatorConsistencySchema>;
