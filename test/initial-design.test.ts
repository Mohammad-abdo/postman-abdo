import assert from 'node:assert/strict';
import { it } from 'node:test';
import { aiService } from '../src/modules/testapp/ai.service';
import { apiKeysService } from '../src/modules/account/apikeys.service';
import { prisma } from '../src/core/database/prisma';
import { env } from '../src/config/env';
import { generateApp } from '../src/shared/testapp/generate';
import { shopCollection } from './fixtures/shop';

const bundle = generateApp(shopCollection(), { perRequest: true });
const design = () => aiService.initialDesign('workspace', 'owner', bundle, 'Shop');

it('uses a collection-based Gemini design and falls back for an invalid answer or unavailable provider', async (t) => {
  t.mock.method(apiKeysService, 'pick', async () => ({ id: 'id', key: 'fixture-key', provider: 'gemini', model: 'fixture-model', label: 'Test', baseUrl: null }));
  t.mock.method(apiKeysService, 'record', async () => {});
  t.mock.method(apiKeysService, 'fail', async () => {});
  const executeRaw = prisma.$executeRaw;
  prisma.$executeRaw = (async () => 1) as typeof executeRaw;
  t.after(() => { prisma.$executeRaw = executeRaw; });
  const response = { style: 'minimal', primary: '#112233', accent: '#223344', tagline: 'Shop essentials' };
  const fetchMock = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const text = body.contents[0].parts[0].text;
    assert.ok(text.includes(bundle.model.endpoints[0].name));
    assert.ok(!text.includes('user1@example.com'));
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(response) }] } }] });
  });
  assert.deepEqual(await design(), { v: 1, theme: { style: 'minimal', primary: '#112233', accent: '#223344' }, brand: { tagline: 'Shop essentials' } });
  response.primary = 'invalid';
  assert.equal(await design(), null);
  fetchMock.mock.mockImplementation(async () => new Response(null, { status: 429 }));
  assert.equal(await design(), null);
});

it('uses standard generation without any external request when no key is available', async (t) => {
  const enabled = env.ai.enabled;
  env.ai.enabled = false;
  t.after(() => { env.ai.enabled = enabled; });
  t.mock.method(apiKeysService, 'pick', async () => null);
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected request'); });
  assert.equal(await design(), null);
  assert.equal(fetchMock.mock.callCount(), 0);
});
