export interface AuthBinding {
  validateToken(token: string): Promise<{ userId: string } | null>;
}
/** Resource bindings come from Wrangler's generated types. */
export interface IngestEnv
  extends Omit<
    IngestBindings,
    | 'MODEL_EMBED'
    | 'MODEL_GUIDE'
    | 'AI_GATEWAY_ID'
    | 'AI_GATEWAY_EXTERNAL'
    | 'AUTH'
  > {
  AUTH?: AuthBinding;
  /** Optional phase-1 operator credential. Identity is configured, never supplied by HTTP callers. */
  UPLOAD_TOKEN?: string;
  UPLOAD_USER_ID?: string;
  /** `openai/<model>` embeds through AI_GATEWAY_EXTERNAL; anything else on Workers AI. */
  MODEL_EMBED: string;
  /** `anthropic/<model>` runs on Anthropic through AI_GATEWAY_EXTERNAL; anything else on Workers AI. */
  MODEL_GUIDE: string;
  AI_GATEWAY_ID: string;
  /** Gateway holding the Anthropic and OpenAI keys for prefixed models. */
  AI_GATEWAY_EXTERNAL: string;
}
