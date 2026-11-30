import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCommandBatch, appDefinitionV2Schema, resolveStudioV2Turn, v1ToV2, analyzeChangeImpact, commandBatchSchema } from '../src/shared/testapp/v2';
import { mintApprovalToken, verifyApprovalToken } from '../src/shared/testapp/v2/approval';
import type { Customization } from '../src/shared/testapp/design/customize';

const v1: Customization = {
  v: 1,
  theme: { primary: '#1E40AF', text: '#111827', background: '#F5F6F8' },
  brand: { name: 'Shop', tagline: 'Everything' },
  tabs: [
    { id: 'home', label: 'Shop', icon: 'home', screen: 'home' },
    { id: 'more', label: 'More', icon: 'menu', screen: 'more' },
  ],
  home: [{ id: 'txt', type: 'text', title: 'Hello', body: 'World' }],
  pages: [{ id: 'more', title: 'More', icon: 'menu', sections: [] }],
} as Customization;
const base = () => v1ToV2(v1, { revision: 3 });
const ok = (def: ReturnType<typeof base>, batch: unknown[]) => {
  const res = applyCommandBatch(def, batch, { expectedRevision: def.revision });
  assert.equal(res.ok, true, res.ok ? '' : res.error);
  return res as Extract<typeof res, { ok: true }>;
};
const fail = (def: ReturnType<typeof base>, batch: unknown[]) => {
  const res = applyCommandBatch(def, batch, { expectedRevision: def.revision });
  assert.equal(res.ok, false);
  return res as Extract<typeof res, { ok: false }>;
};

test('setTheme changes allowlisted settings, moves matching tokens, and Undo restores theme and tokens exactly', () => {
  const def = base();
  assert.equal(def.tokens['color.primary'], '#1E40AF');
  const res = ok(def, [{ type: 'setTheme', patch: { primary: '#7C3AED', font: 'Cairo', radius: 20 } }]);
  assert.equal(res.definition.theme.primary, '#7C3AED');
  assert.equal(res.definition.theme.font, 'Cairo');
  assert.equal(res.definition.tokens['color.primary'], '#7C3AED');
  assert.equal(res.definition.revision, 4);
  assert.match(res.changes.join(' '), /Theme primary: #1E40AF -> #7C3AED/);
  const undone = ok(res.definition, res.inverseBatch);
  assert.deepEqual(undone.definition.theme, def.theme);
  assert.deepEqual(undone.definition.tokens, def.tokens);
  assert.equal(undone.definition.theme.font, undefined);
});

test('setTheme null removes a setting; unknown keys, bad colors and out of range values are rejected with clear errors', () => {
  const def = base();
  const removed = ok(def, [{ type: 'setTheme', patch: { primary: null } }]);
  assert.equal(removed.definition.theme.primary, undefined);
  assert.match(fail(def, [{ type: 'setTheme', patch: { primary: 'purple' } }]).error, /./);
  assert.match(fail(def, [{ type: 'setTheme', patch: { radius: 999 } }]).error, /./);
  assert.match(fail(def, [{ type: 'setTheme', patch: { font: 'Comic Sans MS' } }]).error, /./);
  assert.equal(fail(def, [{ type: 'setTheme', patch: { css: 'body{display:none}' } }]).code, 'INVALID_BATCH');
  assert.equal(fail(def, [{ type: 'setTheme', patch: {} }]).code, 'INVALID_BATCH');
  assert.equal(fail(def, [{ type: 'setTheme', patch: { primary: '#000000' }, extra: 1 }]).code, 'INVALID_BATCH');
  // arbitrary JSON mutation of the definition is not possible through the command
  assert.equal(fail(def, [{ type: 'setTheme', patch: { __proto__: { x: 1 }, tokens: {} } }]).code, 'INVALID_BATCH');
});

test('setTheme refuses unreadable text/background combinations but Undo is never blocked by them', () => {
  const def = base();
  const bad = fail(def, [{ type: 'setTheme', patch: { text: '#F5F6F8' } }]);
  assert.match(bad.error, /contrast/);
  const fine = ok(def, [{ type: 'setTheme', patch: { text: '#000000', background: '#FFFFFF' } }]);
  assert.ok(fine.definition.theme.background === '#FFFFFF');
  // an already-unreadable stored theme can still be fixed or undone: only changes to text/background are checked
  const stored = { ...def, theme: { ...def.theme, text: '#F5F6F8' } };
  assert.equal(applyCommandBatch(stored, [{ type: 'setTheme', patch: { primary: '#0EA5E9' } }], { expectedRevision: stored.revision }).ok, true);
  assert.equal(applyCommandBatch(stored, [{ type: 'setTheme', patch: { text: '#000000' } }], { expectedRevision: stored.revision }).ok, true);
});

test('setBrand updates only brand fields (logo must be https) and Undo restores them', () => {
  const def = base();
  const res = ok(def, [{ type: 'setBrand', patch: { name: 'New Name', tagline: null } }]);
  assert.equal(res.definition.brand?.name, 'New Name');
  assert.equal(res.definition.brand?.tagline, undefined);
  assert.deepEqual(ok(res.definition, res.inverseBatch).definition.brand, def.brand);
  assert.match(fail(def, [{ type: 'setBrand', patch: { logo: 'http://insecure.example/x.png' } }]).error, /./);
  assert.match(fail(def, [{ type: 'setBrand', patch: { icon: '<script>' } }]).error, /./);
  assert.equal(fail(def, [{ type: 'setBrand', patch: { owner: 'x' } }]).code, 'INVALID_BATCH');
});

test('setTabs validates ids, screens and visibility; null resets; Undo restores the previous tabs', () => {
  const def = base();
  const tabs = [
    { id: 'home', label: 'Start', icon: 'home', screen: 'home' },
    { id: 'more', label: 'More', icon: 'menu', screen: 'more', hidden: true },
  ];
  const res = ok(def, [{ type: 'setTabs', tabs }]);
  assert.equal(res.definition.tabs?.[0].label, 'Start');
  assert.deepEqual(ok(res.definition, res.inverseBatch).definition.tabs, def.tabs);
  assert.match(fail(def, [{ type: 'setTabs', tabs: [tabs[0], { ...tabs[0] }] }]).error, /used twice/);
  assert.match(fail(def, [{ type: 'setTabs', tabs: [{ ...tabs[0], screen: 'ghost' }] }]).error, /does not exist/);
  assert.match(fail(def, [{ type: 'setTabs', tabs: tabs.map((t) => ({ ...t, hidden: true })) }]).error, /visible/);
  assert.equal(fail(def, [{ type: 'setTabs', tabs: [] }]).code, 'INVALID_BATCH');
  assert.equal(fail(def, [{ type: 'setTabs', tabs: Array.from({ length: 9 }, (_, i) => ({ id: `t${i}`, label: 'x', icon: 'home', screen: 'home' })) }]).code, 'INVALID_BATCH');
  const reset = ok(def, [{ type: 'setTabs', tabs: null }]);
  assert.equal(reset.definition.tabs, undefined);
  assert.deepEqual(ok(reset.definition, reset.inverseBatch).definition.tabs, def.tabs);
});

test('setAb changes settings only: range checked, nothing is started, Undo restores', () => {
  const def = base();
  assert.equal(def.ab, undefined);
  const res = ok(def, [{ type: 'setAb', patch: { name: 'hero-test', split: 40 } }]);
  assert.deepEqual(res.definition.ab, { name: 'hero-test', split: 40 });
  assert.match(res.changes.join(' '), /nothing is started/);
  assert.equal(ok(res.definition, res.inverseBatch).definition.ab, undefined);
  assert.match(fail(def, [{ type: 'setAb', patch: { split: 99 } }]).error, /./);
  assert.match(fail(def, [{ type: 'setAb', patch: { split: 2 } }]).error, /./);
  assert.equal(fail(def, [{ type: 'setAb', patch: { active: true } }]).code, 'INVALID_BATCH');
  assert.equal(fail(def, [{ type: 'setAb', patch: { published: true } }]).code, 'INVALID_BATCH');
});

test('related app-level and component changes apply atomically and one inverse batch undoes all of them', () => {
  const def = base();
  const res = ok(def, [
    { type: 'setTheme', patch: { primary: '#0EA5E9' } },
    { type: 'setBrand', patch: { name: 'Blue Shop' } },
    { type: 'updateComponent', screenId: 'home', componentId: 'txt', patch: { props: { text: 'Hi' } } },
  ]);
  const back = ok(res.definition, res.inverseBatch);
  assert.deepEqual(back.definition.theme, def.theme);
  assert.deepEqual(back.definition.brand, def.brand);
  assert.deepEqual(back.definition.tokens, def.tokens);
  // a failing command rolls back the earlier ones
  const before = structuredClone(def);
  const failed = fail(def, [{ type: 'setBrand', patch: { name: 'Half' } }, { type: 'updateComponent', screenId: 'home', componentId: 'missing', patch: { props: { text: 'x' } } }]);
  assert.equal(failed.code, 'COMMAND_FAILED');
  assert.deepEqual(def, before);
});

test('existing component commands still validate as before (backward compatible) and revision conflicts are still detected', () => {
  const def = base();
  assert.equal(commandBatchSchema.safeParse([{ type: 'removeComponent', screenId: 'home', componentId: 'txt' }]).success, true);
  assert.equal(applyCommandBatch(def, [{ type: 'setBrand', patch: { name: 'x' } }], { expectedRevision: 1 }).ok, false);
  assert.equal(appDefinitionV2Schema.safeParse(def).success, true);
});

test('AI turns: app-level commands always wait for approval, in every mode, and never apply directly', () => {
  const def = base();
  for (const mode of ['design', 'edit', 'redesign'] as const) {
    const turn = resolveStudioV2Turn(
      { reply: 'Recolored.', commands: [{ type: 'setTheme', patch: { primary: '#7C3AED' } }] },
      { mode, prompt: 'recolor', current: def, expectedRevision: def.revision, screenId: 'home' }
    );
    assert.equal(turn.requiresApproval, true, mode);
    assert.equal(turn.definition, null, mode);
    assert.ok(turn.impact?.appLevel);
    assert.match(turn.impact!.reasons.join(' '), /theme/i);
    assert.equal(turn.pendingCommands?.length, 1);
  }
  const ab = resolveStudioV2Turn({ reply: 'ab', commands: [{ type: 'setAb', patch: { split: 30 } }] }, { mode: 'edit', prompt: 'ab', current: def, expectedRevision: def.revision, screenId: 'home' });
  assert.equal(ab.requiresApproval, true);
  assert.match(ab.impact!.reasons.join(' '), /nothing is started or published/);
});

test('AI text and review modes cannot touch the app-level settings', () => {
  const def = base();
  assert.throws(() => resolveStudioV2Turn({ reply: 'x', commands: [{ type: 'setBrand', patch: { name: 'x' } }] }, { mode: 'text', prompt: 'x', current: def, screenId: 'home', componentId: 'txt' }), /Text mode/);
  const review = resolveStudioV2Turn({ reply: 'x', commands: [{ type: 'setBrand', patch: { name: 'x' } }] }, { mode: 'review', prompt: 'x', current: def, screenId: 'home' });
  assert.equal(review.definition, null);
  assert.equal(review.requiresApproval, false);
});

test('AI invalid app-level commands fail with a clear validation error and change nothing', () => {
  const def = base();
  assert.throws(() => resolveStudioV2Turn({ reply: 'x', commands: [{ type: 'setTheme', patch: { primary: 'not-a-color' } }] }, { mode: 'edit', prompt: 'x', current: def, expectedRevision: def.revision, screenId: 'home' }), /./);
  assert.throws(() => resolveStudioV2Turn({ reply: 'x', commands: [{ type: 'setTabs', tabs: [{ id: 'a', label: 'A', icon: 'home', screen: 'ghost' }] }] }, { mode: 'edit', prompt: 'x', current: def, expectedRevision: def.revision, screenId: 'home' }), /does not exist/);
  assert.throws(() => resolveStudioV2Turn({ reply: 'x', commands: [{ type: 'setTheme', patch: { primary: '#000000' }, anything: 1 }] }, { mode: 'edit', prompt: 'x', current: def, screenId: 'home' }), /./);
});

test('server apply: an app-level batch needs an approval minted for exactly that batch and revision', () => {
  const def = base();
  const commands = [{ type: 'setTheme', patch: { primary: '#7C3AED' } }];
  const applied = applyCommandBatch(def, commands, { expectedRevision: def.revision });
  assert.ok(applied.ok);
  const impact = analyzeChangeImpact(def, (applied as any).definition, commands as any);
  assert.equal(impact.outOfScope, true);
  const scope = { userId: 'u', appId: 'a', expectedRevision: def.revision, commands };
  const token = mintApprovalToken(scope, 'secret');
  assert.equal(verifyApprovalToken(token, scope, 'secret'), true);
  assert.equal(verifyApprovalToken(token, { ...scope, commands: [{ type: 'setTheme', patch: { primary: '#000000' } }] }, 'secret'), false);
  assert.equal(verifyApprovalToken(token, { ...scope, expectedRevision: def.revision + 1 }, 'secret'), false);
});
