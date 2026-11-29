import test from 'node:test';
import assert from 'node:assert/strict';
import { prisma } from '../src/core/database/prisma';
import { testAppService } from '../src/modules/testapp/testapp.service';
import { shareService } from '../src/modules/testapp/share.service';
import { aiService, setAiProvider } from '../src/modules/testapp/ai.service';
import { generateApp } from '../src/shared/testapp/generate';
import { sha256 } from '../src/shared/testapp/util';
import { v1ToV2 } from '../src/shared/testapp/v2';
import type { Customization } from '../src/shared/testapp/design/customize';

const storeCollection = {
  info: { name: 'Store App', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
  item: [
    {
      name: 'Home',
      request: { method: 'GET', url: 'https://api.example.com/home', header: [{ key: 'Authorization', value: 'Bearer SECRET_TOKEN_123' }] },
      response: [
        {
          name: '200 OK',
          code: 200,
          body: JSON.stringify({
            data: {
              featuredProducts: [{ id: 1, name: 'Watch', price: 120, image: 'https://img.example.com/w.png' }],
              categories: [{ id: 2, title: 'Accessories' }],
            },
          }),
        },
      ],
    },
  ],
};

test('Persistence, Revision Concurrency, Idempotency, Sharing Isolation, and Mock AI V2 Integration', async () => {
  const bundle = generateApp(storeCollection, { perRequest: true, seed: 1 });
  const initialV1: Customization = {
    v: 1,
    dir: 'ltr',
    home: [
      {
        id: 'featured-products',
        type: 'grid',
        title: 'Featured Products',
        action: Object.keys(bundle.schema.actions)[0],
        dataPath: ['data', 'featuredProducts'],
        roles: { title: 'name', image: 'image', price: 'price' },
      },
    ],
  };

  let appRow: any = {
    id: 'app-1',
    name: 'Store App',
    workspaceId: 'ws-1',
    currentVersionId: 'ver-1',
    settings: { design: initialV1 },
    updatedAt: new Date('2026-11-29T10:00:00Z'),
  };
  const remixes: any[] = [];
  const shareToken = 'valid_share_token_1234567890';
  const shareRow: any = {
    id: 'share-1',
    testAppId: 'app-1',
    versionId: 'ver-1',
    tokenHash: sha256(shareToken),
    passwordHash: null,
    expiresAt: null,
    revokedAt: null,
    maxSessions: 25,
    requestQuota: 2000,
    requestCount: 0,
  };

  // Stub Prisma delegates for isolated integration verification
  const origTestAppFindUnique = prisma.testApp.findUnique;
  const origTestAppUpdateMany = prisma.testApp.updateMany;
  const origMemberFindUnique = prisma.workspaceMember.findUnique;
  const origMemberFindFirst = prisma.workspaceMember.findFirst;
  const origVersionFindFirst = prisma.testAppVersion.findFirst;
  const origVersionFindUnique = prisma.testAppVersion.findUnique;
  const origShareFindUnique = prisma.testAppShare.findUnique;
  const origRemixCount = prisma.testAppRemix.count;
  const origRemixCreate = prisma.testAppRemix.create;
  const origRemixFindFirst = prisma.testAppRemix.findFirst;
  const origAiUsageFind = prisma.testAppAiUsage.findUnique;
  const origAiUsageUpsert = prisma.testAppAiUsage.upsert;
  const origAiUserUsageFind = prisma.testAppAiUserUsage.findUnique;
  const origExecuteRaw = prisma.$executeRaw;

  (prisma.testApp as any).findUnique = async ({ where }: any) => (where.id === 'app-1' ? structuredClone(appRow) : null);
  (prisma.testApp as any).updateMany = async ({ where, data }: any) => {
    if (where.id !== appRow.id || String(where.updatedAt) !== String(appRow.updatedAt)) return { count: 0 };
    appRow = { ...appRow, settings: structuredClone(data.settings), updatedAt: new Date(appRow.updatedAt.getTime() + 1000) };
    return { count: 1 };
  };
  (prisma.workspaceMember as any).findUnique = async () => ({ id: 'mem-1', userId: 'user-1', workspaceId: 'ws-1', role: 'owner' });
  (prisma.workspaceMember as any).findFirst = async () => ({ id: 'mem-1', userId: 'user-1', workspaceId: 'ws-1', role: 'owner' });
  (prisma.testAppVersion as any).findFirst = async () => ({ id: 'ver-1', testAppId: 'app-1', ...bundle });
  (prisma.testAppVersion as any).findUnique = async () => ({ id: 'ver-1', testAppId: 'app-1', ...bundle });
  (prisma.testAppShare as any).findUnique = async ({ where }: any) => (where.tokenHash === shareRow.tokenHash ? shareRow : null);
  (prisma.testAppRemix as any).count = async () => remixes.length;
  (prisma.testAppRemix as any).create = async ({ data }: any) => {
    const r = { id: `remix-${remixes.length + 1}`, ...data, createdAt: new Date() };
    remixes.push(r);
    return r;
  };
  (prisma.testAppRemix as any).findFirst = async ({ where }: any) => remixes.find((r) => r.id === where.id) || null;
  (prisma.testAppAiUsage as any).findUnique = async () => ({ tokens: 0 });
  (prisma.testAppAiUsage as any).upsert = async () => ({});
  (prisma.testAppAiUserUsage as any).findUnique = async () => ({ tokens: 0 });
  (prisma as any).$executeRaw = async () => 1;

  try {
    // 1. Non-mutating V2 read on V1 app does not overwrite stored V1 design
    const read1 = await testAppService.readDesignV2('user-1', 'app-1');
    assert.equal(read1.sourceVersion, 'v1');
    assert.equal(appRow.settings.design.v, 1);

    // 2. Apply V2 command batch with expectedRevision & requestId idempotency
    const cmd = [{ type: 'updateComponent' as const, screenId: 'home', componentId: 'featured-products.title', patch: { props: { text: 'Manual Title' } } }];
    const applied1 = await testAppService.applyV2Commands('user-1', 'app-1', { commands: cmd, expectedRevision: 0, requestId: 'req-1' });
    assert.equal(applied1.definition.revision, 1);
    assert.deepEqual(appRow.settings.previousV1, initialV1);

    // Same requestId + same payload returns idempotent result without incrementing revision
    const idempotent = await testAppService.applyV2Commands('user-1', 'app-1', { commands: cmd, expectedRevision: 0, requestId: 'req-1' });
    assert.equal(idempotent.definition.revision, 1);

    // Same requestId + different payload must reject with Conflict
    await assert.rejects(
      () =>
        testAppService.applyV2Commands('user-1', 'app-1', {
          commands: [{ type: 'updateComponent', screenId: 'home', componentId: 'featured-products.title', patch: { props: { text: 'Different' } } }],
          expectedRevision: 0,
          requestId: 'req-1',
        }),
      /different command payload/i
    );

    // PUT /:id/design cannot bypass V2 revision protection
    const staleV2 = v1ToV2(initialV1, { revision: 0 });
    await assert.rejects(() => testAppService.saveDesign('user-1', 'app-1', staleV2), /Stale V2 revision/i);

    // 3. Public share link returns V2 design without private credentials
    const shared = await shareService.schema(shareToken);
    assert.equal((shared.customization as any).v, 2);
    assert.ok(!JSON.stringify(shared).includes('SECRET_TOKEN_123'));

    // 4. Visitor publishes V2 remix without affecting owner's saved design
    const visitorV2 = structuredClone(applied1.definition);
    visitorV2.screens[0].title = 'Visitor Remix';
    const published = await shareService.publishRemix(shareToken, undefined, { name: 'Visitor V2', customization: visitorV2 });
    assert.ok(published.id);
    const sharedRemix = await shareService.schema(shareToken, undefined, published.id);
    assert.equal((sharedRemix.customization as any).screens[0].title, 'Visitor Remix');
    assert.equal(appRow.settings.design.screens[0].title, 'Home');

    // 5. Mock AI provider proposes V2 command batch, preserving permissions and redaction
    let seenPrompt = '';
    setAiProvider(async (args) => {
      seenPrompt = args.user;
      return {
        text: '',
        toolInput: {
          reply: 'Updated title via AI',
          commands: [{ type: 'updateComponent', screenId: 'home', componentId: 'featured-products.title', patch: { props: { text: 'AI Title' } } }],
        },
        inputTokens: 10,
        outputTokens: 10,
      };
    });

    const aiOut = await aiService.studioV2Turn('user-1', 'app-1', {
      mode: 'text',
      prompt: 'Rename title to AI Title',
      current: appRow.settings.design,
      expectedRevision: 1,
      screenId: 'home',
      componentId: 'featured-products.title',
    });
    assert.equal(aiOut.definition?.revision, 2);
    assert.equal(aiOut.requiresApproval, false);
    assert.ok(!seenPrompt.includes('SECRET_TOKEN_123'));
  } finally {
    setAiProvider(null);
    (prisma.testApp as any).findUnique = origTestAppFindUnique;
    (prisma.testApp as any).updateMany = origTestAppUpdateMany;
    (prisma.workspaceMember as any).findUnique = origMemberFindUnique;
    (prisma.workspaceMember as any).findFirst = origMemberFindFirst;
    (prisma.testAppVersion as any).findFirst = origVersionFindFirst;
    (prisma.testAppVersion as any).findUnique = origVersionFindUnique;
    (prisma.testAppShare as any).findUnique = origShareFindUnique;
    (prisma.testAppRemix as any).count = origRemixCount;
    (prisma.testAppRemix as any).create = origRemixCreate;
    (prisma.testAppRemix as any).findFirst = origRemixFindFirst;
    (prisma.testAppAiUsage as any).findUnique = origAiUsageFind;
    (prisma.testAppAiUsage as any).upsert = origAiUsageUpsert;
    (prisma.testAppAiUserUsage as any).findUnique = origAiUserUsageFind;
    (prisma as any).$executeRaw = origExecuteRaw;
  }
});
