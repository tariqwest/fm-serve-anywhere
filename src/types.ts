import { z } from 'zod';

// --- Model ---

export const FmModelSchema = z.enum(['system', 'pcc']);
export type FmModel = z.infer<typeof FmModelSchema>;

// --- Respond ---

export const GenerationOptionsSchema = z.object({
  /** Most tokens to generate. `fm serve` reports `stop`, not `length`, when it cuts a reply here. */
  maxCompletionTokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).optional(),
  topP: z.number().min(0).max(1).optional(),
  seed: z.number().int().optional(),
});
export type GenerationOptions = z.infer<typeof GenerationOptionsSchema>;

export const RespondOptionsSchema = GenerationOptionsSchema.extend({
  model: FmModelSchema.optional(),
  instructions: z.string().optional(),
  stream: z.boolean().optional(),
  /** End a stream with an empty-text chunk that carries `usage` and `finishReason`. */
  includeUsage: z.boolean().optional(),
  history: z.array(z.object({
    role: z.enum(['system', 'user', 'assistant']),
    content: z.string(),
  })).optional(),
});
export type RespondOptions = z.infer<typeof RespondOptionsSchema> & {
  /** Abort an in-flight transport request (not part of the Zod JSON schema). */
  signal?: AbortSignal;
};

export const TokenUsageSchema = z.object({
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const RespondResultSchema = z.object({
  text: z.string(),
  backend: z.literal('fm-serve').optional(),
  usage: TokenUsageSchema.optional(),
  finishReason: z.string().optional(),
});
export type RespondResult = z.infer<typeof RespondResultSchema>;

// --- Chat ---

export const ChatSessionOptionsSchema = z.object({
  model: FmModelSchema.optional(),
  instructions: z.string().optional(),
});
export type ChatSessionOptions = z.infer<typeof ChatSessionOptionsSchema>;

export interface ChatSession {
  id: string;
  send(message: string): Promise<string>;
  close(): Promise<void>;
}

// --- Models / Availability ---

export const ModelAvailabilitySchema = z.object({
  model: FmModelSchema,
  available: z.boolean(),
  reason: z.string().optional(),
  source: z.enum(['fm-serve', 'none']).optional(),
});
export type ModelAvailability = z.infer<typeof ModelAvailabilitySchema>;

export const QuotaStatusSchema = z.enum(['available', 'not-applicable', 'unavailable']);
export type QuotaStatus = z.infer<typeof QuotaStatusSchema>;

export const QuotaUsageSchema = z.object({
  model: FmModelSchema,
  usage: z.string(),
  status: QuotaStatusSchema,
});
export type QuotaUsage = z.infer<typeof QuotaUsageSchema>;

// --- Token Count ---

export const TokenCountOptionsSchema = z.object({
  instructions: z.string().optional(),
  image: z.string().optional(),
  transcript: z.string().optional(),
});
export type TokenCountOptions = z.infer<typeof TokenCountOptionsSchema>;

export const TokenCountResultSchema = z.object({
  count: z.number().int().nonnegative(),
});
export type TokenCountResult = z.infer<typeof TokenCountResultSchema>;
