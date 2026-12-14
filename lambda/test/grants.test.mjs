import { build } from 'esbuild';
import { test } from 'node:test';
import assert from 'node:assert/strict';

async function fixture() {
  const s = { mode: '', consumed: false, issued: null, cancellationReasons: null };
  globalThis.__grantTest = s;
  const result = await build({ entryPoints: ['lambda/src/oauth-handlers.ts'], bundle: true,
    format: 'esm', platform: 'node', write: false, plugins: [{name: 'mocks', setup(b) {
      b.onResolve({filter: /storage.js|github-oauth.js|github-credentials.js|repo-picker.js/}, a => ({path:a.path, namespace:'mock'}));
      b.onLoad({filter: /.*/, namespace:'mock'}, a => ({contents:
        a.path.includes('storage') ? `
          const s = globalThis.__grantTest;
          export const randomToken = () => 'mock-token';
          export const sha256Base64Url = x => x;
          export const putItem = async () => {};
          export const deleteItem = async () => {s.consumed=true};
          export const getItem = async () => s.consumed ? null : ({pk:'REFRESH#old',client_id:'client',github_token:'old',github_credential_id:'shared',repo_owner:'owner',repo_name:'vault',repo_branch:'notes',resource:'resource'});
          export const rotateMcpTokens = async (session, refresh, consumed) => {
            if(s.mode==='storage') throw new Error('temporary');
            if(s.cancellationReasons) throw {name:'TransactionCanceledException',CancellationReasons:s.cancellationReasons};
            s.issued={session,refresh,consumed}; s.consumed=true;
          };` : a.path.includes('github-credentials') ? `
          export const saveCredential = async () => 'shared';
          export const githubAccess = async () => 'rotated';` : a.path.includes('github-oauth') ? `
          const s=globalThis.__grantTest;
          export class ReconnectRequired extends Error {}
          export const isGitHubAuthError = e => e.status===401;
          export const verifyRepoAccess = async (token,owner,name) => {
            if(token!=='rotated'||owner!=='owner'||name!=='vault') throw new Error('binding mismatch');
            if(s.mode==='denied') throw {status:401};
            if(s.mode==='transient') throw {status:503};
          };
          export const buildAuthorizeUrl=()=>'';
          export const exchangeCodeForToken=async()=>({});
          export const listUserRepos=async()=>[];
          export const getRepoDefaultBranch=async()=>'';` : `export const renderRepoPicker=()=>'';`
      }));
    }}]});
  const api = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text+`\n//${Math.random()}`).toString('base64')}`);
  const run = (client='client') => api.token({body:new URLSearchParams({grant_type:'refresh_token',refresh_token:'old',client_id:client}).toString()});
  return {s,run};
}

test('refresh resolves shared credential and preserves client, vault and resource',async()=>{
  const {s,run}=await fixture();
  assert.equal((await run('wrong')).statusCode,400); assert.equal(s.consumed,false);
  assert.equal((await run()).statusCode,200);
  assert.equal(s.issued.session.github_credential_id,'shared');
  assert.equal(s.issued.session.github_token,'');
  assert.equal(s.issued.refresh.github_token,'');
  assert.equal(s.issued.session.repo_branch,'notes');
  assert.equal(s.issued.session.resource,'resource');
  assert.equal(s.issued.session.client_id,'client');
  assert.equal(s.issued.consumed,'REFRESH#old');
});
test('transient upstream and storage errors preserve MCP refresh for retry',async()=>{
  for(const mode of ['transient','storage']) {
    const {s,run}=await fixture(); s.mode=mode;
    assert.equal((await run()).statusCode,503); assert.equal(s.consumed,false);
    s.mode=''; assert.equal((await run()).statusCode,200);
  }
});
test('permanent denial requires reconnect',async()=>{
  const {s,run}=await fixture();s.mode='denied';
  const result=await run();assert.equal(result.statusCode,400);
  assert.match(JSON.parse(result.body).error_description,/reconnect/);
});

test('credential CAS cancellation leaves the old grant retryable',async()=>{
  const {s,run}=await fixture();
  s.cancellationReasons=['ConditionalCheckFailed','None','None','None'].map(Code=>({Code}));
  const result=await run();
  assert.equal(result.statusCode,503);
  assert.equal(JSON.parse(result.body).error,'temporarily_unavailable');
  assert.equal(s.consumed,false);
  assert.equal(s.issued,null);
  s.cancellationReasons=null;
  assert.equal((await run()).statusCode,200);
  assert.equal(s.issued.consumed,'REFRESH#old');
});
test('consumed grant cancellation returns invalid_grant',async()=>{
  const {s,run}=await fixture();
  s.cancellationReasons=['None','None','None','ConditionalCheckFailed'].map(Code=>({Code}));
  const result=await run();
  assert.equal(result.statusCode,400);
  assert.equal(JSON.parse(result.body).error,'invalid_grant');
  assert.equal(s.issued,null);
});

test('conditional failures outside the consumed grant remain retryable',async()=>{
  for(const index of [1,2]) {
    const {s,run}=await fixture();
    s.cancellationReasons=Array.from({length:4},(_,i)=>({Code:i===index?'ConditionalCheckFailed':'None'}));
    const result=await run();
    assert.equal(result.statusCode,503);
    assert.equal(JSON.parse(result.body).error,'temporarily_unavailable');
    assert.equal(s.consumed,false);
  }
});
