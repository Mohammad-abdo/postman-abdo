import assert from 'node:assert/strict';
import { test } from 'node:test';
import { v1ToV2 } from '../src/shared/testapp/v2';
import { customizationSchema } from '../src/shared/testapp/design/customize';

test('a saved Studio V2 definition is not a V1 customization (legacy AI must not treat it as one)', () => {
  const def = v1ToV2({ v: 1, theme: { primary: '#112233' } } as any, { sourceVersionId: 'x' } as any) as any;
  const value = def.ok ? def.definition ?? def.value : def;
  assert.equal(value.v, 2);
  assert.ok('screens' in value);
  assert.equal(customizationSchema.safeParse(value).success, false);
});
