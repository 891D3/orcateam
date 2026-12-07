import test from 'node:test';
import assert from 'node:assert/strict';

const testUrl=process.env.TEST_DATABASE_URL;
if(testUrl){
  const dbName=new URL(testUrl).pathname.replace(/^\//,'');
  if(!dbName.endsWith('orcateam_test')||/sellyond/i.test(dbName))throw new Error('TEST_DATABASE_URL must name a dedicated database ending in orcateam_test, never a SellYond database.');
  process.env.DATABASE_URL=testUrl;
  process.env.ALLOWED_CLIENT_CIDRS='192.168.0.0/24';
  process.env.IMPORT_ADMIN_CIDRS='192.168.0.0/24';
  process.env.SOURCE_BOARD_PATH=new URL('./fixtures/global-board.md',import.meta.url).pathname;
}

test('PostgreSQL import confirmation is transactional, idempotent, isolated, and safely reversible',{skip:!testUrl},async()=>{
  const {app}=await import('../server/app.js');
  const {pool,migrate}=await import('../server/db.js');
  await migrate();
  await pool.query("DELETE FROM projects WHERE id IN ('PROJ-03','PROJ-99')");
  await pool.query('DELETE FROM import_batches');
  const headers={'content-type':'application/json','x-orca-client-ip':'192.168.0.20','x-orcateam-source':'test'};
  const request=(path:string,init:RequestInit={})=>app.request(path,{...init,headers:{...headers,...init.headers}});

  try{
    assert.equal((await app.request('/api/projects',{method:'POST',headers:{...headers,'x-orca-client-ip':'10.8.0.4'},body:JSON.stringify({id:'PROJ-98',name:'Denied',repository:'',phase:'Planning'})})).status,403);
    // An existing requirement ID in a different project must not be moved by import.
    await request('/api/projects',{method:'POST',body:JSON.stringify({id:'PROJ-99',name:'Isolation check',repository:'',phase:'Planning'})});
    await request('/api/projects/PROJ-99/requirements',{method:'POST',body:JSON.stringify({id:'T-301',title:'Keep in PROJ-99',status:'Todo'})});
    const isolatedPreview=await request('/api/import/preview',{method:'POST'}); const isolated=await isolatedPreview.json() as {batchId:string;sourceHash:string};
    const collision=await request(`/api/import/${isolated.batchId}/confirm`,{method:'POST',body:JSON.stringify({confirm:true,sourceHash:isolated.sourceHash})});
    assert.equal(collision.status,409);
    const owner=await pool.query("SELECT project_id,title FROM requirements WHERE id='T-301'");
    assert.equal(owner.rows[0].project_id,'PROJ-99'); assert.equal(owner.rows[0].title,'Keep in PROJ-99');
    await pool.query("DELETE FROM projects WHERE id='PROJ-99'");

    const preview1=await (await request('/api/import/preview',{method:'POST'})).json() as {batchId:string;sourceHash:string};
    const confirmed1=await request(`/api/import/${preview1.batchId}/confirm`,{method:'POST',body:JSON.stringify({confirm:true,sourceHash:preview1.sourceHash})}); assert.equal(confirmed1.status,200);
    const preview2=await (await request('/api/import/preview',{method:'POST'})).json() as {batchId:string;sourceHash:string};
    const confirmed2=await request(`/api/import/${preview2.batchId}/confirm`,{method:'POST',body:JSON.stringify({confirm:true,sourceHash:preview2.sourceHash})}); assert.equal(confirmed2.status,200);
    const count=await pool.query("SELECT count(*)::int AS count FROM requirements WHERE project_id='PROJ-03'"); assert.equal(count.rows[0].count,8);
    assert.equal((await request(`/api/import/${preview2.batchId}/rollback`,{method:'POST'})).status,200);
    assert.equal((await request(`/api/import/${preview1.batchId}/rollback`,{method:'POST'})).status,200);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM projects WHERE id='PROJ-03'")).rows[0].count,0);

    const editable=await request('/api/projects',{method:'POST',body:JSON.stringify({id:'PROJ-03',name:'SellYond',repository:'891D3/SellYond',phase:'Development'})}); assert.equal(editable.status,201);
    const create=await request('/api/projects/PROJ-03/requirements',{method:'POST',body:JSON.stringify({id:'REQ-CRUD-1',title:'CRUD integration',status:'Todo'})}); assert.equal(create.status,201);
    assert.equal((await request('/api/requirements/REQ-CRUD-1',{method:'PATCH',body:JSON.stringify({priority:'High',acceptanceNotes:'Required'})})).status,200);
    assert.equal((await request('/api/requirements/REQ-CRUD-1',{method:'DELETE'})).status,204);

    const preview3=await (await request('/api/import/preview',{method:'POST'})).json() as {batchId:string;sourceHash:string};
    await request(`/api/import/${preview3.batchId}/confirm`,{method:'POST',body:JSON.stringify({confirm:true,sourceHash:preview3.sourceHash})});
    await request('/api/requirements/T-301',{method:'PATCH',body:JSON.stringify({title:'edited after import'})});
    const refused=await request(`/api/import/${preview3.batchId}/rollback`,{method:'POST'}); assert.equal(refused.status,409);
    assert.equal((await request('/api/projects/PROJ-03',{method:'PATCH',body:JSON.stringify({phase:'QA acceptance'})})).status,200);
    const audit=await pool.query("SELECT count(*)::int AS count FROM audit_log WHERE project_id='PROJ-03'"); assert.ok(audit.rows[0].count>0);
    assert.equal((await request('/api/projects/PROJ-03',{method:'DELETE'})).status,204);
  }finally{
    await pool.query("DELETE FROM projects WHERE id IN ('PROJ-03','PROJ-99')");
    await pool.query('DELETE FROM import_batches');
    await pool.end();
  }
});
