/**
 * Local-only Worker for scripts/reembed.ts: re-embeds stored chunks with the
 * configured MODEL_EMBED and upserts them into the configured index, with the
 * same ids, namespaces and metadata that ingest writes. Each request handles
 * one page of chunks, so a large account never hits a request limit.
 */
import { embed, type EmbedEnv } from '../packages/shared/src/embed.ts';
import { truncateUtf8 } from '../workers/ingest/src/pipeline.ts';

interface Env extends EmbedEnv {
  DB: D1Database;
  VECTORIZE: VectorizeIndex;
}
type Row = {
  id: string;
  user_id: string;
  sample_id: string;
  register: string;
  ord: number;
  text: string;
};
export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (url.pathname !== '/page') return new Response('ok');
    const after = url.searchParams.get('after') ?? '';
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 100), 100);
    // Only chunks retrieval can return: ready, not deleted.
    const rows = (
      await env.DB.prepare(
        `SELECT c.id,c.user_id,c.sample_id,c.register,c.ord,c.text FROM chunks c
        JOIN samples s ON s.id=c.sample_id AND s.user_id=c.user_id
        WHERE c.id>? AND s.status='ready'
        AND NOT EXISTS (SELECT 1 FROM sample_deletions d WHERE d.sample_id=s.id)
        ORDER BY c.id LIMIT ?`,
      )
        .bind(after, limit)
        .all<Row>()
    ).results;
    if (!rows.length) return Response.json({ count: 0, last: null });
    const { data } = await embed(
      env,
      rows.map((r) => r.text),
      'documents',
    );
    await env.VECTORIZE.upsert(
      rows.map((r, i) => ({
        id: r.id,
        namespace: r.user_id,
        values: data[i],
        metadata: {
          sampleId: r.sample_id,
          register: r.register,
          ord: r.ord,
          text: truncateUtf8(r.text, 8192),
        },
      })),
    );
    return Response.json({ count: rows.length, last: rows.at(-1)!.id });
  },
};
