import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { previewMarkdown } from '../server/markdown-import.js';
import { fetchBotItems, collectAllItems, ALLOWED_BOTS, syncFreshness, POLL_INTERVAL_MS, STALE_AFTER_MS } from '../server/orca-sync.js';
import { unchangedSinceImport } from '../server/rollback-guard.js';
import { ipInCidr, isAllowed } from '../server/acl.js';
import { githubProvider } from '../server/github-provider.js';

const source = await readFile(join(process.cwd(),'tests/fixtures/global-board.md'),'utf8');

test('markdown preview imports only SellYond and reports examples/system project as skipped', () => {
  const plan=previewMarkdown(source);
  assert.equal(plan.project.id,'PROJ-03');
  assert.equal(plan.project.name,'SellYond');
  assert.deepEqual(plan.requirements.map(row=>row.id),['T-301','T-302','T-303','T-304','T-305','T-306','T-307','T-308']);
  assert.equal(plan.report.find(row=>row.id==='PROJ-01')?.result,'skip');
  assert.equal(plan.report.find(row=>row.id==='PROJ-02')?.result,'skip');
  assert.equal(plan.report.find(row=>row.id==='PROJ-04')?.result,'skip');
});

test('markdown preview deduplication uses stable IDs and detects unknown states', () => {
  const changed=source.replace('`In Progress` | Notes','`Awaiting approval` | Notes');
  const plan=previewMarkdown(changed);
  assert.equal(plan.requirements[0].id,'T-301');
  assert.equal(plan.report.find(row=>row.id==='T-301')?.result,'unknown-state');
  assert.notEqual(plan.sourceHash,previewMarkdown(source).sourceHash);
});

test('Orca item sync has fixed bot allowlist, exact argv, and explicit pagination', async () => {
  assert.deepEqual(ALLOWED_BOTS,['项目经理','产品经理','开发经理','QA 经理']);
  const calls: {exe:string;args:string[];timeout:number}[]=[];
  const pages=[JSON.stringify({items:[{uid:'item-1',title:'Task one',status:'In Progress',assignee:{kind:'bot',name:'QA 经理',botId:'secret-id'},updatedAt:1796605200000,links:[{ref:'pr:891D3/SellYond#211',report:'omit'}],description:'must not persist'}],nextCursor:'next-page'}),JSON.stringify({items:[{uid:'item-2',title:'Task two'}],nextCursor:null})];
  const items=await fetchBotItems('QA 经理',{executable:'/fixed/orca',mapping:{'item-1':'PROJ-03'},run:async(exe,args,timeout)=>{calls.push({exe,args,timeout});return pages.shift()!;}});
  assert.equal(items.length,2); assert.equal(items[0].projectId,'PROJ-03'); assert.equal(items[1].projectId,null);assert.equal(items[0].assignee,'QA 经理');assert.equal(items[0].links[0],'pr:891D3/SellYond#211');assert.equal(items[0].updatedAt,new Date(1796605200000).toISOString());
  assert.deepEqual(calls[0].args,['bot','item','list','--bot','QA 经理','--all','--json','--limit','100']);
  assert.deepEqual(calls[1].args,['bot','item','list','--bot','QA 经理','--all','--json','--limit','100','--cursor','next-page']);
  assert.ok(calls.every(call=>call.exe==='/fixed/orca'&&call.timeout===20_000));
  assert.equal(JSON.stringify(items).includes('description'),false);
  await assert.rejects(fetchBotItems('--everyone',{executable:'/fixed/orca',mapping:{},run:async()=>''}),/not allowed/);
});

test('Orca bot fanout stays within two concurrent bot queries',async()=>{
  let running=0,maximum=0;
  const items=await collectAllItems({executable:'/fixed/orca',mapping:{},run:async(_exe,_args)=>{running++;maximum=Math.max(maximum,running);await new Promise(resolve=>setTimeout(resolve,2));running--;return JSON.stringify({items:[],nextCursor:null});}});
  assert.deepEqual(items,[]);assert.equal(maximum,2);
});

test('Orca sync handles timeout without advancing freshness and uses 30s/120s targets', async () => {
  await assert.rejects(fetchBotItems('项目经理',{executable:'/fixed/orca',mapping:{},run:async()=>{throw new Error('timed out');}}),/timed out/);
  assert.equal(POLL_INTERVAL_MS,30_000); assert.equal(STALE_AFTER_MS,120_000);
  assert.deepEqual(syncFreshness(null),{stale:true,ageMs:null});
  assert.equal(syncFreshness(Date.now()-121_000).stale,true);
  assert.equal(syncFreshness(Date.now()-30_000).stale,false);
});

test('rollback guard allows unchanged imported records and refuses edited or removed records',()=>{
  const signature='database-row-signature';
  assert.equal(unchangedSinceImport(signature,signature),true);
  assert.equal(unchangedSinceImport('edited-row-signature',signature),false);
  assert.equal(unchangedSinceImport(null,signature),false);
});

test('write ACL parses explicit client CIDRs and denies an empty list',()=>{
  assert.equal(ipInCidr('192.168.0.22','192.168.0.0/24'),true);
  assert.equal(ipInCidr('10.0.0.2','192.168.0.0/24'),false);
  assert.equal(isAllowed('192.168.0.22',''),false);
  assert.equal(isAllowed('192.168.0.22','192.168.0.0/24'),true);
});

test('GitHub provider always identifies fixture data as MOCK and not connected',async()=>{
  assert.equal(githubProvider.kind,'mock'); assert.equal(githubProvider.connected,false);
  assert.equal((await githubProvider.projectSnapshot('PROJ-03')).issues.length,3);
});
