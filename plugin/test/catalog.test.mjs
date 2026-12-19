import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexCatalog, normalizePath } from '../host/catalog.mjs';

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-catalog-'));
  const codexHome = path.join(base, 'codex');
  const stateDir = path.join(base, 'bridge');
  const cwd = path.join(base, 'workspace');
  fs.mkdirSync(codexHome); fs.mkdirSync(cwd);
  const file = path.join(codexHome, 'state_5.sqlite');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE projects(id TEXT, name TEXT);
    CREATE TABLE project_roots(project_id TEXT,path TEXT,position INTEGER);
    CREATE TABLE threads(id TEXT,cwd TEXT,title TEXT,created_at INTEGER,updated_at INTEGER,
      archived INTEGER,source TEXT,agent_path TEXT,attached_thread_parent_id TEXT,
      history_mode TEXT,rollout_path TEXT,project_id TEXT);`);
  db.prepare('INSERT INTO projects VALUES (?,?)').run('project-1','Example');
  db.prepare('INSERT INTO project_roots VALUES (?,?,?)').run('project-1',cwd,0);
  function thread(id, extra={}) {
    const x = {cwd,title:id,created:1,updated:2,archived:0,source:'desktop',agent:'/root',parent:null,
      mode:'legacy',rollout:`sessions/${id}.jsonl`,project:'project-1',...extra};
    db.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(id,x.cwd,x.title,x.created,x.updated,
      x.archived,x.source,x.agent,x.parent,x.mode,x.rollout,x.project);
  }
  t.after(() => {
    db.close();
    assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(base).startsWith('codex-catalog-'));
    fs.rmSync(base, { recursive: true, force: true });
  });
  return {base,codexHome,stateDir,cwd,db,thread,catalog:new CodexCatalog({codexHome,stateDir})};
}

test('projects and thread metadata are bounded, filtered and read-only', t => {
  const f=fixture(t);
  f.thread('visible'); f.thread('child',{agent:'/root/child'}); f.thread('attached',{parent:'visible'});
  f.thread('unknown',{source:'cloud'}); f.thread('archived',{archived:1});
  const before=fs.readFileSync(path.join(f.codexHome,'state_5.sqlite'));
  const projects=f.catalog.projects();
  assert.equal(projects[0].title,'Example');
  assert.equal(projects[0].path,f.cwd);
  assert.deepEqual(projects[0].sessionIds,['visible']);
  assert.deepEqual(f.catalog.listWorkspaces(),projects);
  assert.deepEqual(f.catalog.threads({cwd:f.cwd}).map(x=>x.id),['visible']);
  assert.deepEqual(f.catalog.threads({cwd:f.cwd,archived:true}).map(x=>x.id),['archived']);
  assert.deepEqual(fs.readFileSync(path.join(f.codexHome,'state_5.sqlite')),before);
});

test('local registration writes only component state and survives restart', t => {
  const f=fixture(t);
  const folder=path.join(f.base,'another'); fs.mkdirSync(folder);
  const item=f.catalog.registerWorkspace(folder,'Another');
  assert.equal(item.path,folder); assert.equal(item.title,'Another');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM projects').get().n,1);
  assert.ok(fs.existsSync(path.join(f.stateDir,'projects.json')));
  const reopened=new CodexCatalog(f);
  assert.ok(reopened.projects().some(x=>x.id===item.id));
  assert.equal(reopened.registerWorkspace(folder,'Another').id,item.id);
  assert.throws(()=>reopened.registerWorkspace('../escape','bad'));
  assert.throws(()=>reopened.registerWorkspace(folder,'bad\nname'));
});

test('native workspace lookup keeps empty project identity and rejects duplicate-root ambiguity',t=>{
  const f=fixture(t);
  assert.deepEqual(f.catalog.validateWorkspace(f.cwd,' Example '),{path:f.cwd,title:'Example'});
  assert.equal(f.catalog.findNativeProject(f.cwd).nativeProjectId,'project-1');
  assert.equal(f.catalog.projects()[0].nativeProjectId,'project-1');
  assert.deepEqual(f.catalog.findNativeProject(f.cwd).sessionIds,[]);
  f.db.prepare('INSERT INTO projects VALUES (?,?)').run('project-2','Same root');
  f.db.prepare('INSERT INTO project_roots VALUES (?,?,?)').run('project-2',f.cwd,0);
  assert.throws(()=>f.catalog.findNativeProject(f.cwd),{code:'DESKTOP_PROJECT_AMBIGUOUS'});
});

test('workspace choices retain each native ID and root, suppressing duplicate paths only within the same project',t=>{
  const f=fixture(t);
  const second=path.join(f.base,'second');fs.mkdirSync(second);
  f.db.prepare('INSERT INTO projects VALUES (?,?)').run('project-2','Example');
  const add=f.db.prepare('INSERT INTO project_roots VALUES (?,?,?)');
  add.run('project-1',second,1);
  add.run('project-2',f.cwd,0);
  add.run('project-2',f.cwd+path.sep+'.',1);
  f.catalog.registerWorkspace(f.cwd,'Local duplicate');
  f.thread('first');
  f.thread('second',{project:'project-2'});
  f.thread('elsewhere',{cwd:second});
  f.thread('legacy',{project:null});
  f.thread('bad-root',{cwd:second,project:'project-2'});
  const expected=[
    ['project-1',f.cwd,['first','legacy']],
    ['project-1',second,['elsewhere']],
    ['project-2',f.cwd,['legacy','second']],
  ];
  for(const rows of [f.catalog.projects(),f.catalog.listWorkspaces(),f.catalog.nativeProjects()]){
    assert.deepEqual(rows.map(row=>[row.nativeProjectId,row.path,row.sessionIds]),expected);
  }
  assert.deepEqual(f.catalog.threads({cwd:f.cwd}).map(row=>[row.id,row.nativeProjectId]),
    [['first','project-1'],['legacy',undefined],['second','project-2']]);
});

test('registering a local alias does not claim chats carrying a desktop project ID',t=>{
  const f=fixture(t);
  f.thread('desktop-bound');
  f.thread('older',{project:null});
  const local=f.catalog.registerWorkspace(f.cwd,'Local alias');
  assert.deepEqual(local.sessionIds,['older']);
  assert.deepEqual(f.catalog.listWorkspaces().map(row=>row.nativeProjectId),['project-1']);
});

test('native lookup requires both selected identity and current root, even if a project disappeared',t=>{
  const f=fixture(t);
  f.db.prepare('INSERT INTO projects VALUES (?,?)').run('project-2','Same root');
  f.db.prepare('INSERT INTO project_roots VALUES (?,?,?)').run('project-2',f.cwd,0);
  assert.equal(f.catalog.findNativeProject(f.cwd,'project-2').title,'Same root');
  assert.equal(f.catalog.findNativeProject(f.cwd,'project-1').title,'Example');
  assert.throws(()=>f.catalog.findNativeProject(f.cwd),{code:'DESKTOP_PROJECT_AMBIGUOUS'});
  const moved=path.join(f.base,'moved');fs.mkdirSync(moved);
  f.db.prepare('UPDATE project_roots SET path=? WHERE project_id=?').run(moved,'project-2');
  assert.equal(f.catalog.findNativeProject(moved,'project-2').path,moved);
  for(const stale of ['project-2','missing','',null]){
    assert.throws(()=>f.catalog.findNativeProject(f.cwd,stale),{code:'DESKTOP_PROJECT_CHANGED'});
  }
  f.db.exec('DELETE FROM project_roots');
  assert.equal(f.catalog.findNativeProject(f.cwd),null);
  assert.throws(()=>f.catalog.findNativeProject(f.cwd,'project-1'),{code:'DESKTOP_PROJECT_CHANGED'});
});

test('an incomplete desktop project index cannot silently hide a second owner of a root',t=>{
  const f=fixture(t);
  const add=f.db.prepare('INSERT INTO project_roots VALUES (?,?,?)');
  for(let i=1;i<200;i++)add.run('project-1',f.cwd,i);
  f.db.prepare('INSERT INTO projects VALUES (?,?)').run('project-2','Same root');
  add.run('project-2',f.cwd,0);
  assert.throws(()=>f.catalog.projects(),/unavailable/);
  assert.throws(()=>f.catalog.findNativeProject(f.cwd),/unavailable/);
});

test('legacy history includes visible human and assistant text only', t => {
  const f=fixture(t); f.thread('one');
  fs.mkdirSync(path.join(f.codexHome,'sessions'));
  const events=[
    {type:'event_msg',payload:{type:'user_message',message:'duplicate'}},
    ...[
      {type:'message',role:'user',content:[{type:'input_text',text:'human'}]},
      {type:'message',role:'assistant',channel:'analysis',content:[{type:'output_text',text:'secret reasoning'}]},
      {type:'message',role:'assistant',recipient:'tool',content:[{type:'output_text',text:'secret command'}]},
      {type:'message',role:'system',content:[{type:'input_text',text:'secret system'}]},
      {type:'message',role:'assistant',channel:'final',content:[{type:'output_text',text:'answer'}]},
    ].map(payload=>({type:'response_item',payload})),
  ];
  fs.writeFileSync(path.join(f.codexHome,'sessions','one.jsonl'),events.map(JSON.stringify).join('\n'));
  assert.deepEqual(f.catalog.readMessages('one'),[{role:'user',text:'human'},{role:'assistant',text:'answer'}]);
  assert.equal(f.catalog.snapshot('one').messages.length,2);
  assert.throws(()=>f.catalog.readMessages('missing'));
});

test('paginated history selects exact thread and filters hidden phases', t => {
  const f=fixture(t); f.thread('paged',{mode:'paginated'});
  const db=new DatabaseSync(path.join(f.codexHome,'thread_history_1.sqlite'));
  db.exec('CREATE TABLE thread_items(thread_id TEXT,item_type TEXT,item_json TEXT,created_at_ms INTEGER,rollout_ordinal INTEGER)');
  let n=0;
  for(const [id,item] of [
    ['paged',{type:'userMessage',content:[{type:'text',text:'question'}]}],
    ['paged',{type:'agentMessage',text:'hidden',phase:'analysis'}],
    ['other',{type:'agentMessage',text:'other private thread'}],
    ['paged',{type:'agentMessage',text:'response',phase:'final_answer'}],
  ]) db.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?)').run(id,item.type,JSON.stringify(item),++n,n);
  db.close();
  assert.deepEqual(f.catalog.readMessages('paged'),[{role:'user',text:'question'},{role:'assistant',text:'response'}]);
});

test('history cannot read paths outside sessions or symlinked files', t => {
  const f=fixture(t);
  const outside=path.join(f.base,'secret.jsonl'); fs.writeFileSync(outside,'{}');
  f.thread('outside',{rollout:outside});
  assert.throws(()=>f.catalog.readMessages('outside'));
  f.thread('auth',{rollout:'auth.json'}); fs.writeFileSync(path.join(f.codexHome,'auth.json'),'{}');
  assert.throws(()=>f.catalog.readMessages('auth'));
  f.thread('child',{agent:'/root/child'});
  assert.throws(()=>f.catalog.readMessages('child'));
});

test('oversized item is refused but accepted long messages retain their complete text', t => {
  const f=fixture(t); f.thread('large'); fs.mkdirSync(path.join(f.codexHome,'sessions'));
  const target=path.join(f.codexHome,'sessions','large.jsonl');
  const item=text=>JSON.stringify({type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text}]}});
  fs.writeFileSync(target,item('x'.repeat(300000)));
  assert.throws(()=>f.catalog.readMessages('large'));
  fs.writeFileSync(target,item('文'.repeat(20000)));
  const messages=f.catalog.readMessages('large');
  assert.equal(messages.length,1);
  assert.equal(messages[0].text.length,20000);
  assert.ok(messages[0].text==='文'.repeat(20000));
});

test('paginated recap retains complete long answers and the preceding user message', t => {
  const f=fixture(t); f.thread('long-recap',{mode:'paginated'});
  const db=new DatabaseSync(path.join(f.codexHome,'thread_history_1.sqlite'));
  db.exec('CREATE TABLE thread_items(thread_id TEXT,item_type TEXT,item_json TEXT,created_at_ms INTEGER,rollout_ordinal INTEGER)');
  const text='完整回答😀\n'.repeat(6000)+'THE_END';
  const rows=[{type:'userMessage',content:[{type:'text',text:'请完整回执'}]},{type:'agentMessage',text,phase:'final_answer'}];
  rows.forEach((item,i)=>db.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?)').run('long-recap',item.type,JSON.stringify(item),i,i));
  db.close();
  const messages=f.catalog.readMessages('long-recap');
  assert.equal(messages.length,2);
  assert.deepEqual(messages[0],{role:'user',text:'请完整回执'});
  assert.equal(messages[1].text.length,text.length);
  assert.ok(messages[1].text===text);
});

test('Windows extended paths normalize consistently',()=>{
  assert.equal(normalizePath('\\\\?\\C:\\Demo\\Project'),'C:\\Demo\\Project');
  assert.equal(normalizePath('\\\\?\\UNC\\server\\share'),'\\\\server\\share');
});

test('thread project identity must match its working directory',t=>{
  const f=fixture(t);
  f.thread('wrong-project',{project:'unrelated-project'});
  f.thread('right-project');
  assert.deepEqual(f.catalog.threads({cwd:f.cwd}).map(x=>x.id),['right-project']);
  assert.throws(()=>f.catalog.readMessages('wrong-project'));
});

test('no desktop database still permits host-owned project registration',t=>{
  const f=fixture(t);
  const codexHome=path.join(f.base,'absent-codex');
  const catalog=new CodexCatalog({codexHome,stateDir:f.stateDir});
  assert.deepEqual(catalog.projects(),[]);
  const project=catalog.registerWorkspace(f.cwd,'Registered');
  assert.deepEqual(catalog.projects(),[project]);
  assert.deepEqual(catalog.threads(),[]);
  assert.throws(()=>new CodexCatalog({codexHome:f.codexHome,stateDir:path.join(f.codexHome,'host-state')}));
});

test('linked history directory cannot expose a separate file tree',t=>{
  const f=fixture(t);
  const external=path.join(f.base,'external'); fs.mkdirSync(external);
  fs.writeFileSync(path.join(external,'linked.jsonl'),'{}');
  try { fs.symlinkSync(external,path.join(f.codexHome,'sessions'),process.platform==='win32'?'junction':'dir'); }
  catch(error) { if(['EPERM','EACCES'].includes(error.code)) { t.skip('Link creation unavailable'); return; } throw error; }
  f.thread('linked');
  assert.throws(()=>f.catalog.readMessages('linked'));
});

test('oversized child metadata fails closed instead of becoming a top-level thread',t=>{
  const f=fixture(t);
  f.thread('oversized-child',{agent:'/root/'+ 'x'.repeat(9000)});
  f.thread('oversized-parent',{parent:'x'.repeat(9000)});
  assert.deepEqual(f.catalog.threads(),[]);
});

test('native multiline and long generated titles remain selectable without expanding history bounds',t=>{
  const f=fixture(t);
  f.thread('native-title',{title:'Channel instructions\n'+ '说明'.repeat(2000)+'\nActual question',mode:'paginated'});
  const db=new DatabaseSync(path.join(f.codexHome,'thread_history_1.sqlite'));
  db.exec('CREATE TABLE thread_items(thread_id TEXT,item_type TEXT,item_json TEXT,created_at_ms INTEGER,rollout_ordinal INTEGER)');
  db.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?)').run('native-title','agentMessage',JSON.stringify({type:'agentMessage',phase:'final_answer',text:'fixture answer'}),1,1);
  db.close();
  const rows=f.catalog.threads({cwd:f.cwd});
  assert.equal(rows.length,1);
  assert.ok(rows[0].title.length<=300);
  assert.doesNotMatch(rows[0].title,/[\x00-\x1f]/);
  assert.deepEqual(f.catalog.readMessages('native-title'),[{role:'assistant',text:'fixture answer'}]);
});
