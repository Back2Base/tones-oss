import { expect, it, vi } from 'vitest';
import { configurationFromRulesBinary } from '@datadog/flagging-core/rules-based';
import { FLAGS, flagsFrom } from '../../workers/mcp/src/flags.ts';
import { embedQueries, embedRoute } from '../../workers/mcp/src/retrieval.ts';
import type { McpEnv } from '../../workers/mcp/src/env.ts';
import { rulesBytes } from './flag-rules.ts';

const env = (run: ReturnType<typeof vi.fn>) =>
  ({
    AI: { run },
    MODEL_EMBED: '@cf/qwen/qwen3-embedding-0.6b',
    AI_GATEWAY_ID: 'style-mcp',
  }) as unknown as McpEnv;
const vector = () => ({ data: [Array(1024).fill(0.1)] });

it('routes through the AI Gateway unless the canary flag is on', () => {
  expect(embedRoute(flagsFrom(undefined), 'u')).toBe('gateway');
  const on = flagsFrom(
    configurationFromRulesBinary(rulesBytes({ [FLAGS.embedDirect]: true })),
  );
  expect(embedRoute(on, 'u')).toBe('direct');
});

it('calls Workers AI with or without the gateway option', async () => {
  const run = vi.fn(async () => vector());
  await embedQueries(env(run), ['a'], 'gateway');
  await embedQueries(env(run), ['a'], 'direct');
  expect(run.mock.calls[0]).toEqual([
    '@cf/qwen/qwen3-embedding-0.6b',
    { queries: ['a'] },
    { gateway: { id: 'style-mcp', skipCache: false } },
  ]);
  expect(run.mock.calls[1]).toEqual([
    '@cf/qwen/qwen3-embedding-0.6b',
    { queries: ['a'] },
    {},
  ]);
});

const openaiEnv = (run: ReturnType<typeof vi.fn>) =>
  ({
    AI: { run: vi.fn(), gateway: vi.fn(() => ({ run })) },
    MODEL_EMBED: 'openai/text-embedding-3-large',
    AI_GATEWAY_ID: 'style-mcp',
    AI_GATEWAY_EXTERNAL: 'unified-gateway',
  }) as unknown as McpEnv;
const openaiReply = (count: number, start = 0, status = 200) =>
  new Response(
    JSON.stringify(
      status === 200
        ? {
            // Out of order on purpose: results are matched by index.
            data: Array.from({ length: count }, (_, i) => ({
              index: count - 1 - i,
              embedding: Array(1024).fill(start + count - 1 - i),
            })),
            usage: { prompt_tokens: count },
          }
        : { error: { message: 'bad key' } },
    ),
    { status },
  );

it('embeds through OpenAI on the external gateway at 1024 dimensions, in order', async () => {
  const run = vi
    .fn()
    .mockResolvedValueOnce(openaiReply(100))
    .mockResolvedValueOnce(openaiReply(5, 100));
  const e = openaiEnv(run);
  const texts = Array.from({ length: 105 }, (_, i) => `t${i}`);
  const vectors = await embedQueries(e, texts, 'direct');
  expect(e.AI.run).not.toHaveBeenCalled();
  expect(e.AI.gateway).toHaveBeenCalledWith('unified-gateway');
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[0][0]).toMatchObject({
    provider: 'openai',
    endpoint: 'embeddings',
    query: { model: 'text-embedding-3-large', dimensions: 1024 },
  });
  expect(run.mock.calls[1][0].query.input).toEqual(texts.slice(100));
  expect(vectors.map((v) => v[0])).toEqual(texts.map((_, i) => i));
});

it('fails OpenAI embeddings on HTTP errors and wrong dimensions', async () => {
  await expect(
    embedQueries(openaiEnv(vi.fn().mockResolvedValue(openaiReply(1, 0, 401))), [
      'a',
    ]),
  ).rejects.toThrow('Embedding model HTTP 401: bad key');
  const short = new Response(
    JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2] }] }),
  );
  await expect(
    embedQueries(openaiEnv(vi.fn().mockResolvedValue(short)), ['a']),
  ).rejects.toThrow('1024-dimensional');
});
