import test from 'node:test';
import assert from 'node:assert/strict';
import { generateApp } from '../src/shared/testapp/generate';
import { buildApiCatalog, buildApplicationBlueprintV2 } from '../src/shared/testapp/v2';

const arabicShopCollection = {
  info: {
    name: 'متجر إلكتروني',
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  item: [
    {
      name: 'Products',
      item: [
        {
          name: 'Get Home',
          request: { method: 'GET', url: 'https://api.example.com/home' },
          response: [
            {
              name: '200 OK',
              code: 200,
              body: JSON.stringify({
                data: {
                  featuredProducts: [{ id: 1, name: 'ساعة', price: 250, image: 'https://img.example.com/1.png', status: 2 }],
                  categories: [{ id: 10, title: 'إلكترونيات' }],
                },
              }),
            },
          ],
        },
        {
          name: 'Create Order',
          request: { method: 'POST', url: 'https://api.example.com/orders' },
          response: [{ name: '201', code: 201, body: JSON.stringify({ id: 99, status: 1 }) }],
        },
      ],
    },
  ],
};

test('API Intelligence Catalog extracts multiple array paths, write flags, and unanalyzed relation status', () => {
  const bundle = generateApp(arabicShopCollection, { perRequest: true, seed: 1 });
  const catalog = buildApiCatalog(bundle);

  assert.equal(catalog.relationStatus, 'unanalyzed');
  const homeEp = catalog.endpoints.find((e) => e.path === '/home');
  assert.ok(homeEp);
  assert.equal(homeEp.isWrite, false);
  assert.ok(homeEp.arrayPaths.some((p) => p.join('.') === 'data.featuredProducts'));
  assert.ok(homeEp.arrayPaths.some((p) => p.join('.') === 'data.categories'));

  const orderEp = catalog.endpoints.find((e) => e.path === '/orders');
  assert.ok(orderEp);
  assert.equal(orderEp.isWrite, true);
});

test('Design Intelligence Blueprint V2 detects Arabic RTL, pattern, and unresolved capabilities without V1 sections', () => {
  const bundle = generateApp(arabicShopCollection, { perRequest: true, seed: 1 });
  const catalog = buildApiCatalog(bundle);
  const blueprint = buildApplicationBlueprintV2(bundle, catalog);

  assert.equal(blueprint.language, 'ar');
  assert.equal(blueprint.direction, 'rtl');
  assert.ok(blueprint.screens.length >= 1);
  assert.equal(blueprint.screens[0].id, 'home');
  assert.ok(blueprint.unresolvedCapabilities.includes('endpoint-relations-unanalyzed'));
});

test('Catalog lists the item fields of every response array so the studio can offer real paths', () => {
  const catalog = buildApiCatalog(generateApp(arabicShopCollection, { perRequest: true, seed: 1 }));
  const home = catalog.endpoints.find((e) => e.path === '/home')!;
  const products = home.arrays.find((a) => a.path.join('.') === 'data.featuredProducts');
  const categories = home.arrays.find((a) => a.path.join('.') === 'data.categories');
  assert.ok(products && categories);
  assert.ok(products!.fields.length > 0);
  assert.ok(products!.fields.every((f) => typeof f.path === 'string' && ['image', 'text', 'number', 'boolean', 'other'].includes(f.kind)));
  // two different arrays of the same operation are described separately, never merged
  assert.notDeepEqual(products!.fields.map((f) => f.path), categories!.fields.map((f) => f.path));
});

test('Deterministic test provider drives the V2 AI path: text edit, destructive approval flag, review is read-only', async () => {
  const { deterministicStudioProvider, resolveStudioV2Turn, v1ToV2 } = await import('../src/shared/testapp/v2');
  const def = v1ToV2({ v: 1, home: [{ id: 'featured', type: 'grid', title: 'Featured', action: 'getHome', dataPath: ['data', 'featuredProducts'], roles: { title: 'name' } }] } as any, { revision: 1 });
  const ask = async (mode: string, request: string, componentId?: string) => {
    const out = await deterministicStudioProvider({ system: '', user: JSON.stringify({ mode, screenId: 'home', componentId, request, current: def }), maxTokens: 100, tool: { name: 'studio_v2_reply' } as any });
    return resolveStudioV2Turn(out.toolInput, { mode: mode as any, prompt: request, current: def, expectedRevision: 1, screenId: 'home', componentId });
  };
  const edit = await ask('text', 'Rename the title to "Hello"', 'featured.title');
  assert.equal(edit.requiresApproval, false);
  const title = JSON.stringify(edit.definition);
  assert.ok(title.includes('"Hello"'));
  assert.equal((await ask('review', 'Review this')).definition, null);
  const del = await ask('edit', 'delete this', 'featured.card');
  assert.equal(del.requiresApproval, true);
  const none = await ask('edit', 'make it sparkle', 'featured.title');
  assert.equal(none.definition, null);
});
