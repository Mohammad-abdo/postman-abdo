import assert from 'node:assert/strict';
import { it } from 'node:test';
import { testAppService } from '../src/modules/testapp/testapp.service';
import { shareService } from '../src/modules/testapp/share.service';
import { prisma } from '../src/core/database/prisma';
import { applyComponentCommands, migrateDesign } from '../src/shared/testapp/design/component-commands';
import { customizationSchema, Customization } from '../src/shared/testapp/design/customize';
import { resolveStudioTurn } from '../src/shared/testapp/studio-chat';
import { generateApp } from '../src/shared/testapp/generate';
import { shopCollection } from './fixtures/shop';

const bundle = generateApp(shopCollection(), { perRequest: true });
const current: Customization = { v: 1, home: [{ id: 'products', type: 'grid', roles: { image: 'photo', price: 'total' } }] };
const command = { type: 'setCardTitle' as const, screen: 'home', section: 'products', text: '\u0645\u0646\u062a\u062c' };
const target = { screen: command.screen, section: command.section };

it('rejects a failed batch atomically, enforces resource limits and migrates without side effects', () => {
  const before = structuredClone(current);
  const invalid = { ...command, section: 'absent' };
  assert.throws(() => applyComponentCommands({ current, commands: [command, invalid] }, bundle.schema.design!));
  assert.deepEqual(current, before);
  assert.deepEqual(migrateDesign(null), { v: 2, components: { cards: [] } });
  let root: unknown = { id: 'title', type: 'Text' };
  for (let i = 0; i < 5; i++) root = { type: 'Container', id: 'node' + i, children: [root] };
  assert.equal(customizationSchema.safeParse({ v: 2, components: { cards: [{ ...target, root }] } }).success, false);
});

it('manual and AI commands yield the same shareable definition, reject stale saves, and restore V1', async t => {
  const state = { id: 'app', workspaceId: 'workspace', currentVersionId: 'version', settings: { design: current }, updatedAt: new Date() };
  // Prisma delegates are proxies whose methods have no own property descriptors.
  const stub = (delegate: any, name: string, fn: Function) => {
    const previous = delegate[name];
    delegate[name] = fn;
    t.after(() => { delegate[name] = previous; });
  };
  stub(prisma.testApp, 'findUnique', async () => structuredClone(state));
  stub(prisma.workspaceMember, 'findUnique', async () => ({ role: 'admin' }));
  stub(prisma.testAppVersion, 'findFirst', async () => bundle);
  stub(prisma.testAppVersion, 'findUnique', async () => bundle);
  t.mock.method(shareService, 'resolve', async () => ({ versionId: 'version', testAppId: 'app' }));
  stub(prisma.testApp, 'updateMany', async ({ where, data }: any) => {
    assert.deepEqual(where.settings.equals, state.settings);
    state.settings = JSON.parse(JSON.stringify(data.settings));
    return { count: 1 };
  });
  const manual = await testAppService.componentCommands('owner', 'app', { current, commands: [command] });
  const input = { current, mode: 'text' as const, prompt: 'Rename title', history: [], templates: [], layouts: [], target };
  const ai = resolveStudioTurn({ reply: 'Done', cardTitle: command.text }, input, bundle);
  assert.deepEqual(ai.customization, manual.customization);
  assert.deepEqual(manual.customization.home, current.home);
  assert.throws(() => resolveStudioTurn({ reply: 'Done', patch: { home: [] } }, input, bundle));
  await testAppService.saveDesign('owner', 'app', manual.customization, current);
  assert.deepEqual((state.settings as any).previousV1, current);
  assert.deepEqual((await shareService.schema('share')).customization, manual.customization);
  await assert.rejects(testAppService.saveDesign('owner', 'app', current, current), /changed/);
  await testAppService.saveDesign('owner', 'app', current, manual.customization);
  assert.deepEqual((await shareService.schema('share')).customization, current);
});

it('opens a card-components design (v:2 without screens) as a full V2 definition and keeps the edited card title', async () => {
  const { readAppDefinition } = await import('../src/shared/testapp/v2');
  const raw = {
    v: 2,
    home: [{ id: 'featured', type: 'grid', title: 'Featured', action: 'getHome', dataPath: ['data', 'featuredProducts'], roles: { title: 'name', image: 'image', price: 'price' } }],
    components: { cards: [{ screen: 'home', section: 'featured', root: { id: 'card', type: 'Container', children: [{ id: 'title', type: 'Text', slot: 'title', props: { text: command.text } }] } }] },
  };
  const read = readAppDefinition(raw);
  assert.ok(read.ok, read.ok ? '' : read.error);
  if (!read.ok) return;
  const find = (n: any, id: string): any => (n.id === id ? n : (n.children || []).map((c: any) => find(c, id)).find(Boolean));
  const title = find(read.definition.screens.find((s) => s.id === 'home')!.root, 'featured.title');
  assert.equal(title?.props?.text, command.text);
  assert.equal(title?.bindings?.text, undefined);
});
