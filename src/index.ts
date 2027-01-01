// Core library public API
export { respond } from './respond.js';
export { createChatSession, closeChatSession, getSession } from './chat.js';
export { getAvailableModels, getQuotaUsage } from './models.js';
export { countTokens } from './tokens.js';
export { ensureFmServe } from './serve-bootstrap.js';
export { FmServeError, fmServeHealth, fmServeAvailable } from './fm-serve.js';
export { sanitizeResponseFormat } from './response-format.js';
export type { FmServeResponseFormat } from './response-format.js';
export { defaultFmServeSocket, configBaseDir } from './config.js';
export {
  transportRespond,
  transportChatCompletion,
  transportGetAvailableModels,
} from './transport.js';

export type {
  FmModel,
  GenerationOptions,
  JsonSchema,
  ResponseFormat,
  ImageInput,
  RespondOptions,
  RespondResult,
  TokenUsage,
  ChatSession,
  ChatSessionOptions,
  ModelAvailability,
  QuotaStatus,
  QuotaUsage,
  TokenCountOptions,
  TokenCountResult,
} from './types.js';

export type { TransportBackend, TransportRespondResult } from './transport.js';
export type { ServeBootstrapResult } from './serve-bootstrap.js';
export type { ChatMessage } from './fm-serve.js';

export {
  FmModelSchema,
  GenerationOptionsSchema,
  JsonSchemaSchema,
  ResponseFormatSchema,
  ImageInputSchema,
  RespondOptionsSchema,
  RespondResultSchema,
  TokenUsageSchema,
  ChatSessionOptionsSchema,
  ModelAvailabilitySchema,
  QuotaStatusSchema,
  QuotaUsageSchema,
  TokenCountOptionsSchema,
  TokenCountResultSchema,
} from './types.js';
