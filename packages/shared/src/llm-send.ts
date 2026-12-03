import { waitUntil } from 'cloudflare:workers';
import { encodeOtlp, otlpRequest, usage, type LlmCall } from './llm-trace.ts';

type Spec<T> = Pick<
  LlmCall,
  'name' | 'operation' | 'model' | 'prompt' | 'attributes'
> & {
  /** Extra attributes read from the result, such as a finish reason. */
  inspect?: (result: T) => LlmCall['attributes'];
};

// Sends spans to Vector's OTLP source over the OTEL_VPC binding after the
// response. Telemetry never fails or slows a call: no binding means no spans,
// and a failed send is dropped.
export function sendSpans(
  vpc: Fetcher | undefined,
  worker: string,
  calls: LlmCall[],
) {
  if (!vpc || calls.length === 0) return;
  const sent = vpc
    .fetch('http://otel.internal/v1/traces', {
      method: 'POST',
      headers: { 'content-type': 'application/x-protobuf' },
      body: encodeOtlp(otlpRequest(worker, calls)),
    })
    .then(async (response) => {
      if (!response.ok)
        console.warn({
          event: 'otel_export_failed',
          status: response.status,
          spans: calls.map((c) => c.name).join(','),
          detail: (await response.text()).slice(0, 200),
        });
      else await response.body?.cancel();
    })
    .catch((error: unknown) =>
      console.warn({
        event: 'otel_export_failed',
        spans: calls.map((c) => c.name).join(','),
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  try {
    waitUntil(sent);
  } catch {
    // Outside a request context the promise still runs on its own.
  }
}

/** Runs one Workers AI call and records it as an LLM span. */
export async function traced<T>(
  vpc: Fetcher | undefined,
  worker: string,
  spec: Spec<T>,
  run: () => Promise<T>,
): Promise<T> {
  const startMs = Date.now();
  const { inspect, ...call } = spec;
  try {
    const result = await run();
    let extra: LlmCall['attributes'];
    try {
      extra = inspect?.(result);
    } catch {
      extra = undefined;
    }
    sendSpans(vpc, worker, [
      {
        ...call,
        ...usage(result),
        attributes: { ...call.attributes, ...extra },
        startMs,
        endMs: Date.now(),
        ok: true,
      },
    ]);
    return result;
  } catch (error) {
    sendSpans(vpc, worker, [
      {
        ...call,
        startMs,
        endMs: Date.now(),
        ok: false,
        errorType: error instanceof Error ? error.name : 'Error',
      },
    ]);
    throw error;
  }
}
