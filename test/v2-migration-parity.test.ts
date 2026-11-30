/**
 * Cross-runtime migration parity. The same V1 inputs go through the backend migration and the frontend mirror
 * (the code the studio really runs); after the backend schema fills its defaults the two definitions must be identical.
 * Integration level: no database, no network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { appDefinitionV2Schema, readAppDefinition, v1ToV2 } from '../src/shared/testapp/v2';
import { customizationSchema } from '../src/shared/testapp/design/customize';
// @ts-ignore the studio converts with this frontend module
import { v1ToV2 as clientV1ToV2 } from '../../postman/src/modules/testapp/native/v2/migrateV1.js';

const fixture = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'fixtures/v1-migration-cases.json'), 'utf8')) as {
  cases: Record<string, { v1: any; expect: { legacyRaw: string[]; ab: boolean; nodeTypes: Record<string, string> } }>;
};

const find = (node: any, id: string): any => {
  if (node.id === id) return node;
  for (const c of node.children || []) {
    const hit = find(c, id);
    if (hit) return hit;
  }
  return undefined;
};
const strip = (d: any) => {
  const copy = structuredClone(d);
  delete copy.sourceVersionId;
  return copy;
};

for (const [name, c] of Object.entries(fixture.cases)) {
  test(`migration keeps the V1 settings and both runtimes agree: ${name}`, () => {
    // the input really is a valid V1 customization
    assert.equal(customizationSchema.safeParse(c.v1).success, true, 'fixture must be valid V1');

    const server = v1ToV2(c.v1);
    const client = appDefinitionV2Schema.parse(clientV1ToV2(c.v1));
    assert.deepEqual(strip(client), strip(server), 'backend and frontend migration must agree');

    // nothing is lost
    assert.deepEqual(Object.keys(server.legacyRaw || {}).sort(), [...c.expect.legacyRaw].sort());
    if (c.v1.entities) assert.deepEqual((server.legacyRaw as any).entities, c.v1.entities);
    if (c.v1.ctas) assert.deepEqual((server.legacyRaw as any).ctas, c.v1.ctas);
    assert.equal(!!server.ab, c.expect.ab);
    if (c.expect.ab) assert.deepEqual(server.ab, c.v1.ab);

    // sections that decide who sees them keep the V1 renderer, so the rule keeps working
    const home = server.screens[0].root;
    for (const [id, type] of Object.entries(c.expect.nodeTypes)) {
      const node = find(home, id);
      assert.equal(node?.type, type, `${id} should be ${type}`);
      if (type === 'LegacySection') assert.equal(node.props.section.id, id);
    }
    for (const sec of c.v1.home || []) {
      const node = find(home, sec.id);
      if (node?.type === 'LegacySection') {
        for (const key of ['variant', 'device', 'hidden'] as const) if (sec[key] !== undefined) assert.equal(node.props.section[key], sec[key]);
      }
    }
  });
}

test('opening a V1 design as V2 is a read: the stored V1 object is not modified', () => {
  const before = JSON.stringify(fixture.cases['everything'].v1);
  const input = structuredClone(fixture.cases['everything'].v1);
  const read = readAppDefinition(input);
  assert.ok(read.ok && read.sourceVersion === 'v1');
  assert.equal(JSON.stringify(input), before);
});
