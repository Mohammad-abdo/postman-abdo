import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { v1ToV2, appDefinitionV2Schema, guessCardRoles, mergeRoles, fieldsResolverFromCatalog } from '../src/shared/testapp/v2';
// @ts-ignore the frontend mirror is plain JS
import { v1ToV2 as clientV1ToV2 } from '../../postman/src/modules/testapp/native/v2/migrateV1.js';
// @ts-ignore
import { guessCardRoles as clientGuess, fieldsResolverFromCatalog as clientResolver } from '../../postman/src/modules/testapp/native/v2/roles.js';

const fx = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/role-guess-cases.json'), 'utf8')) as { cases: Record<string, { fields: any[] | null; section: any; expect: { title: string; image: string; price: string | null } }> };
const strip = (d: any) => { const c = structuredClone(d); delete c.sourceVersionId; return c; };
const bindings = (node: any, out: Record<string, string> = {}): Record<string, string> => {
  const id = String(node.id || '');
  if (node.bindings?.text && id.endsWith('.title')) out.title = node.bindings.text.path.join('.');
  if (node.bindings?.src && id.endsWith('.image')) out.image = node.bindings.src.path.join('.');
  if (node.bindings?.text && id.endsWith('.price')) out.price = node.bindings.text.path.join('.');
  for (const c of node.children || []) bindings(c, out);
  return out;
};

for (const [name, c] of Object.entries(fx.cases)) {
  test(`role guessing: ${name}`, () => {
    const v1 = { v: 1, home: [c.section] } as any;
    const serverFields = c.fields ? () => c.fields as any : undefined;
    const server = v1ToV2(structuredClone(v1), { revision: 0, fieldsFor: serverFields });
    const client = clientV1ToV2(structuredClone(v1), { revision: 0, fieldsFor: serverFields });
    // the section node is the one below home.root
    const got = bindings(server.screens[0].root);
    assert.equal(got.title, c.expect.title);
    assert.equal(got.image, c.expect.image);
    assert.equal(got.price ?? null, c.expect.price);
    // both runtimes migrate the same way and the result is a valid V2 definition
    assert.deepEqual(strip(appDefinitionV2Schema.parse(client)), strip(server));
    // the V1 object is not modified
    assert.deepEqual(v1.home[0], c.section);
  });
}

test('without a catalog the migration output is exactly what it was before (backward compatible)', () => {
  const v1 = { v: 1, home: [{ id: 'cats', type: 'chips', title: 'C', action: 'a', dataPath: ['data', 'categories'] }] } as any;
  assert.deepEqual(strip(v1ToV2(v1)), strip(v1ToV2(v1, { fieldsFor: undefined })));
  assert.deepEqual(strip(v1ToV2(v1)), strip(v1ToV2(v1, { fieldsFor: () => undefined })));
});

test('guess helpers agree between server and client and keep explicit roles', () => {
  const fields = [{ path: 'name', kind: 'text' }, { path: 'price', kind: 'number' }, { path: 'image', kind: 'image' }];
  assert.deepEqual(guessCardRoles(fields as any), clientGuess(fields));
  assert.deepEqual(mergeRoles({ title: 'label', price: '' }, guessCardRoles(fields as any)), { title: 'label', image: 'image', price: 'price' });
  assert.deepEqual(guessCardRoles([] as any), {});
  assert.deepEqual(guessCardRoles(undefined), {});
});

test('the resolver finds fields by action and response path, and returns nothing for unknown ones', () => {
  const catalog = { endpoints: [{ actionIds: ['a'], arrays: [{ path: ['data', 'items'], fields: [{ path: 'name', kind: 'text' }] }] }] } as any;
  const server = fieldsResolverFromCatalog(catalog)!;
  const client = clientResolver(catalog);
  const sec = { action: 'a', dataPath: ['data', 'items'] };
  assert.deepEqual(server(sec), [{ path: 'name', kind: 'text' }]);
  assert.deepEqual(client(sec), server(sec));
  assert.equal(server({ action: 'zzz', dataPath: ['data', 'items'] }), undefined);
  assert.equal(server({ action: 'a', dataPath: ['other'] }), undefined);
  assert.equal(fieldsResolverFromCatalog(undefined), undefined);
});
