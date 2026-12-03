import type {
  Origin,
  Register,
  SampleStatus,
} from '../../../packages/shared/src/index.ts';
import type { McpEnv } from './env.ts';
import { ToolError } from './profile.ts';
export interface SampleRow {
  id: string;
  title: string;
  register: Register;
  source: string | null;
  origin: Origin;
  status: SampleStatus;
  error: string | null;
  chunk_count: number;
  word_count: number;
  created_at: number;
  updated_at: number;
}
/** Owned, undeleted samples, newest first. Throws ToolError for a bad cursor. */
export async function listSamples(
  env: Pick<McpEnv, 'DB'>,
  userId: string,
  input: {
    register?: Register;
    status?: SampleStatus;
    origin?: Origin;
    cursor?: string;
    limit: number;
  },
) {
  let cursor: { createdAt: number; id: string } | undefined;
  if (input.cursor) {
    try {
      cursor = JSON.parse(
        Buffer.from(input.cursor, 'base64url').toString('utf8'),
      ) as typeof cursor;
    } catch {
      throw new ToolError('Invalid pagination cursor');
    }
    if (
      !cursor ||
      !Number.isSafeInteger(cursor.createdAt) ||
      !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(cursor.id)
    )
      throw new ToolError('Invalid pagination cursor');
  }
  const params: (string | number)[] = [userId];
  const clauses = [
    's.user_id=?',
    'NOT EXISTS (SELECT 1 FROM sample_deletions d WHERE d.sample_id=s.id)',
  ];
  if (input.register) {
    clauses.push('s.register=?');
    params.push(input.register);
  }
  if (input.status) {
    clauses.push('s.status=?');
    params.push(input.status);
  }
  if (input.origin) {
    clauses.push('s.origin=?');
    params.push(input.origin);
  }
  if (cursor) {
    clauses.push('(s.created_at<? OR (s.created_at=? AND s.id<?))');
    params.push(cursor.createdAt, cursor.createdAt, cursor.id);
  }
  const rows = await env.DB.prepare(
    `SELECT s.id,s.title,s.register,s.source,s.origin,s.status,s.error,s.chunk_count,s.word_count,s.created_at,s.updated_at FROM samples s WHERE ${clauses.join(' AND ')} ORDER BY s.created_at DESC,s.id DESC LIMIT ?`,
  )
    .bind(...params, input.limit + 1)
    .all<SampleRow>();
  const more = rows.results.length > input.limit;
  const samples = rows.results.slice(0, input.limit);
  const last = samples.at(-1);
  return {
    samples,
    nextCursor:
      more && last
        ? Buffer.from(
            JSON.stringify({ createdAt: last.created_at, id: last.id }),
          ).toString('base64url')
        : null,
  };
}
