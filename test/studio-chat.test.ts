import assert from 'node:assert/strict';
import { it } from 'node:test';
import { studioPrompt, resolveStudioTurn, StudioTurn } from '../src/shared/testapp/studio-chat';
import { generateApp } from '../src/shared/testapp/generate';
import { shopCollection } from './fixtures/shop';

const bundle = generateApp(shopCollection(), { perRequest: true });
const input: StudioTurn = {
  mode: 'redesign', prompt: 'Use the collection to organize Home', current: null,
  templates: [{ id: 'shop', name: 'Shop', category: 'Retail', layout: 'shop', theme: { primary: '#112233' }, splash: { style: 'brand' }, tagline: 'Hello' }],
  layouts: [{ id: 'shop', sections: [{ id: 'welcome', type: 'greeting' }] }],
  history: [{ role: 'user', text: 'Use a light palette' }],
};

it('includes every documented response shape, action and conversation context without sample values', () => {
  const ctx = JSON.parse(studioPrompt(bundle, input).user);
  assert.equal(ctx.endpoints.length, bundle.model.endpoints.length);
  assert.deepEqual(ctx.endpoints.map((e: any) => e.responses.length), bundle.model.endpoints.map(e => e.examples.length));
  assert.deepEqual(ctx.history, input.history);
  assert.ok(!JSON.stringify(ctx).includes('user1@example.com'));
});

it('applies the selected template with an endpoint-bound home and produces changes', () => {
  const endpoint = bundle.model.endpoints.find(e => e.method === 'GET')!;
  const action = Object.values(bundle.schema.actions).find(a => a.endpoint === endpoint.key)!;
  const home = [{ id: 'items', type: 'list', action: action.id }];
  const result = resolveStudioTurn({ reply: 'I added the list.', templateId: 'shop', patch: { home } }, input, bundle);
  assert.equal(result.customization?.theme?.primary, '#112233');
  assert.deepEqual(result.customization?.home, home);
  assert.ok(result.changes.length);
});

it('supports conversational replies without saving, and rejects unknown bindings and automatic writes', () => {
  assert.equal(resolveStudioTurn({ reply: 'Here is how Home works.' }, input, bundle).customization, null);
  assert.throws(() => resolveStudioTurn({ reply: 'Done', templateId: 'unknown' }, input, bundle), /template ID/);
  const endpoint = bundle.model.endpoints.find(e => e.method === 'POST')!;
  const action = Object.values(bundle.schema.actions).find(a => a.endpoint === endpoint.key)!;
  for (const id of ['made-up', action.id]) {
    assert.throws(() => resolveStudioTurn({ reply: 'Done', patch: { home: [{ id: 'bad', type: 'list', action: id }] } }, input, bundle), /Unknown action|write action/);
  }
});
