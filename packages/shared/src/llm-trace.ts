// OTLP spans for Workers AI calls. Vector routes spans that carry
// gen_ai.* attributes to Datadog LLM Observability, and the ml_app is the
// resource service.name. Spans hold metadata only: model, timing, token
// counts, and our own prompt templates. User text and model output never go
// in a span, as the privacy page promises.

export interface PromptTemplate {
  /** Prompt Management id, unique within the ml_app. */
  id: string;
  /** Our own messages, with {{name}} where user text goes. */
  chatTemplate: { role: 'system' | 'user' | 'assistant'; content: string }[];
}

export interface LlmCall {
  name: string;
  operation: 'chat' | 'embeddings';
  model: string;
  startMs: number;
  endMs: number;
  ok: boolean;
  errorType?: string;
  inputTokens?: number;
  outputTokens?: number;
  prompt?: PromptTemplate;
  attributes?: Record<string, string | number | boolean | undefined>;
}

export const ML_APP = 'tones';
const PROMPT_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
// Datadog cuts span attributes at 25,000 bytes, which breaks the JSON.
const MAX_PROMPT_BYTES = 20_000;

type AnyValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean };

function value(v: string | number | boolean): AnyValue {
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { boolValue: v };
  return Number.isSafeInteger(v) ? { intValue: String(v) } : { doubleValue: v };
}

function attributes(
  record: Record<string, string | number | boolean | undefined>,
) {
  return Object.entries(record)
    .filter(
      (entry): entry is [string, string | number | boolean] =>
        entry[1] !== undefined,
    )
    .map(([key, v]) => ({ key, value: value(v) }));
}

function hex(bytes: number) {
  const buffer = crypto.getRandomValues(new Uint8Array(bytes));
  return [...buffer].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Datadog files the span under a prompt from this attribute. Variable values
// are left out because they are user text. No version is named: Datadog files
// the span under the version holding this template and numbers new text
// itself. A named version it lacks would be registered as a separate copy.
export function promptTracking(prompt: PromptTemplate) {
  if (!PROMPT_ID.test(prompt.id) || prompt.chatTemplate.length === 0)
    return undefined;
  const json = JSON.stringify({
    id: prompt.id,
    chat_template: prompt.chatTemplate,
  });
  return new TextEncoder().encode(json).length <= MAX_PROMPT_BYTES
    ? json
    : undefined;
}

const nanos = (ms: number) => `${BigInt(Math.round(ms)) * 1_000_000n}`;

export function otlpRequest(worker: string, calls: LlmCall[]) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: attributes({
            'service.name': ML_APP,
            'deployment.environment': 'production',
            'cloud.provider': 'cloudflare',
            'faas.name': worker,
          }),
        },
        scopeSpans: [
          {
            scope: { name: 'tones.llm', version: '1' },
            spans: calls.map((call) => ({
              traceId: hex(16),
              spanId: hex(8),
              name: call.name,
              kind: 3,
              startTimeUnixNano: nanos(call.startMs),
              endTimeUnixNano: nanos(Math.max(call.endMs, call.startMs)),
              attributes: attributes({
                'gen_ai.system': 'workers-ai',
                'gen_ai.provider.name': 'cloudflare',
                'gen_ai.operation.name': call.operation,
                'gen_ai.request.model': call.model,
                'gen_ai.response.model': call.model,
                'gen_ai.usage.input_tokens': call.inputTokens,
                'gen_ai.usage.output_tokens': call.outputTokens,
                'error.type': call.ok ? undefined : (call.errorType ?? 'Error'),
                '_dd.ml_obs.prompt_tracking': call.prompt
                  ? promptTracking(call.prompt)
                  : undefined,
                ...call.attributes,
              }),
              status: call.ok
                ? { code: 1 }
                : { code: 2, message: call.errorType ?? 'Error' },
            })),
          },
        ],
      },
    ],
  };
}

/** Token counts from a Workers AI chat result, when the model reports them. */
export function usage(result: unknown) {
  const u = (result as { usage?: Record<string, unknown> } | null)?.usage;
  const count = (key: string) =>
    typeof u?.[key] === 'number' ? (u[key] as number) : undefined;
  return {
    inputTokens: count('prompt_tokens') ?? count('input_tokens'),
    outputTokens: count('completion_tokens') ?? count('output_tokens'),
  };
}

// Vector's OTLP/HTTP source only takes protobuf; a JSON body gets a 500. This
// encodes the request built above, which only uses the fields below.
// opentelemetry-proto: ExportTraceServiceRequest, ResourceSpans, Resource,
// ScopeSpans, InstrumentationScope, Span, Status, KeyValue, AnyValue.
type OtlpRequest = ReturnType<typeof otlpRequest>;
type Attr = { key: string; value: AnyValue };

class Writer {
  private chunks: number[] = [];
  varint(n: bigint | number) {
    let v = BigInt.asUintN(64, BigInt(n));
    while (v > 0x7fn) {
      this.chunks.push(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    this.chunks.push(Number(v));
    return this;
  }
  tag(field: number, wire: number) {
    return this.varint((field << 3) | wire);
  }
  bytes(field: number, data: Uint8Array) {
    this.tag(field, 2).varint(data.length);
    for (const b of data) this.chunks.push(b);
    return this;
  }
  string(field: number, text: string) {
    return this.bytes(field, new TextEncoder().encode(text));
  }
  message(field: number, build: (w: Writer) => void) {
    const inner = new Writer();
    build(inner);
    return this.bytes(field, inner.finish());
  }
  fixed64(field: number, n: bigint) {
    this.tag(field, 1);
    const view = new DataView(new ArrayBuffer(8));
    view.setBigUint64(0, n, true);
    for (const b of new Uint8Array(view.buffer)) this.chunks.push(b);
    return this;
  }
  double(field: number, n: number) {
    this.tag(field, 1);
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, n, true);
    for (const b of new Uint8Array(view.buffer)) this.chunks.push(b);
    return this;
  }
  finish() {
    return Uint8Array.from(this.chunks);
  }
}

const fromHex = (h: string) =>
  Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));

function keyValue(w: Writer, field: number, { key, value: v }: Attr) {
  w.message(field, (kv) => {
    kv.string(1, key);
    kv.message(2, (any) => {
      if ('stringValue' in v) any.string(1, v.stringValue);
      else if ('boolValue' in v) any.tag(2, 0).varint(v.boolValue ? 1 : 0);
      else if ('intValue' in v) any.tag(3, 0).varint(BigInt(v.intValue));
      else any.double(4, v.doubleValue);
    });
  });
}

export function encodeOtlp(request: OtlpRequest) {
  const w = new Writer();
  for (const rs of request.resourceSpans)
    w.message(1, (r) => {
      r.message(1, (res) => {
        for (const a of rs.resource.attributes) keyValue(res, 1, a);
      });
      for (const ss of rs.scopeSpans)
        r.message(2, (s) => {
          s.message(1, (scope) => {
            scope.string(1, ss.scope.name).string(2, ss.scope.version);
          });
          for (const span of ss.spans)
            s.message(2, (sp) => {
              sp.bytes(1, fromHex(span.traceId));
              sp.bytes(2, fromHex(span.spanId));
              sp.string(5, span.name);
              sp.tag(6, 0).varint(span.kind);
              sp.fixed64(7, BigInt(span.startTimeUnixNano));
              sp.fixed64(8, BigInt(span.endTimeUnixNano));
              for (const a of span.attributes) keyValue(sp, 9, a);
              sp.message(15, (st) => {
                if ('message' in span.status && span.status.message)
                  st.string(2, span.status.message);
                st.tag(3, 0).varint(span.status.code);
              });
            });
        });
    });
  return w.finish();
}
