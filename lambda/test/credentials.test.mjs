import { build } from 'esbuild';
import { test } from 'node:test';
import assert from 'node:assert/strict';

async function fixture() {
  const state = { records: new Map(), calls: 0, fail: false, deny: false };
  globalThis.__credentialTest = state;
  const result = await build({ entryPoints: ['lambda/src/github-credentials.ts'], bundle: true,
    format: 'esm', platform: 'node', write: false, plugins: [{ name: 'mocks', setup(b) {
      b.onResolve({ filter: /storage.js|github-oauth.js/ }, args => ({ path: args.path, namespace: 'mock' }));
      b.onLoad({ filter: /.*/, namespace: 'mock' }, args => ({ contents: args.path.includes('storage') ? `
        const s = globalThis.__credentialTest;
        export const randomToken = () => 'credential-id';
        export const getItem = async pk => structuredClone(s.records.get(pk) ?? null);
        export const compareCredential = async (r,v) => {
          const old = s.records.get(r.pk);
          if (v === undefined ? !!old : old?.version !== v) return false;
          s.records.set(r.pk, structuredClone(r)); return true;
        };` : `
        const s = globalThis.__credentialTest;
        export class ReconnectRequired extends Error {}
        export const refreshGitHubToken = async () => {
          s.calls++; await new Promise(r => setTimeout(r, 10));
          if(s.deny) throw new ReconnectRequired();
          if(s.fail) throw new Error('temporary');
          return { access_token: 'new-access', refresh_token: 'new-refresh', access_expires_at: Date.now()/1000+3600 };
        };` }));
    }}] });
  const api = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text + `\n// ${Math.random()}`).toString('base64')}`);
  const id = await api.saveCredential({ access_token: 'old-access', refresh_token: 'old-refresh', access_expires_at: 1 });
  return { state, api, binding: { github_token: 'old-access', github_credential_id: id } };
}

test('rotation is durable and shared by concurrent sessions', async () => {
  const {state, api, binding} = await fixture();
  assert.deepEqual(await Promise.all(Array.from({length: 8}, () => api.githubAccess(binding))), Array(8).fill('new-access'));
  assert.equal(state.calls, 1);
  assert.equal(state.records.get('GITHUB#credential-id').refresh_token, 'new-refresh');
  assert.equal(await api.githubAccess(binding), 'new-access');
});
test('transient failure releases rotation for retry', async () => {
  const {state, api, binding} = await fixture(); state.fail = true;
  await assert.rejects(api.githubAccess(binding));
  state.fail = false;
  assert.equal(await api.githubAccess(binding), 'new-access');
  assert.equal(state.calls, 2);
});
test('permanent denial is durable', async () => {
  const {state, api, binding} = await fixture(); state.deny = true;
  await assert.rejects(api.githubAccess(binding));
  await assert.rejects(api.githubAccess(binding));
  assert.equal(state.calls, 1);
});
test('legacy tokens and nonexpiring credentials remain usable', async () => {
  const {state, api} = await fixture();
  assert.equal(await api.githubAccess({github_token: 'legacy'}), 'legacy');
  state.records.clear();
  const id = await api.saveCredential({access_token: 'nonexpiring'});
  assert.equal(await api.githubAccess({github_token: '', github_credential_id: id}), 'nonexpiring');
  assert.equal(state.calls, 0);
});
test('missing refresh token and abandoned rotations require reconnect', async () => {
  const {state, api, binding} = await fixture();
  const r = state.records.get('GITHUB#credential-id');
  r.locked_until = 1;
  await assert.rejects(api.githubAccess(binding));
  delete r.locked_until; delete r.refresh_token;
  await assert.rejects(api.githubAccess(binding));
  assert.equal(state.calls, 0);
});
