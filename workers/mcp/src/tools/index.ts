import { completable, McpServer } from '@modelcontextprotocol/server';
import { getMcpAuthContext } from 'agents/mcp/server';
import { z } from 'zod';
import {
  LIMITS,
  ORIGINS,
  REGISTER_DESCRIPTIONS,
  REGISTERS,
} from '../../../../packages/shared/src/index.ts';
import { checkStyle } from '../check.ts';
import { getCommentStyle } from '../comments.ts';
import type { McpEnv } from '../env.ts';
import { getStyleContext } from '../retrieval.ts';
import { loadProfile, ToolError } from '../profile.ts';
import { listSamples } from '../samples.ts';
const SUPPORT_URL = 'https://github.com/Back2Base/tones-oss/issues';
import {
  COLLECT_MODES,
  collectWritingPrompt,
  sharePrPrompt,
  writeLikeMePrompt,
} from './collect.ts';
const categories = Object.entries(REGISTER_DESCRIPTIONS)
  .map(([name, description]) => `${name} (${description})`)
  .join('; ');
const register = z.enum(REGISTERS).describe(`Writing category: ${categories}`);
const sampleId = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);
// Claude Code moves MCP tools behind tool search once a client's catalog is
// large. The rewrite and check tools stay in the prompt so a writing hook can call them
// directly; sample management loads on demand.
const ALWAYS_LOADED = new Set([
  'get_style_context',
  'get_comment_style',
  'check_style',
]);
const result = (payload: Record<string, unknown>) => ({
  structuredContent: payload,
  content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
});
function identity() {
  const auth = getMcpAuthContext()?.props;
  if (typeof auth?.userId !== 'string')
    throw new Error('Authenticated identity is missing');
  return auth.userId;
}
export function createServer(env: McpEnv, scopes: string[]) {
  // Tones never changes its tool or prompt list at runtime, so it does not
  // advertise listChanged. Modern clients pick their subscriptions/listen
  // filter from these bits, and advertising them held listen streams open
  // with nothing to deliver.
  const server = new McpServer(
    { name: 'Tones', version: '0.3.0' },
    {
      capabilities: {
        tools: { listChanged: false },
        prompts: { listChanged: false },
      },
    },
  );
  function tool<T extends z.ZodRawShape>(
    name: string,
    title: string,
    description: string,
    inputSchema: T,
    write: boolean,
    callback: (
      input: z.output<z.ZodObject<T>>,
      userId: string,
    ) => Promise<Record<string, unknown>>,
  ) {
    server.registerTool(
      name,
      {
        title,
        description,
        inputSchema: z.object(inputSchema).strict(),
        annotations: {
          title,
          readOnlyHint: !write,
          destructiveHint: name === 'delete_sample',
          idempotentHint: !['add_sample', 'rebuild_profile'].includes(name),
          openWorldHint: false,
        },
        ...(ALWAYS_LOADED.has(name) && {
          _meta: { 'anthropic/alwaysLoad': true },
        }),
      },
      async (input) => {
        const started = Date.now();
        const register = (input as { register?: unknown }).register;
        // One structured line per call, so a log pipeline can index it as
        // attributes. No user id or input text.
        const record = (result: 'ok' | 'tool_error' | 'server_error') => ({
          event: 'mcp_tool',
          tool: name,
          result,
          ms: Date.now() - started,
          ...(typeof register === 'string' && { register }),
        });
        try {
          const userId = identity();
          if (write && !scopes.includes('style:write'))
            throw new ToolError(
              'This connection needs style:write permission. Reconnect Tones and approve writing-sample access.',
            );
          const payload = await callback(input, userId);
          console.log(record('ok'));
          return result(payload);
        } catch (error) {
          const expected = error instanceof ToolError;
          const message = expected
            ? error.message
            : `Tones hit an unexpected server error in ${name}. Retry in a moment; if it keeps failing, report it at ${SUPPORT_URL}.`;
          if (expected) console.log(record('tool_error'));
          else
            console.error({
              ...record('server_error'),
              error_name: error instanceof Error ? error.name : 'UnknownError',
            });
          return { ...result({ error: message }), isError: true };
        }
      },
    );
  }
  tool(
    'get_style_context',
    'Get style context',
    'Returns my writing style for prose I will send or publish as myself (messages, emails, docs, posts, replies): my style guide, measured targets, hard rules, and real passages I wrote on similar topics. Use it when writing or rewriting that kind of text for me. Pass my draft as text, or for new writing a few sentences saying what it will cover; it picks the closest passages. Omit register to infer it. It returns context only and does not rewrite anything. For code comments, use get_comment_style.',
    {
      text: z
        .string()
        .min(1)
        .max(20000, 'The text limit is 20000 characters')
        .describe('My draft, or a short description of what you will write'),
      register: register.optional(),
      k: z
        .number()
        .int()
        .min(1)
        .max(12)
        .default(6)
        .describe('Number of exemplars; raise it for longer pieces'),
    },
    false,
    async (input, userId) =>
      getStyleContext(env, userId, input.text, input.register, input.k),
  );
  tool(
    'get_comment_style',
    'Get comment style',
    'Returns compact style context for code comments or docstrings being written or edited in a change, so they read in my voice. Takes up to 50 comments per call, so one call covers a whole change instead of one get_style_context call per comment. When rewriting, keep identifiers, code references, TODO tags, and meaning unchanged.',
    {
      comments: z
        .array(
          z
            .string()
            .trim()
            .min(1)
            .max(
              LIMITS.commentMaxChars,
              `The per-comment limit is ${LIMITS.commentMaxChars} characters`,
            ),
        )
        .min(1)
        .max(
          LIMITS.commentMaxItems,
          `The limit is ${LIMITS.commentMaxItems} comments per call`,
        )
        .refine(
          (list) =>
            list.reduce((n, c) => n + c.length, 0) <= LIMITS.rewriteMaxChars,
          `The combined comment limit is ${LIMITS.rewriteMaxChars} characters`,
        ),
      register: z
        .enum(REGISTERS)
        .default('documentation')
        .describe(`Writing category, default documentation: ${categories}`),
      k: z.number().int().min(1).max(8).default(4),
    },
    false,
    async (input, userId) =>
      getCommentStyle(env, userId, input.comments, input.register, input.k),
  );
  tool(
    'check_style',
    'Check style',
    'Checks a finished draft written for me against my style and reports punctuation my hard rules ban, stock phrases of generic assistant prose that never appear in my samples, and, for 40 words or more, measurable drift from my usual style. Pass the text and the register used with get_style_context (default general). Fast and model-free; one check per draft, plus at most one re-check after fixes, is enough.',
    {
      text: z.string().min(1).max(20000, 'The text limit is 20000 characters'),
      register: register.default('general'),
    },
    false,
    async (input, userId) =>
      checkStyle(env, userId, input.text, input.register),
  );
  tool(
    'add_sample',
    'Add writing sample',
    'Add text I wrote myself so Tones can learn my style. Use it when I ask to add writing to Tones. Only add writing I authored, with my wording, spelling, and punctuation exactly as written; never add AI-generated or rewritten text, since it would teach Tones the wrong voice. Use one register per sample, and give a stable source (URL, file:// path, or tool:id) so find_samples can detect it later. Processing runs in the background; list_samples shows when it is ready. Identical text returns the existing sample with duplicate true.',
    {
      text: z.string().min(200).max(200000),
      title: z.string().trim().min(1).max(300),
      register,
      source: z.string().max(2000).optional(),
      origin: z
        .enum(['manual', 'auto'])
        .optional()
        .describe(
          'auto when adding without my review, as in an unattended collect_writing run; otherwise omit',
        ),
    },
    true,
    async (input, userId) => {
      const { sampleId, status, duplicate } = await env.INGEST.addSample(
        userId,
        input,
      );
      return { sampleId, status, duplicate };
    },
  );
  tool(
    'find_samples',
    'Find samples by source',
    'Returns which of the given sources (URLs, file:// paths, or tool:id strings) already have a sample, and which are missing. Useful before add_sample to avoid duplicates; pass the exact source strings add_sample would get.',
    {
      // D1 binds at most 100 parameters; one is the user ID.
      sources: z.array(z.string().min(1).max(2000)).min(1).max(50),
    },
    false,
    async (input, userId) => {
      const sources = [...new Set(input.sources)];
      const rows = await env.DB.prepare(
        `SELECT s.source,s.id,s.title,s.register,s.status FROM samples s WHERE s.user_id=? AND s.source IN (${sources.map(() => '?').join(',')})
        AND NOT EXISTS (SELECT 1 FROM sample_deletions d WHERE d.sample_id=s.id) ORDER BY s.created_at DESC`,
      )
        .bind(userId, ...sources)
        .all<{
          source: string;
          id: string;
          title: string;
          register: string;
          status: string;
        }>();
      return {
        matches: rows.results.map((r) => ({
          source: r.source,
          sampleId: r.id,
          title: r.title,
          register: r.register,
          status: r.status,
        })),
        missing: sources.filter(
          (source) => !rows.results.some((r) => r.source === source),
        ),
      };
    },
  );
  tool(
    'delete_sample',
    'Delete writing sample',
    'Permanently delete one of my samples and its chunks, embeddings, and stored files. Get the sampleId from list_samples or find_samples, and confirm with me before deleting. Profiles rebuild automatically afterwards.',
    { sampleId },
    true,
    async (input, userId) => {
      const { deleted } = await env.INGEST.deleteSample(userId, input.sampleId);
      return { deleted };
    },
  );
  tool(
    'rebuild_profile',
    'Rebuild style profile',
    'Rebuild my learned style profile now. Profiles already rebuild automatically within about 10 minutes after samples are added or deleted, so call this only when I want the update immediately. Omit register to rebuild every category. Runs in the background and returns a workflowId.',
    { register: register.optional() },
    true,
    async (input, userId) => {
      const { workflowId } = await env.INGEST.rebuildProfile(
        userId,
        input.register,
      );
      return { workflowId };
    },
  );
  tool(
    'get_profile',
    'Get style profile',
    'Read my full style profile for one category, to inspect or explain my style. To write something, use get_style_context instead; it includes the profile plus matching exemplars. Without a current learned guide, this returns measured targets with source measured and profileVersion 0.',
    { register: register.default('general') },
    false,
    async (input, userId) => loadProfile(env, userId, input.register),
  );
  tool(
    'list_samples',
    'List writing samples',
    'List my writing samples with category, source, origin, and processing status (failed samples include the error). Origin is manual (added by hand or after my review), auto (an unattended collection run), or email (my Tones inbox address). Filter by register, status, or origin; follow nextCursor to paginate.',
    {
      register: register.optional(),
      status: z.enum(['pending', 'processing', 'ready', 'failed']).optional(),
      origin: z.enum(ORIGINS).optional(),
      cursor: z.string().max(512).optional(),
      limit: z.number().int().min(1).max(100).default(25),
    },
    false,
    async (input, userId) => listSamples(env, userId, input),
  );
  server.registerPrompt(
    'collect_writing',
    {
      title: 'Collect my writing for Tones',
      description:
        'Find writing I authored through your other tools and local files, show it to me for review, and add only what I approve. With mode auto it runs unattended, for scheduled runs.',
      argsSchema: z.object({
        where: z
          .string()
          .max(2000)
          .optional()
          .describe(
            "Where to look, e.g. 'my Slack messages from last month' or '~/Documents/blog'. Empty: every source you can reach.",
          ),
        category: completable(
          z
            .string()
            .max(40)
            .optional()
            .describe(
              `Category to use for everything found: ${REGISTERS.join(', ')}`,
            ),
          (value) => REGISTERS.filter((r) => r.startsWith(value ?? '')),
        ),
        since: z
          .string()
          .max(200)
          .optional()
          .describe(
            "Only writing from this point on, e.g. '2026-11-01' or 'the last 7 days'. Empty: no limit.",
          ),
        mode: completable(
          z
            .string()
            .max(40)
            .optional()
            .describe(
              'review (default) asks me before adding; auto adds without asking, for scheduled runs',
            ),
          (value) => COLLECT_MODES.filter((m) => m.startsWith(value ?? '')),
        ),
      }),
    },
    ({ where, category, since, mode }) => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: collectWritingPrompt(where, category, since, mode),
          },
        },
      ],
    }),
  );
  server.registerPrompt(
    'write_like_me',
    {
      title: 'Write or rewrite in my voice',
      description:
        'Rewrite text, or draft something new, in my writing style using Tones.',
      argsSchema: z.object({
        text: z
          .string()
          .min(1)
          .max(LIMITS.rewriteMaxChars)
          .describe('The draft to rewrite, or what you want written'),
        category: completable(
          z
            .string()
            .max(40)
            .optional()
            .describe(`Category: ${REGISTERS.join(', ')}. Empty: inferred.`),
          (value) => REGISTERS.filter((r) => r.startsWith(value ?? '')),
        ),
      }),
    },
    ({ text, category }) => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: writeLikeMePrompt(text, category),
          },
        },
      ],
    }),
  );
  server.registerPrompt(
    'share_pr',
    {
      title: 'Share a PR with engineers',
      description:
        'Write one line in my voice to share a GitHub pull request: the link, then <-- and a short description.',
      argsSchema: z.object({
        url: z
          .string()
          .trim()
          .regex(
            /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+\b/,
            'Expected a GitHub pull request URL',
          )
          .describe('The pull request URL'),
        notes: z
          .string()
          .max(2000)
          .optional()
          .describe(
            'Anything the line should mention. Empty: from the PR alone.',
          ),
      }),
    },
    ({ url, notes }) => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: sharePrPrompt(url, notes),
          },
        },
      ],
    }),
  );
  return server;
}
