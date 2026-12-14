import { build } from 'esbuild';
import { test } from 'node:test';
import assert from 'node:assert/strict';

async function fixture() {
  const now = Math.floor(Date.now()/1000);
  const s = { record: {pk:'GITHUB#shared', version:2, access_token:'mock', expires_at:now+2400}, fail:false };
  globalThis.__retentionTest = s;
  const result = await build({entryPoints:['lambda/src/storage.ts'], bundle:true, format:'esm', platform:'node', write:false,
    plugins:[{name:'mock-ddb',setup(b) {
      b.onResolve({filter:/^@aws-sdk\//}, a=>({path:a.path,namespace:'mock'}));
      b.onLoad({filter:/.*/,namespace:'mock'},()=>({contents:`
        const s=globalThis.__retentionTest;
        export class DynamoDBClient {}
        export class GetCommand { constructor(input){this.input=input;this.get=true} }
        export class PutCommand {} export class DeleteCommand {}
        export class TransactWriteCommand {constructor(input){this.input=input}}
        export const DynamoDBDocumentClient={from:()=>({send:async c=>{
          if(c.get) return {Item:structuredClone(s.record)};
          s.transaction=c.input;
          if(s.fail) throw new Error('mock transaction failure');
          s.record=structuredClone(c.input.TransactItems[0].Put.Item);
          return {};
        }})};` }));
    }}]});
  process.env.TABLE_NAME='mock';
  const api=await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text+`\n//${Math.random()}`).toString('base64')}`);
  const run=()=>api.rotateMcpTokens({pk:'SESSION#new',github_credential_id:'shared'}, {pk:'REFRESH#new'}, 'REFRESH#old');
  return {s,run,now};
}

test('issuance extends retention atomically with credential CAS and consumed grant',async()=>{
  const {s,run,now}=await fixture(); await run();
  assert.ok(s.record.expires_at>=now+30*86400);
  assert.equal(s.record.version,3);
  const items=s.transaction.TransactItems;
  assert.equal(items.length,4);
  assert.equal(items[0].Put.ExpressionAttributeValues[':v'],2);
  assert.equal(items[3].Delete.Key.pk,'REFRESH#old');
});
test('failed issuance and active rotation cannot extend retention',async()=>{
  const {s,run}=await fixture(); const original=structuredClone(s.record);
  s.fail=true; await assert.rejects(run()); assert.deepEqual(s.record,original);
  s.fail=false; s.record.locked_until=Date.now()/1000+60;
  s.transaction=null; await assert.rejects(run()); assert.equal(s.transaction,null);
});
test('upstream cap preserves access lifetime and older valid session retention',async()=>{
  const {s,run,now}=await fixture();
  s.record.access_expires_at=now+7200; s.record.refresh_expires_at=now+3600;
  await run(); assert.equal(s.record.expires_at,now+7200);
  s.record.expires_at=now+10000;
  await run(); assert.equal(s.record.expires_at,now+10000);
});
test('nonexpiring access remains bounded by MCP retention',async()=>{
  const {s,run,now}=await fixture(); s.record.refresh_expires_at=now+60;
  await run(); assert.ok(s.record.expires_at>=now+30*86400);
});
