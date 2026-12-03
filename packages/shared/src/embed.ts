// One embedding path for ingest and queries, so both sides always use the same
// model. The Vectorize index is 1024-dimensional, so every model must return
// (or be asked for) 1024 dimensions.
export const EMBED_DIMENSIONS = 1024;
// MODEL_EMBED values with this prefix go to OpenAI through
// AI_GATEWAY_EXTERNAL, which holds the provider key; anything else runs on
// Workers AI.
const OPENAI_PREFIX = 'openai/';
// OpenAI takes up to 2,048 inputs per call; smaller calls keep each request
// well under its token limit.
const OPENAI_BATCH = 100;
export interface EmbedEnv {
  AI: Ai;
  MODEL_EMBED: string;
  AI_GATEWAY_ID: string;
  AI_GATEWAY_EXTERNAL: string;
}
export type EmbedKind = 'documents' | 'queries';
export interface EmbedOptions {
  /** Workers AI only: false calls the model without the AI Gateway hop. */
  gateway?: boolean;
}
/**
 * Embeds texts as stored documents or as search queries. Workers AI models
 * such as qwen3-embedding take the two differently; OpenAI's do not.
 * Returns the raw response's usage for tracing alongside the vectors.
 */
export async function embed(
  env: EmbedEnv,
  texts: string[],
  kind: EmbedKind,
  options: EmbedOptions = {},
): Promise<{ data: number[][]; usage?: unknown }> {
  let data: number[][] | undefined;
  let usage: unknown;
  if (env.MODEL_EMBED.startsWith(OPENAI_PREFIX)) {
    data = [];
    let tokens = 0;
    for (let i = 0; i < texts.length; i += OPENAI_BATCH) {
      const response = await env.AI.gateway(env.AI_GATEWAY_EXTERNAL).run({
        provider: 'openai',
        endpoint: 'embeddings',
        headers: { 'Content-Type': 'application/json' },
        query: {
          model: env.MODEL_EMBED.slice(OPENAI_PREFIX.length),
          input: texts.slice(i, i + OPENAI_BATCH),
          dimensions: EMBED_DIMENSIONS,
        },
      });
      const body = (await response.json()) as {
        data?: { index: number; embedding: number[] }[];
        usage?: { prompt_tokens?: number };
        error?: { message?: string };
      };
      if (!response.ok)
        throw new Error(
          `Embedding model HTTP ${response.status}: ${body.error?.message ?? 'no detail'}`,
        );
      const batch = [...(body.data ?? [])].sort((a, b) => a.index - b.index);
      data.push(...batch.map((d) => d.embedding));
      tokens += body.usage?.prompt_tokens ?? 0;
    }
    usage = { input_tokens: tokens };
  } else {
    const result = await env.AI.run(
      env.MODEL_EMBED as Parameters<Ai['run']>[0],
      { [kind]: texts } as never,
      options.gateway === false
        ? {}
        : { gateway: { id: env.AI_GATEWAY_ID, skipCache: false } },
    );
    data = (result as { data?: number[][] }).data;
    usage = (result as { usage?: unknown }).usage;
  }
  if (
    !Array.isArray(data) ||
    data.length !== texts.length ||
    data.some(
      (v) =>
        !Array.isArray(v) ||
        v.length !== EMBED_DIMENSIONS ||
        v.some((n) => typeof n !== 'number' || !Number.isFinite(n)),
    )
  )
    throw new Error(
      `Embedding model must return one ${EMBED_DIMENSIONS}-dimensional vector per text`,
    );
  return { data, usage };
}
