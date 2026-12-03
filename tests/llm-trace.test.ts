import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeOtlp,
  otlpRequest,
  promptTracking,
  usage,
} from '../packages/shared/src/llm-trace.ts';

const prompt = {
  id: 'tones.classify-register',
  chatTemplate: [
    { role: 'system' as const, content: 'Classify the text.' },
    { role: 'user' as const, content: '{{text}}' },
  ],
};

function attrs(span: {
  attributes: { key: string; value: Record<string, unknown> }[];
}) {
  return Object.fromEntries(
    span.attributes.map(({ key, value }) => [key, Object.values(value)[0]]),
  );
}

test('builds a gen_ai span that Vector routes to LLM Observability', () => {
  const body = otlpRequest('style-mcp', [
    {
      name: 'classify_register',
      operation: 'chat',
      model: '@cf/zai-org/glm-4.7-flash',
      startMs: 1_000,
      endMs: 1_250,
      ok: true,
      inputTokens: 120,
      outputTokens: 2,
      prompt,
      attributes: { register: 'casual', skipped: undefined },
    },
  ]);
  const resource = attrs(body.resourceSpans[0]!.resource);
  assert.equal(resource['service.name'], 'tones');
  assert.equal(resource['faas.name'], 'style-mcp');
  const span = body.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
  assert.match(span.traceId, /^[0-9a-f]{32}$/);
  assert.match(span.spanId, /^[0-9a-f]{16}$/);
  assert.equal(span.startTimeUnixNano, '1000000000');
  assert.equal(span.endTimeUnixNano, '1250000000');
  assert.deepEqual(span.status, { code: 1 });
  const a = attrs(span);
  assert.equal(a['gen_ai.operation.name'], 'chat');
  assert.equal(a['gen_ai.request.model'], '@cf/zai-org/glm-4.7-flash');
  assert.equal(a['gen_ai.usage.input_tokens'], '120');
  assert.equal(a['register'], 'casual');
  assert.ok(!('skipped' in a));
  const tracked = JSON.parse(a['_dd.ml_obs.prompt_tracking'] as string);
  assert.equal(tracked.id, 'tones.classify-register');
  assert.deepEqual(tracked.chat_template, prompt.chatTemplate);
  // No version: Datadog files the span under the version holding this
  // template, and numbers new text itself, so no hash-named copies appear.
  assert.ok(!('version' in tracked));
  assert.ok(!('variables' in tracked));
});

test('marks failed calls and leaves out prompts it cannot file', () => {
  const span = otlpRequest('style-ingest', [
    {
      name: 'embed_samples',
      operation: 'embeddings',
      model: 'm',
      startMs: 5,
      endMs: 1,
      ok: false,
      errorType: 'TimeoutError',
      prompt: { id: 'Bad Id', chatTemplate: prompt.chatTemplate },
    },
  ]).resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
  assert.deepEqual(span.status, { code: 2, message: 'TimeoutError' });
  assert.equal(span.endTimeUnixNano, span.startTimeUnixNano);
  const a = attrs(span);
  assert.equal(a['error.type'], 'TimeoutError');
  assert.ok(!('_dd.ml_obs.prompt_tracking' in a));
});

test('names no version, so an edited template is told apart by its text', () => {
  const a = JSON.parse(promptTracking(prompt)!);
  const b = JSON.parse(
    promptTracking({
      ...prompt,
      chatTemplate: [{ role: 'system', content: 'Changed.' }],
    })!,
  );
  assert.ok(!('version' in a) && !('version' in b));
  assert.notDeepEqual(a.chat_template, b.chat_template);
});

test('reads token usage from Workers AI results', () => {
  assert.deepEqual(
    usage({ usage: { prompt_tokens: 10, completion_tokens: 3 } }),
    {
      inputTokens: 10,
      outputTokens: 3,
    },
  );
  assert.deepEqual(usage({ data: [] }), {
    inputTokens: undefined,
    outputTokens: undefined,
  });
  assert.deepEqual(usage(null), {
    inputTokens: undefined,
    outputTokens: undefined,
  });
});

// Minimal protobuf reader: field number -> raw values (bytes for wire type 2).
function read(buf: Uint8Array) {
  const out = new Map<number, (bigint | Uint8Array)[]>();
  let i = 0;
  const varint = () => {
    let shift = 0n;
    let v = 0n;
    for (;;) {
      const b = buf[i++]!;
      v |= BigInt(b & 0x7f) << shift;
      if (b < 0x80) return v;
      shift += 7n;
    }
  };
  while (i < buf.length) {
    const tag = Number(varint());
    const [field, wire] = [tag >> 3, tag & 7];
    let v: bigint | Uint8Array;
    if (wire === 0) v = varint();
    else if (wire === 1) {
      v = new DataView(buf.buffer, buf.byteOffset + i, 8).getBigUint64(0, true);
      i += 8;
    } else if (wire === 2) {
      const n = Number(varint());
      v = buf.subarray(i, i + n);
      i += n;
    } else throw new Error(`wire type ${wire}`);
    out.set(field, [...(out.get(field) ?? []), v]);
  }
  return out;
}
const text = (b: unknown) => new TextDecoder().decode(b as Uint8Array);

test('encodes the request as OTLP protobuf, which Vector requires', () => {
  const request = otlpRequest('style-mcp', [
    {
      name: 'classify_register',
      operation: 'chat',
      model: 'm',
      startMs: 1_763_140_000_123,
      endMs: 1_763_140_000_456,
      ok: false,
      errorType: 'TimeoutError',
      inputTokens: 300,
      prompt,
      attributes: { ratio: 0.5, flag: true, neg: -3 },
    },
  ]);
  const json = request.resourceSpans[0]!.scopeSpans[0]!.spans[0]!;
  const rs = read(read(encodeOtlp(request)).get(1)![0] as Uint8Array);
  const resource = read(rs.get(1)![0] as Uint8Array);
  const service = read(resource.get(1)![0] as Uint8Array);
  assert.equal(text(service.get(1)![0]), 'service.name');
  assert.equal(
    text(read(service.get(2)![0] as Uint8Array).get(1)![0]),
    'tones',
  );
  const ss = read(rs.get(2)![0] as Uint8Array);
  assert.equal(text(read(ss.get(1)![0] as Uint8Array).get(1)![0]), 'tones.llm');
  const span = read(ss.get(2)![0] as Uint8Array);
  const hex = (b: unknown) => Buffer.from(b as Uint8Array).toString('hex');
  assert.equal(hex(span.get(1)![0]), json.traceId);
  assert.equal(hex(span.get(2)![0]), json.spanId);
  assert.equal(text(span.get(5)![0]), 'classify_register');
  assert.equal(span.get(6)![0], 3n);
  assert.equal(span.get(7)![0], 1_763_140_000_123_000_000n);
  assert.equal(span.get(8)![0], 1_763_140_000_456_000_000n);
  const values = Object.fromEntries(
    span.get(9)!.map((kv) => {
      const f = read(kv as Uint8Array);
      const any = read(f.get(2)![0] as Uint8Array);
      const [field, [raw]] = [...any.entries()][0]!;
      const decoded =
        field === 1
          ? text(raw)
          : field === 3
            ? BigInt.asIntN(64, raw as bigint)
            : field === 4
              ? new DataView(
                  new BigUint64Array([raw as bigint]).buffer,
                ).getFloat64(0, true)
              : raw;
      return [text(f.get(1)![0]), decoded];
    }),
  );
  assert.equal(values['gen_ai.operation.name'], 'chat');
  assert.equal(values['gen_ai.usage.input_tokens'], 300n);
  assert.equal(values['neg'], -3n);
  assert.equal(values['ratio'], 0.5);
  assert.equal(values['flag'], 1n);
  assert.equal(
    JSON.parse(values['_dd.ml_obs.prompt_tracking'] as string).id,
    'tones.classify-register',
  );
  const status = read(span.get(15)![0] as Uint8Array);
  assert.equal(text(status.get(2)![0]), 'TimeoutError');
  assert.equal(status.get(3)![0], 2n);
});
