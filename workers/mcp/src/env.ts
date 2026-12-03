export interface Identity {
  userId: string;
  email?: string;
}
export interface McpEnv
  extends Omit<
    McpBindings,
    | 'DD_FLAGS_ENV'
    | 'MODEL_EMBED'
    | 'AI_GATEWAY_EXTERNAL'
  > {
  /** `openai/<model>` embeds through AI_GATEWAY_EXTERNAL; anything else on Workers AI. */
  MODEL_EMBED: string;
  /** Gateway holding the OpenAI key for an `openai/` MODEL_EMBED. */
  AI_GATEWAY_EXTERNAL: string;
  AUTH0_DOMAIN: string;
  AUTH0_CLIENT_ID: string;
  AUTH0_CLIENT_SECRET: string;
  COOKIE_ENCRYPTION_KEY: string;
  ALLOWED_SUBS: string;
  /** Datadog Feature Flags (src/flags.ts). Either unset: every flag defaults. */
  DD_API_KEY?: string;
  DD_FLAGS_ENV?: string;
  DD_SITE?: string;
}
