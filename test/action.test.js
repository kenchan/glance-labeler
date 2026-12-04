import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { it } from 'node:test';

it('declares exactly the inputs the code reads, and runs the source directly', async () => {
  const manifest = await readFile(new URL('../action.yml', import.meta.url), 'utf8');
  const code = await readFile(new URL('../src/run.js', import.meta.url), 'utf8');
  const inputsBlock = manifest.split(/^inputs:$/m)[1].split(/^outputs:$/m)[0];
  const declared = [...inputsBlock.matchAll(/^ {2}([a-z-]+):$/gm)].map((match) => match[1]).sort();
  const read = [...code.matchAll(/input\('([a-z-]+)'\)/g)].map((match) => match[1]).sort();

  assert.deepEqual([...new Set(read)], declared);
  assert.match(manifest, /^ {4}default: duplicate, invalid, wontfix$/m, 'only labels a maintainer decides are excluded by default');
  assert.match(manifest, /^ {2}using: node24\n {2}main: src\/index\.js$/m);
});
