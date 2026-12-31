import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { composeClient } from '../scripts/build-client.mjs';

test('client.js matches the composed client fragment sources', () => {
  const built = readFileSync(new URL('../client.js', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
  assert.equal(built, composeClient(), 'client.js is stale; run npm run build');
});
