import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { aiService } from '../src/modules/testapp/ai.service';
import { apiKeysService, blockedReason, createKeySchema, providerFor } from '../src/modules/account/apikeys.service';
import { seal, unseal } from '../src/core/security/secret-box';

const day = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
const row = (o: object = {}) => ({ active: true, dailyLimit: null, totalLimit: null, usedDay: day, usedToday: 0, totalUsed: 0, ...o });

describe('stored API keys', () => {
  it('encrypts and decrypts, and never stores the plain key', () => {
    const k = 'sk-ant-abcdefghijklmnopqrstuvwxyz';
    const sealed = seal(k, 'secret-one');
    assert.ok(!sealed.includes('abcdefghij'));
    assert.equal(unseal(sealed, 'secret-one'), k);
    assert.notEqual(seal(k, 'secret-one'), sealed, 'random iv');
  });
  it('rejects tampering and the wrong server secret', () => {
    const sealed = seal('sk-ant-abcdefghijklmnopqrstuvwxyz', 'a');
    assert.throws(() => unseal(sealed, 'b'));
    assert.throws(() => unseal(sealed.slice(0, -2) + 'AA', 'a'));
    assert.throws(() => unseal('garbage', 'a'));
  });
  it('validates the key shape and limits', () => {
    assert.ok(createKeySchema.safeParse({ label: 'Work', key: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz' }).success);
    assert.ok(!createKeySchema.safeParse({ label: 'x', key: 'sk-openai-abcdefghijklmnopqrstuvwxyz' }).success);
    assert.ok(!createKeySchema.safeParse({ label: 'x', key: 'sk-ant-abcdefghijklmnopqrstuvwxyz', dailyLimit: 5 }).success);
  });
  it('knows why a key is skipped', () => {
    assert.equal(blockedReason(row()), null);
    assert.equal(blockedReason(row({ active: false })), 'off');
    assert.equal(blockedReason(row({ dailyLimit: 1000, usedToday: 1000 })), 'daily-limit');
    assert.equal(blockedReason(row({ totalLimit: 5000, totalUsed: 5000 })), 'total-limit');
    assert.equal(blockedReason(row({ dailyLimit: 1000, usedToday: 9999, usedDay: new Date(0) })), null, 'a new day starts from zero');
  });
});

import { geminiProvider, openaiProvider } from '../src/shared/testapp/ai';

describe('other providers', () => {
  it('accepts each provider key shape and the vault', () => {
    assert.ok(createKeySchema.safeParse({ provider: 'openai', label: 'o', key: 'sk-proj-abcdefghijklmnopqrstuvwxyz' }).success);
    assert.ok(createKeySchema.safeParse({ provider: 'gemini', label: 'g', key: 'AIzaSyabcdefghijklmnopqrstuvwxyz1234' }).success);
    assert.ok(createKeySchema.safeParse({ provider: 'other', label: 'stripe', key: 'rk_live_abc123' }).success);
    assert.ok(!createKeySchema.safeParse({ provider: 'openai', label: 'o', key: 'AIzaSyabcdefghijklmnopqrstuvwxyz1234' }).success);
    assert.ok(!createKeySchema.safeParse({ provider: 'compatible', label: 'c', key: 'abcdefgh12345' }).success, 'needs endpoint and model');
    assert.ok(createKeySchema.safeParse({ provider: 'compatible', label: 'c', key: 'abcdefgh12345', baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b' }).success);
    assert.ok(!createKeySchema.safeParse({ provider: 'other', label: 'x', key: 'abcd1234', dailyLimit: 5000 }).success, 'no limits on vault tokens');
  });
  it('explains how to configure a saved Gemini key without a model', async () => {
    await assert.rejects(providerFor({ provider: 'gemini', baseUrl: null, model: null }, 'test-key'), /Enter a model ID/);
  });
  it('reports Gemini model and quota failures through the AI service', async (t) => {
    const own = { id: 'sample', label: 'Test', provider: 'gemini', model: 'sample-model', key: 'secret', baseUrl: null };
    t.mock.method(apiKeysService, 'pick', async () => own);
    const fail = t.mock.method(apiKeysService, 'fail', async () => {});
    let status = 404;
    t.mock.method(globalThis, 'fetch', async () => new Response(null, { status }));
    const generate = () => aiService.script('sample-user', { phase: 'test', prompt: 'check status' });
    await assert.rejects(generate, { status: 422, message: /Gemini returned 404 for model "sample-model"/ });
    status = 429;
    await assert.rejects(generate, { status: 429, message: /quota/ });
    assert.ok(fail.mock.calls.every((call) => call.arguments[2] === false));
  });
  it('accepts opaque Gemini keys and preserves the selected model when calling Google', async (t) => {
    const input = createKeySchema.parse({ provider: 'gemini', label: 'Work', key: '  a.b+/=  ', model: 'models/gemini-2.0-flash' });
    assert.equal(input.key, 'a.b+/=');
    assert.equal(createKeySchema.safeParse({ ...input, key: ' ' }).success, false);
    const fetchMock = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      assert.equal(new URL(url).pathname, '/v1beta/models/gemini-2.0-flash:generateContent');
      assert.equal(new Headers(init.headers).get('x-goog-api-key'), input.key);
      return Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
    });
    const call = await providerFor({ provider: input.provider, baseUrl: null, model: input.model! }, input.key);
    await call({ system: 'test', user: 'ping', maxTokens: 8 });
    assert.equal(fetchMock.mock.callCount(), 1);
  });
  it('openai adapter sends bearer auth, forces the tool and reads usage', async () => {
    let seen: any;
    const f = (async (url: string, init: any) => {
      seen = { url, init, body: JSON.parse(init.body) };
      return new Response(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ function: { arguments: '{"a":1}' } }] } }], usage: { prompt_tokens: 7, completion_tokens: 3 } }));
    }) as any;
    const out = await openaiProvider({ apiKey: 'K', model: 'm' }, f)({ system: 's', user: 'u', maxTokens: 10, tool: { name: 't', description: 'd', schema: { type: 'object' } } });
    assert.equal(seen.url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(seen.init.headers.authorization, 'Bearer K');
    assert.equal(seen.body.tool_choice.function.name, 't');
    assert.deepEqual(out.toolInput, { a: 1 });
    assert.equal(out.inputTokens + out.outputTokens, 10);
  });
  it('shows the Gemini rejection reason without exposing the key or retrying a credential error', async () => {
    const key = 'fixture-key';
    let calls = 0;
    const call = geminiProvider({ apiKey: key, model: 'gemini-3.5-flash-lite' }, async () => {
      calls++;
      return Response.json({ error: { status: 'INVALID_ARGUMENT', message: `Invalid credential ${key}`, details: [{ reason: 'API_KEY_INVALID' }] } }, { status: 400 });
    });
    await assert.rejects(call({ system: 'design', user: 'brand', maxTokens: 100, tool: { name: 'design', description: '', schema: {} } }), (error: Error) => {
      assert.match(error.message, /API_KEY_INVALID/);
      assert.ok(!error.message.includes(key));
      return true;
    });
    assert.equal(calls, 1);
  });
  it('retries a JSON-mode capability rejection once with the same model and validates the result', async () => {
    const bodies: any[] = [];
    const call = geminiProvider({ apiKey: 'fixture-key', model: 'gemini-3.5-flash-lite' }, async (url, init) => {
      assert.match(String(url), /gemini-3\.5-flash-lite:generateContent$/);
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) return Response.json({ error: { message: 'JSON mode is not supported' } }, { status: 400 });
      return Response.json({ candidates: [{ content: { parts: [{ text: '{"options":[]}' }] } }] });
    });
    const out = await call({ system: 'design', user: 'brand', maxTokens: 100, tool: { name: 'design', description: '', schema: {} } });
    assert.equal(bodies.length, 2);
    assert.deepEqual(bodies[0].contents, bodies[1].contents);
    assert.equal(bodies[0].generationConfig.responseMimeType, 'application/json');
    assert.equal(bodies[1].generationConfig.responseMimeType, undefined);
    assert.deepEqual(out.toolInput, { options: [] });
  });
  it('gemini adapter keeps the key in a header and parses JSON mode', async () => {
    let seen: any;
    const f = (async (url: string, init: any) => {
      seen = { url, init };
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 } }));
    }) as any;
    const out = await geminiProvider({ apiKey: 'SECRETKEY', model: 'gemini-x' }, f)({ system: 's', user: 'u', maxTokens: 10, tool: { name: 't', description: 'd', schema: {} } });
    assert.ok(!seen.url.includes('SECRETKEY'));
    assert.equal(seen.init.headers['x-goog-api-key'], 'SECRETKEY');
    assert.deepEqual(out.toolInput, { ok: true });
  });
});

import { unsealWithMeta } from '../src/core/security/secret-box';

describe('key rotation', () => {
  it('reads secrets sealed with an older key and says the current one was not enough', () => {
    const old = seal('sk-ant-abcdefghijklmnopqrstuvwxyz', 'old-key');
    const out = unsealWithMeta(old, ['new-key', 'old-key']);
    assert.equal(out.plain, 'sk-ant-abcdefghijklmnopqrstuvwxyz');
    assert.equal(out.current, false);
    assert.equal(unsealWithMeta(seal('x1234', 'new-key'), ['new-key', 'old-key']).current, true);
  });
  it('fails clearly when no known key fits', () => {
    assert.throws(() => unsealWithMeta(seal('secret-value', 'other'), ['new-key', 'old-key']));
  });
});


it('Gemini structured output gets a large output budget and a cut-off answer is flagged as truncated', async () => {
  let sent: any;
  const call = geminiProvider({ apiKey: 'fixture-key', model: 'gemini-3.5-flash-lite' }, async (_url, init) => {
    sent = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{"reply": "half' }] } }] }), { status: 200 });
  });
  const out = await call({ system: 's', user: 'u', maxTokens: 6500, tool: { name: 't', description: 'd', schema: { type: 'object' } } as any });
  assert.ok(sent.generationConfig.maxOutputTokens >= 16000);
  assert.equal(out.toolInput, undefined);
  assert.equal(out.truncated, true);
});
