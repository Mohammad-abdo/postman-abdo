import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  V2_LIMITS,
  analyzeChangeImpact,
  appDefinitionV2Schema,
  applyCommandBatch,
  readAppDefinition,
  resolveStudioV2Turn,
  lintDefinition,
  appDefinitionV2Schema,
  contrastRatio,
  v1ToV2,
} from '../src/shared/testapp/v2';
import type { Customization } from '../src/shared/testapp/design/customize';

const sampleV1Shop: Customization = {
  v: 1,
  dir: 'rtl',
  theme: { mode: 'light', primary: '#1E40AF', font: 'Cairo' },
  brand: { name: 'متجر التجربة', tagline: 'تسوق بسهولة' },
  home: [
    {
      id: 'featured-products',
      type: 'grid',
      title: 'المنتجات المميزة',
      action: 'getHome',
      dataPath: ['data', 'featuredProducts'],
      roles: { title: 'name', image: 'image', price: 'price' },
      card: 'product',
      columns: 2,
    },
    {
      id: 'store-faq',
      type: 'faq',
      title: 'الأسئلة الشائعة',
      qa: [{ q: 'متى يصل الطلب؟', a: 'خلال 48 ساعة.' }],
    },
  ],
  tabs: [{ id: 'tab-home', label: 'الرئيسية', icon: 'home', screen: 'home' }],
};

test('V1 -> V2 migration preserves theme, RTL, dataSources, repeated card children, and LegacySection', () => {
  const v2 = v1ToV2(sampleV1Shop, { sourceVersionId: 'ver-1' });
  assert.equal(v2.v, 2);
  assert.equal(v2.theme.direction, 'rtl');
  assert.equal(v2.theme.primary, '#1E40AF');
  assert.equal(v2.brand?.name, 'متجر التجربة');
  assert.equal(v2.screens.length, 1);
  assert.ok(v2.dataSources['ds.featured-products']);
  assert.equal(v2.dataSources['ds.featured-products'].actionId, 'getHome');
  assert.deepEqual(v2.dataSources['ds.featured-products'].path, ['data', 'featuredProducts']);

  const children = v2.screens[0].root.children || [];
  assert.equal(children.length, 2);
  assert.equal(children[0].id, 'featured-products');
  assert.equal(children[0].type, 'Container');
  assert.equal(children[1].id, 'store-faq');
  assert.equal(children[1].type, 'LegacySection');
});

test('readAppDefinition handles null, V1, and V2 without mutating input', () => {
  const emptyRes = readAppDefinition(null);
  assert.equal(emptyRes.ok, true);
  if (emptyRes.ok) {
    assert.equal(emptyRes.sourceVersion, 'empty');
    assert.equal(emptyRes.definition.v, 2);
  }

  const v1Res = readAppDefinition(sampleV1Shop);
  assert.equal(v1Res.ok, true);
  if (v1Res.ok) {
    assert.equal(v1Res.sourceVersion, 'v1');
    const v2Res = readAppDefinition(v1Res.definition);
    assert.equal(v2Res.ok, true);
    if (v2Res.ok) assert.equal(v2Res.sourceVersion, 'v2');
  }
});

test('Vertical Slice: edit repeated card title, preserve siblings, detect revision conflict, and undo', () => {
  const initial = v1ToV2(sampleV1Shop, { sourceVersionId: 'ver-1', revision: 3 });

  const editRes = applyCommandBatch(
    initial,
    [
      {
        type: 'updateComponent',
        screenId: 'home',
        componentId: 'featured-products.title',
        patch: { props: { text: 'اسم المنتج المحدث' } },
      },
    ],
    { expectedRevision: 3 }
  );

  assert.equal(editRes.ok, true);
  if (!editRes.ok) return;

  assert.equal(editRes.definition.revision, 4);
  const repeater = editRes.definition.screens[0].root.children?.[0].children?.find(
    (c) => c.id === 'featured-products.repeater'
  );
  const card = repeater?.children?.[0];
  const titleNode = card?.children?.find((c) => c.id === 'featured-products.title');
  const imageNode = card?.children?.find((c) => c.id === 'featured-products.image');
  const priceNode = card?.children?.find((c) => c.id === 'featured-products.price');

  assert.equal(titleNode?.props?.text, 'اسم المنتج المحدث');
  assert.deepEqual(imageNode?.bindings?.src, { scope: 'item', path: ['image'] });
  assert.deepEqual(priceNode?.bindings?.text, { scope: 'item', path: ['price'], transform: 'currency' });

  // Stale revision must be rejected
  const staleRes = applyCommandBatch(
    editRes.definition,
    [
      {
        type: 'updateComponent',
        screenId: 'home',
        componentId: 'featured-products.title',
        patch: { props: { text: 'تعديل متعارض' } },
      },
    ],
    { expectedRevision: 3 }
  );
  assert.equal(staleRes.ok, false);
  if (!staleRes.ok) assert.equal(staleRes.code, 'REVISION_CONFLICT');

  // Undo restores original title
  const undoRes = applyCommandBatch(editRes.definition, editRes.inverseBatch, { expectedRevision: 4 });
  assert.equal(undoRes.ok, true);
  if (!undoRes.ok) return;
  const restoredCard = undoRes.definition.screens[0].root.children?.[0].children?.find(
    (c) => c.id === 'featured-products.repeater'
  )?.children?.[0];
  const restoredTitle = restoredCard?.children?.find((c) => c.id === 'featured-products.title');
  assert.equal(restoredTitle?.props?.text, 'المنتجات المميزة');
});

test('Command Engine rejects atomic batch on invalid command, cycle move, or registry violation', () => {
  const initial = v1ToV2(sampleV1Shop);

  // Moving a parent into its own descendant must fail
  const cycleRes = applyCommandBatch(initial, [
    {
      type: 'moveComponent',
      screenId: 'home',
      componentId: 'featured-products',
      targetParentId: 'featured-products.card',
    },
  ]);
  assert.equal(cycleRes.ok, false);

  // Adding a child to a Text component violates registry allowsChildren=false
  const childInTextRes = applyCommandBatch(initial, [
    {
      type: 'updateComponent',
      screenId: 'home',
      componentId: 'featured-products.title',
      patch: { props: { text: 'OK' } },
    },
    {
      type: 'addComponent',
      screenId: 'home',
      parentId: 'featured-products.title',
      component: { id: 'bad-child', type: 'Text', props: { text: 'Nested' } },
    },
  ]);
  assert.equal(childInTextRes.ok, false);
  if (!childInTextRes.ok) assert.equal(childInTextRes.code, 'VALIDATION_FAILED');
});

test('Schema enforces tree depth limit', () => {
  let leaf: any = { id: 'leaf', type: 'Text', props: { text: 'Deep' } };
  for (let i = 0; i < V2_LIMITS.maxTreeDepth + 2; i++) {
    leaf = { id: `c-${i}`, type: 'Container', children: [leaf] };
  }
  const deepDef = {
    v: 2,
    entryScreen: 'home',
    screens: [{ id: 'home', title: 'Home', kind: 'home', params: {}, root: leaf }],
  };
  const parsed = appDefinitionV2Schema.safeParse(deepDef);
  assert.equal(parsed.success, false);
});

test('Cross-runtime contract fixture produces expected revision, title, and added button', () => {
  const fixturePath = path.resolve(__dirname, 'fixtures/v2-contract.json');
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const migrated = v1ToV2(fixture.v1Sample, { revision: 1 });
  const res = applyCommandBatch(migrated, fixture.commands, { expectedRevision: 1 });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(res.definition.revision, fixture.expectedRevisionAfter);
  const card = res.definition.screens[0].root.children?.[0].children?.find((c) => c.id === 'featured-products.repeater')?.children?.[0];
  assert.equal(card?.children?.find((c) => c.id === 'featured-products.title')?.props?.text, fixture.expectedTitleText);
  assert.ok(card?.children?.find((c) => c.id === fixture.expectedAddedButtonId));
});

test('Migration compatibility: deterministic idempotency, multi-screen, CSS, showIf, login, and multiple arrays', () => {
  const richV1: Customization = {
    v: 1,
    dir: 'rtl',
    css: '.na-phone { letter-spacing: 0.2px; }',
    login: { title: 'تسجيل الدخول', style: 'split', guest: true },
    home: [
      { id: 'featured', type: 'grid', title: 'المميزة', action: 'getHome', dataPath: ['data', 'featuredProducts'], roles: { title: 'name' } },
      { id: 'cats', type: 'chips', title: 'التصنيفات', action: 'getHome', dataPath: ['data', 'categories'], roles: { title: 'title' }, showIf: { field: 'count', op: 'gt', value: '0' } },
      { id: 'map-sec', type: 'map', title: 'الفروع', action: 'getBranches' },
    ],
    pages: [
      { id: 'orders', title: 'الطلبات', icon: 'receipt_long', sections: [{ id: 'orders-list', type: 'list', title: 'طلباتي', action: 'getOrders', visibility: 'signedIn' }] },
    ],
  };

  const run1 = v1ToV2(richV1, { sourceVersionId: 'cv-1' });
  const run2 = v1ToV2(richV1, { sourceVersionId: 'cv-1' });
  assert.deepEqual(run1, run2);
  assert.equal(run1.screens.length, 2);
  assert.equal(run1.css, '.na-phone { letter-spacing: 0.2px; }');
  assert.equal(run1.login?.title, 'تسجيل الدخول');
  assert.deepEqual(run1.dataSources['ds.featured'].path, ['data', 'featuredProducts']);
  assert.deepEqual(run1.dataSources['ds.cats'].path, ['data', 'categories']);
  assert.equal(run1.screens[0].root.children?.[2].type, 'LegacySection');
});

test('Change Impact Analyzer & AI V2 bridge enforce permissions and approval on destructive/out-of-scope edits', () => {
  const base = v1ToV2(sampleV1Shop, { revision: 1 });

  // Review mode never mutates
  const reviewTurn = resolveStudioV2Turn(
    { reply: 'Looks good', commands: [{ type: 'updateComponent', screenId: 'home', componentId: 'featured-products.title', patch: { props: { text: 'Hack' } } }] },
    { mode: 'review', prompt: 'Review this', current: base, screenId: 'home' }
  );
  assert.equal(reviewTurn.definition, null);

  // Text mode blocks layout changes
  assert.throws(() =>
    resolveStudioV2Turn(
      { reply: 'Changed layout', commands: [{ type: 'updateComponent', screenId: 'home', componentId: 'featured-products.title', patch: { layout: { direction: 'row' } } }] },
      { mode: 'text', prompt: 'Change text', current: base, screenId: 'home', componentId: 'featured-products.title' }
    )
  );

  // Removing a component triggers requiresApproval via analyzeChangeImpact
  const destructiveTurn = resolveStudioV2Turn(
    { reply: 'Removed card', commands: [{ type: 'removeComponent', screenId: 'home', componentId: 'featured-products.card' }] },
    { mode: 'edit', prompt: 'Remove card', current: base, expectedRevision: 1, screenId: 'home' }
  );
  assert.equal(destructiveTurn.requiresApproval, true);
  assert.equal(destructiveTurn.definition, null);
  assert.ok(destructiveTurn.impact?.destructive);
});

test('Redesign applies a destructive batch directly and returns the inverse so nothing is lost', () => {
  const base = v1ToV2(sampleV1Shop, { revision: 1 });
  const turn = resolveStudioV2Turn(
    { reply: 'Rebuilt', commands: [{ type: 'removeComponent', screenId: 'home', componentId: 'featured-products.card' }] },
    { mode: 'redesign', prompt: 'Redesign', current: base, expectedRevision: 1, screenId: 'home' }
  );
  assert.equal(turn.requiresApproval, false);
  assert.ok(turn.definition);
  assert.ok(turn.inverseBatch.length > 0);
  assert.ok(turn.changes.length > 0);
});

test('Visual lint flags contrast, tiny text, tap targets, wide fixed widths and unbound repeaters', () => {
  const base = JSON.parse(JSON.stringify(v1ToV2(sampleV1Shop, { revision: 1 })));
  base.theme.background = '#ffffff';
  base.screens[0].root.children = [
    { id: 'low', type: 'Text', props: { text: 'x' }, style: { color: '#cccccc', fontSize: 9 } },
    { id: 'btn', type: 'Button', props: { label: 'Go' }, layout: { height: 30, width: 420 } },
    { id: 'rep', type: 'Repeater', props: {} },
    { id: 'rep2', type: 'Repeater', props: { source: 'ds.featured-products' } },
    { id: 'rep3', type: 'Repeater', props: { source: 'ghost' } },
  ];
  const rules = lintDefinition(base).map((i) => `${i.componentId}:${i.rule}`);
  for (const expected of ['low:contrast', 'low:tiny-text', 'btn:tap-target', 'btn:overflow', 'rep:unbound-repeater', 'rep3:unbound-repeater']) assert.ok(rules.includes(expected), expected);
  assert.ok(!rules.includes('rep2:unbound-repeater'));
  assert.ok(!rules.some((r) => r.endsWith(':empty-state')));
  assert.ok((contrastRatio('#000000', '#ffffff') ?? 0) > 20);
});

test('Definition rejects workflows with broken step links and components that run unknown workflows', () => {
  const base = JSON.parse(JSON.stringify(v1ToV2(sampleV1Shop, { revision: 1 })));
  base.workflows = { w: { trigger: 'manual', steps: [{ id: 'a', kind: 'toast', config: {}, onSuccess: 'missing' }] } };
  assert.equal(appDefinitionV2Schema.safeParse(base).success, false);
  base.workflows = { w: { trigger: 'manual', steps: [{ id: 'a', kind: 'toast', config: {} }] } };
  assert.equal(appDefinitionV2Schema.safeParse(base).success, true);
  base.screens[0].root.actions = { onPress: [{ type: 'workflow', workflowId: 'nope' }] };
  assert.equal(appDefinitionV2Schema.safeParse(base).success, false);
  base.screens[0].root.actions = { onPress: [{ type: 'workflow', workflowId: 'w' }] };
  assert.equal(appDefinitionV2Schema.safeParse(base).success, true);
});

test('New components validate, reusable components round-trip with Undo, and broken or cyclic Instances are rejected', () => {
  const base = v1ToV2(sampleV1Shop, { revision: 1 });
  const add = applyCommandBatch(base, [
    { type: 'addComponent', screenId: 'home', parentId: base.screens[0].root.id, component: { id: 'inp', type: 'Input', props: { stateKey: 'email', label: 'Email' } } },
    { type: 'addComponent', screenId: 'home', parentId: base.screens[0].root.id, component: { id: 'bdg', type: 'Badge', props: { text: 'New' } } },
    { type: 'addComponent', screenId: 'home', parentId: base.screens[0].root.id, component: { id: 'div', type: 'Divider' } },
  ]);
  assert.ok(add.ok, add.ok ? '' : add.error);
  if (!add.ok) return;
  const def = applyCommandBatch(add.definition, [{ type: 'defineReusable', screenId: 'home', reusableId: 'badge-card', name: 'Badge card', componentId: 'bdg' }]);
  assert.ok(def.ok);
  if (!def.ok) return;
  assert.equal(def.definition.reusableComponents['badge-card'].root.id, 'bdg');
  const inst = applyCommandBatch(def.definition, [{ type: 'addComponent', screenId: 'home', parentId: base.screens[0].root.id, component: { id: 'inst1', type: 'Instance', props: { ref: 'badge-card' } } }]);
  assert.ok(inst.ok);
  if (!inst.ok) return;
  // a reusable component that is still used cannot be removed
  assert.equal(applyCommandBatch(inst.definition, [{ type: 'removeReusable', screenId: 'home', reusableId: 'badge-card' }]).ok, false);
  // an unknown reference is rejected
  assert.equal(applyCommandBatch(add.definition, [{ type: 'addComponent', screenId: 'home', parentId: base.screens[0].root.id, component: { id: 'bad', type: 'Instance', props: { ref: 'nope' } } }]).ok, false);
  // Undo of defineReusable removes it again
  const undone = applyCommandBatch(def.definition, def.inverseBatch);
  assert.ok(undone.ok);
  if (undone.ok) assert.equal(Object.keys(undone.definition.reusableComponents).length, 0);
  // a cycle is rejected by the schema
  const cyc = JSON.parse(JSON.stringify(def.definition));
  cyc.reusableComponents['badge-card'].root = { id: 'wrap', type: 'Container', children: [{ id: 'self', type: 'Instance', props: { ref: 'badge-card' } }] };
  assert.equal(appDefinitionV2Schema.safeParse(cyc).success, false);
});

test('Layout min/max sizes, line height and the refresh action validate; refresh must target a real data source', () => {
  const base = JSON.parse(JSON.stringify(v1ToV2(sampleV1Shop, { revision: 1 })));
  const root = base.screens[0].root;
  root.layout = { ...(root.layout || {}), minWidth: 120, maxWidth: 340, maxHeight: 600 };
  root.style = { ...(root.style || {}), lineHeight: 1.5 };
  assert.equal(appDefinitionV2Schema.safeParse(base).success, true);
  root.style.lineHeight = 9;
  assert.equal(appDefinitionV2Schema.safeParse(base).success, false);
  root.style.lineHeight = 1.5;
  root.actions = { onPress: [{ type: 'refresh', target: 'ds.featured-products' }] };
  assert.equal(appDefinitionV2Schema.safeParse(base).success, true);
  root.actions = { onPress: [{ type: 'refresh', target: 'ghost' }] };
  assert.equal(appDefinitionV2Schema.safeParse(base).success, false);
  root.actions = { onPress: [{ type: 'refresh' }] };
  assert.equal(appDefinitionV2Schema.safeParse(base).success, true);
});
