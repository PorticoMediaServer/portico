#!/usr/bin/env node
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {test} from 'node:test';

const root = resolve(new URL('..', import.meta.url).pathname);
const script = join(root, 'scripts/container-release.mjs');

function run(env) {
  const out = mkdtempSync(join(tmpdir(), 'portico-container-release-'));
  try {
    execFileSync(process.execPath, [script], {
      cwd: root,
      env: {...process.env, PORTICO_RELEASE_OUTPUT: out, ...env},
      stdio: 'pipe',
    });
    return {
      buildJson: JSON.parse(readFileSync(join(out, 'portico-build.json'), 'utf8')),
      releaseJson: JSON.parse(readFileSync(join(out, 'release.json'), 'utf8')),
      buildEnv: readFileSync(join(out, 'build.env'), 'utf8'),
    };
  } finally {
    rmSync(out, {recursive: true, force: true});
  }
}

test('container-release stamps proof=sealed for >= 0.1.0 releases', () => {
  const {buildJson, releaseJson} = run({
    PORTICO_VERSION: '0.1.0',
    PORTICO_BUILT_AT: '2026-12-16T00:00:00Z',
    PORTICO_RELEASE_PROOF: '',
  });
  assert.equal(buildJson.version, '0.1.0');
  assert.equal(buildJson.proof, 'sealed');
  assert.equal(releaseJson.proof, 'sealed');
});

test('container-release stamps proof=unsealed for 0.0.x builds and refuses sealed override', () => {
  const {buildJson} = run({
    PORTICO_VERSION: '0.0.1',
    PORTICO_BUILT_AT: '2026-12-16T00:00:00Z',
    PORTICO_RELEASE_PROOF: '',
  });
  assert.equal(buildJson.proof, 'unsealed');
  assert.throws(() => run({
    PORTICO_VERSION: '0.0.1',
    PORTICO_BUILT_AT: '2026-12-16T00:00:00Z',
    PORTICO_RELEASE_PROOF: 'sealed',
  }));
});
