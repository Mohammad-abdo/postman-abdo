import { z } from 'zod';
import { CustomTest, TestResult } from './testing';
import { Bundle } from './types';
import { isObj } from './util';

/* Optional AI assistant helpers. Pure: prompt building, redaction and strict validation of model output.
   The model only SUGGESTS; nothing it returns is trusted, executed or merged without validation and user acceptance. */

const SECRET_KEY = /(pass(word)?|passwd|secret|token|authorization|api[-_]?key|cookie|session|credential|private|signature|bearer)/i;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{5,}\b/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const LONG_DIGITS = /\b\d{12,}\b/g;
const KEYLIKE = /\b(?:sk|pk|rk|AKIA|ghp|xox[a-z])[-_A-Za-z0-9]{12,}\b/g;

/** Removes anything credential-like before data can leave the server. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (typeof value === 'string') {
    const s = value.replace(JWT, '[JWT]').replace(BEARER, '$1 [REDACTED]').replace(KEYLIKE, '[KEY]').replace(EMAIL, 'user@example.test').replace(LONG_DIGITS, '[NUMBER]');
    return s.length > 200 ? `${s.slice(0, 200)}…` : s;
  }
  if (Array.isArray(value)) return value.slice(0, 5).map((v) => redact(v, depth + 1));
  if (isObj(value)) return Object.fromEntries(Object.entries(value).slice(0, 40).map(([k, v]) => [k, SECRET_KEY.test(k) ? '[REDACTED]' : redact(v, depth + 1)]));
  return value;
}

const fieldNames = (n: any, depth = 0): unknown => (n?.type === 'object' && n.properties && depth < 3 ? Object.fromEntries(Object.entries(n.properties).map(([k, v]: [string, any]) => [k, fieldNames(v, depth + 1)])) : n?.type === 'array' ? [fieldNames(n.items, depth + 1)] : n?.type ?? 'unknown');

/** Structure only (names and types, never values). */
export function contractDigest(bundle: Bundle) {
  return bundle.model.endpoints.slice(0, 120).map((e) => ({
    endpoint: e.key,
    role: bundle.graph.roles[e.key]?.role,
    disposition: bundle.schema.dispositions[e.key]?.state,
    auth: e.auth.type,
    query: e.query.map((q) => q.name),
    bodyFields: Object.keys(isObj(e.body.example) ? (e.body.example as object) : {}),
    statuses: [...new Set(e.examples.map((x) => x.code))],
    response: fieldNames(bundle.contract.endpoints[e.key]?.responses[String(e.examples.find((x) => x.code < 300)?.code ?? 200)]?.schema),
  }));
}

export const SUGGEST_SYSTEM = [
  'You help QA engineers design API tests from a contract that was INFERRED from saved examples.',
  'Rules: suggest only tests for endpoints listed in the digest. Never invent endpoints, fields or behaviour you cannot see in the digest.',
  'Each test runs against a MOCK of the API and must have a clear expected HTTP status.',
  'Reply with ONLY a JSON array (max 12 items). Each item: {"name": string, "endpoint": "<exact endpoint key>", "pathParams"?: {}, "query"?: {}, "body"?: {}, "scenario"?: "success|empty|validation|unauthorized|notFound|serverError", "noAuth"?: boolean, "expectStatus": number, "expectBodyKeys"?: string[], "reason": string}.',
  'Prefer negative cases, edge cases, missing auth, unknown ids and workflow gaps. Do not repeat the obvious happy path.',
].join('\n');

export function suggestPrompt(bundle: Bundle) {
  return { system: SUGGEST_SYSTEM, user: `Contract digest (structure only, values removed):\n${JSON.stringify(contractDigest(bundle))}\n\nExisting automatic tests already cover: contract replay per endpoint, auth rejection, unknown ids, documented error examples, empty lists, CRUD state.` };
}

const scenario = z.enum(['success', 'empty', 'validation', 'unauthorized', 'notFound', 'serverError']);
const suggestionSchema = z.object({
  name: z.string().trim().min(3).max(200),
  endpoint: z.string().min(1).max(500),
  pathParams: z.record(z.string().max(200)).optional(),
  query: z.record(z.string().max(300)).optional(),
  body: z.record(z.any()).optional(),
  scenario: scenario.optional(),
  noAuth: z.boolean().optional(),
  expectStatus: z.number().int().min(100).max(599),
  expectBodyKeys: z.array(z.string().max(120)).max(10).optional(),
  reason: z.string().max(400).optional(),
});

export interface Suggestion extends CustomTest {
  reason?: string;
  origin: 'ai';
}

/** Extracts and validates model output. Unknown endpoints, bad shapes, oversize bodies and duplicates are rejected with a reason. */
export function parseSuggestions(text: string, bundle: Bundle): { accepted: Suggestion[]; rejected: { item: unknown; reason: string }[] } {
  const rejected: { item: unknown; reason: string }[] = [];
  let raw: unknown;
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return { accepted: [], rejected: [{ item: text.slice(0, 200), reason: 'The reply was not valid JSON' }] };
  }
  if (!Array.isArray(raw)) return { accepted: [], rejected: [{ item: text.slice(0, 200), reason: 'The reply was not a JSON array' }] };
  const known = new Set(bundle.model.endpoints.map((e) => e.key));
  const seen = new Set<string>();
  const accepted: Suggestion[] = [];
  for (const item of raw.slice(0, 30)) {
    const parsed = suggestionSchema.safeParse(item);
    if (!parsed.success) {
      rejected.push({ item, reason: parsed.error.issues[0]?.message || 'invalid shape' });
      continue;
    }
    const t = parsed.data;
    if (!known.has(t.endpoint)) rejected.push({ item, reason: `Unknown endpoint ${t.endpoint}` });
    else if (JSON.stringify(t.body ?? {}).length > 5000) rejected.push({ item, reason: 'Body too large' });
    else if (seen.has(`${t.endpoint}|${t.name}`)) rejected.push({ item, reason: 'Duplicate' });
    else {
      seen.add(`${t.endpoint}|${t.name}`);
      accepted.push({ ...t, origin: 'ai' });
    }
    if (accepted.length >= 12) break;
  }
  return { accepted, rejected };
}

export function explainPrompt(result: TestResult) {
  return {
    system: 'You explain a failed API test to a developer in at most 120 words. Use ONLY the evidence given. If the evidence is insufficient, say so. Distinguish facts (documented) from guesses (inferred). Do not claim to know backend internals.',
    user: JSON.stringify(redact({ name: result.name, type: result.type, status: result.status, expected: result.expected, actual: result.actual, certainty: result.certainty, error: result.error, evidence: result.evidence })),
  };
}

export interface AiTool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
}

export interface AiCompletion {
  text: string;
  /** Input of the forced tool call, when a tool was given. */
  toolInput?: unknown;
  /** The model stopped because it ran out of output tokens, so the structured answer is incomplete. */
  truncated?: boolean;
  inputTokens: number;
  outputTokens: number;
}

export interface AiImage {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp';
  /** base64, no data: prefix */
  data: string;
}

export type AiArgs = { system: string; user: string; maxTokens: number; model?: string; tool?: AiTool; images?: AiImage[] };
export type AiProvider = (args: AiArgs) => Promise<AiCompletion>;

/** Anthropic Messages API. `fetchImpl` is injectable for tests. The system prompt is cached; a tool forces structured output. */
export function anthropicProvider(cfg: { apiKey: string; model: string; baseUrl?: string }, fetchImpl: typeof fetch = fetch): AiProvider {
  return async ({ system, user, maxTokens, model, tool, images }) => {
    const res = await fetchImpl(`${cfg.baseUrl || 'https://api.anthropic.com'}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: model || cfg.model,
        max_tokens: maxTokens,
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: images?.length ? [...images.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } })), { type: 'text', text: user }] : user }],
        ...(tool ? { tools: [{ name: tool.name, description: tool.description, input_schema: tool.schema }], tool_choice: { type: 'tool', name: tool.name } } : {}),
      }),
      signal: AbortSignal.timeout(90_000),
    });
    if (!res.ok) throw new Error(`AI provider returned ${res.status}`);
    const data = (await res.json()) as { content?: { type: string; text?: string; input?: unknown }[]; stop_reason?: string; usage?: { input_tokens?: number; output_tokens?: number } };
    const content = data.content || [];
    return {
      text: content.filter((c) => c.type === 'text').map((c) => c.text || '').join(''),
      toolInput: content.find((c) => c.type === 'tool_use')?.input,
      ...(data.stop_reason === 'max_tokens' ? { truncated: true } : {}),
      inputTokens: data.usage?.input_tokens ?? 0,
      outputTokens: data.usage?.output_tokens ?? 0,
    };
  };
}

export class GeminiRequestError extends Error {
  constructor(readonly upstreamStatus: number, model: string, detail = '') {
    const advice: Record<number, string> = {
      400: 'Check the key and whether the selected model supports this request.',
      401: 'Check the credentials saved for this key.',
      403: 'Check the API key restrictions and model access for your Google project.',
      404: 'Check the model ID and whether your project can use it with generateContent.',
      429: 'Check the Gemini quota and rate limits for your project.',
    };
    super(`Gemini returned ${upstreamStatus} for model "${model}". ${detail || advice[upstreamStatus] || 'The provider could not complete the request.'}`);
  }
}

/** OpenAI Chat Completions (also OpenRouter, Groq, Together, Mistral, DeepSeek, xAI, Ollama… via `baseUrl`). Tools are forced the same way. */
export function openaiProvider(cfg: { apiKey: string; model: string; baseUrl?: string }, fetchImpl: typeof fetch = fetch): AiProvider {
  return async ({ system, user, maxTokens, tool, images }) => {
    const res = await fetchImpl(`${(cfg.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model: cfg.model,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: images?.length ? [...images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mediaType};base64,${i.data}` } })), { type: 'text', text: user }] : user },
        ],
        ...(tool ? { tools: [{ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.schema } }], tool_choice: { type: 'function', function: { name: tool.name } } } : {}),
      }),
      signal: AbortSignal.timeout(90_000),
    });
    if (!res.ok) throw new Error(`AI provider returned ${res.status}`);
    const data = (await res.json()) as { choices?: { finish_reason?: string; message?: { content?: string | null; tool_calls?: { function?: { arguments?: string } }[] } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    const msg = data.choices?.[0]?.message;
    let toolInput: unknown;
    const args = msg?.tool_calls?.[0]?.function?.arguments;
    if (args) {
      try {
        toolInput = JSON.parse(args);
      } catch {
        /* left undefined: the caller reports an unreadable answer */
      }
    }
    return { text: msg?.content || '', toolInput, ...(data.choices?.[0]?.finish_reason === 'length' ? { truncated: true } : {}), inputTokens: data.usage?.prompt_tokens ?? 0, outputTokens: data.usage?.completion_tokens ?? 0 };
  };
}

async function geminiErrorDetail(res: Response, apiKey: string): Promise<string> {
  const payload = await res.json().catch(() => null);
  const error = payload?.error;
  if (!error || typeof error !== 'object') return '';
  const reasons = Array.isArray(error.details) ? error.details.map((entry: { reason?: unknown } | null) => entry?.reason) : [];
  const code = [...reasons, error.status].find((v) => typeof v === 'string' && /^[A-Z][A-Z0-9_]{1,80}$/.test(v));
  const message = typeof error.message === 'string' ? error.message : '';
  // Google can echo a malformed credential in its validation message. Remove it before display or storage.
  return [code, message].filter(Boolean).join(' ? ').split(apiKey).join('[redacted]')
    .replace(/AIza[\w-]{20,}/g, '[redacted]').replace(/\s+/g, ' ').trim().slice(0, 500);
}

/** Google Gemini generateContent. Structured output goes through JSON mode with the schema in the prompt (Gemini accepts only a subset of JSON Schema). */
export function geminiProvider(cfg: { apiKey: string; model: string }, fetchImpl: typeof fetch = fetch): AiProvider {
  return async ({ system, user, maxTokens, tool, images }) => {
    const text = tool ? `${user}

Reply with ONLY one JSON object for the "${tool.name}" result, matching this JSON Schema:
${JSON.stringify(tool.schema)}` : user;
    const signal = AbortSignal.timeout(90_000);
    const send = (jsonMode: boolean) => fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': cfg.apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [...(images || []).map((i) => ({ inlineData: { mimeType: i.mediaType, data: i.data } })), { text }] }],
        generationConfig: { maxOutputTokens: tool ? Math.max(maxTokens, 16000) : maxTokens, ...(jsonMode ? { responseMimeType: 'application/json' } : {}) },
      }),
      signal,
    });
    let res = await send(!!tool);
    if (!res.ok) {
      let detail = await geminiErrorDetail(res, cfg.apiKey);
      const unsupportedJson = /(?:json mode|application\/json|response[_ ]?mime[_ ]?type)/i.test(detail)
        && /(?:not supported|unsupported|does not support|not enabled)/i.test(detail);
      if (res.status === 400 && tool && unsupportedJson) {
        // The prompt already requests the tool result as JSON. Keep the same model and schema.
        res = await send(false);
        if (!res.ok) detail = await geminiErrorDetail(res, cfg.apiKey);
      }
      if (!res.ok) throw new GeminiRequestError(res.status, cfg.model, detail);
    }
    const data = (await res.json()) as { candidates?: { finishReason?: string; content?: { parts?: { text?: string }[] } }[]; usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } };
    const out = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
    let toolInput: unknown;
    if (tool) {
      try {
        toolInput = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1));
      } catch {
        /* unreadable */
      }
    }
    return { text: out, toolInput, ...(data.candidates?.[0]?.finishReason === 'MAX_TOKENS' ? { truncated: true } : {}), inputTokens: data.usageMetadata?.promptTokenCount ?? 0, outputTokens: data.usageMetadata?.candidatesTokenCount ?? 0 };
  };
}
