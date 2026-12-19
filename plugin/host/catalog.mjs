/** Read-only Codex desktop discovery. Only explicit readMessages reads chat bodies. */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const MAX_ROWS=10000, MAX_PROJECTS=200, MAX_THREADS=200, MAX_MESSAGES=200;
const MAX_INPUT=8*1024*1024, MAX_ITEM=256*1024;
const SOURCES=new Set(['cli','vscode','exec','appServer','desktop']);
const unavailable=()=>new Error('Codex catalog or selected history is unavailable.');

export function normalizePath(value) {
  if(typeof value!=='string') throw unavailable();
  if(/^\\\\\?\\UNC\\/i.test(value)) return '\\\\'+value.slice(8);
  if(/^\\\\\?\\[A-Za-z]:\\/.test(value)) return value.slice(4);
  return value;
}

function absolute(value) {
  const text=normalizePath(value);
  if(!text || text.length>4096 || /[\x00-\x1f]/.test(text) || !path.isAbsolute(text)) throw unavailable();
  const tail=/^[A-Za-z]:/.test(text)?text.slice(2):text;
  if(tail.includes(':') || text.replaceAll('\\','/').split('/').includes('..')) throw unavailable();
  return path.resolve(text);
}
const pathKey=value=>process.platform==='win32'?value.toLowerCase():value;
function workspaceSessions(threads,root,nativeProjectId) {
  // Older chats have only a cwd. Keep those visible without inventing a project ID.
  const key=pathKey(root);
  return threads.filter(t=>pathKey(t.cwd)===key&&(!t.nativeProjectId||t.nativeProjectId===nativeProjectId)).map(t=>t.id);
}
function within(parent,child) {
  const relative=path.relative(parent,child);
  return relative==='' || (!relative.startsWith('..'+path.sep) && relative!=='..' && !path.isAbsolute(relative));
}
function noLinks(value,missing=false) {
  let current=value;
  while(true) {
    try { if(fs.lstatSync(current).isSymbolicLink()) throw unavailable(); }
    catch(error) { if(!(missing && error.code==='ENOENT')) throw error; }
    const parent=path.dirname(current); if(parent===current) break; current=parent;
  }
}
function directory(value) {
  const result=absolute(value);
  noLinks(result);
  if(!fs.statSync(result).isDirectory()) throw unavailable();
  return result;
}
function visible(item,paginated) {
  if(!item || typeof item!=='object' || Array.isArray(item)) return null;
  let role,types;
  if(paginated) {
    if(item.type==='agentMessage') {
      if(![undefined,null,'final_answer','commentary'].includes(item.phase) || typeof item.text!=='string') return null;
      return {role:'assistant',text:item.text};
    }
    if(item.type!=='userMessage') return null;
    role='user'; types=new Set(['text']);
  } else {
    if(item.type!=='message' || !['user','assistant'].includes(item.role)
       || ![undefined,null,'final','commentary'].includes(item.channel)
       || ![undefined,null,'all'].includes(item.recipient)) return null;
    role=item.role; types=new Set(['input_text','output_text']);
  }
  if(!Array.isArray(item.content)) return null;
  const text=item.content.filter(p=>p && types.has(p.type) && typeof p.text==='string').map(p=>p.text).join('\n');
  return text?{role,text}:null;
}
export class CodexCatalog {
  constructor({codexHome,stateDir}) {
    this.codexHome=absolute(codexHome);
    this.stateDir=absolute(stateDir);
    // Registrations belong to the host, never Codex's private catalog.
    if(within(this.codexHome,this.stateDir)) throw unavailable();
  }

  _safeFile(value) {
    const file=absolute(value);
    if(!within(this.codexHome,file)) throw unavailable();
    noLinks(file);
    if(!fs.statSync(file).isFile() || pathKey(fs.realpathSync(file))!==pathKey(file)) throw unavailable();
    return file;
  }

  _state() {
    if(!fs.existsSync(this.codexHome)) return null;
    noLinks(this.codexHome);
    const names=fs.readdirSync(this.codexHome).filter(n=>/^state_\d+\.sqlite$/.test(n));
    names.sort((a,b)=>Number(b.match(/\d+/)[0])-Number(a.match(/\d+/)[0]));
    return names.length?path.join(this.codexHome,names[0]):null;
  }

  _read(file,fn) {
    const safe=this._safeFile(file);
    for(const suffix of ['-wal','-shm']) if(fs.existsSync(safe+suffix)) this._safeFile(safe+suffix);
    const db=new DatabaseSync(safe,{readOnly:true,enableLoadExtension:false});
    try { db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=200;'); return fn(db); }
    finally { db.close(); }
  }

  _metadata({cwd,archived=false,id}={}) {
    const state=this._state(); if(!state) return [];
    const selected=cwd===undefined?null:directory(cwd);
    return this._read(state,db=>{
      const columns=new Set(db.prepare('PRAGMA table_info(threads)').all().map(x=>x.name));
      const required=['id','cwd','title','archived','rollout_path','source','updated_at'];
      if(required.some(x=>!columns.has(x))) throw unavailable();
      const fields=[...required,...['created_at','agent_path','attached_thread_parent_id','history_mode','project_id'].filter(x=>columns.has(x))];
      const limits={id:200,title:1200,cwd:16384,rollout_path:16384,source:80,agent_path:200,attached_thread_parent_id:200,history_mode:80,project_id:200};
      // Native titles can be the full, multiline first prompt. Truncate at the
      // database boundary instead of treating legitimate long titles as missing threads.
      const expressions=fields.map(name=>name==='title'?'substr(title,1,300) AS title':['archived','created_at','updated_at'].includes(name)?name:
        `CASE WHEN ${name} IS NULL THEN NULL WHEN length(CAST(${name} AS BLOB))<=${limits[name]} THEN ${name} ELSE char(1) END AS ${name}`);
      const query='SELECT '+expressions.join(',')+' FROM threads WHERE '+(id?'id=?':'archived=?')+' ORDER BY updated_at DESC,id LIMIT ?';
      const rows=db.prepare(query).all(id??(archived?1:0),id?1:MAX_ROWS);
      const projectRoots=new Map();
      if(columns.has('project_id') && db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='project_roots'").get()) {
        for(const project of db.prepare('SELECT project_id,path FROM project_roots WHERE length(path)<=4096 AND length(project_id)<=200 LIMIT ?').all(MAX_PROJECTS)) {
          try { const root=directory(project.path); const roots=projectRoots.get(project.project_id)??[]; roots.push(pathKey(root)); projectRoots.set(project.project_id,roots); } catch { /* Invalid roots are unavailable. */ }
        }
      }
      const result=[];
      for(const row of rows) {
        if(!SOURCES.has(row.source) || ![undefined,null,'','/root'].includes(row.agent_path) || row.attached_thread_parent_id) continue;
        if(typeof row.id!=='string' || row.id.length>200 || typeof row.title!=='string'
           || /[\x00-\x1f]/.test(row.id)) continue;
        let root; try { root=directory(row.cwd); } catch { continue; }
        if(row.project_id!=null && (typeof row.project_id!=='string'||!row.project_id||/[\x00-\x1f]/.test(row.project_id)||
           !projectRoots.get(row.project_id)?.includes(pathKey(root)))) continue;
        if(selected && pathKey(root)!==pathKey(selected)) continue;
        result.push({id:row.id,cwd:root,title:row.title.replace(/[\x00-\x1f\x7f]+/g,' ').trim().slice(0,300),createdAt:row.created_at??null,
          ...(row.project_id?{nativeProjectId:row.project_id}:{}),
          updatedAt:row.updated_at,archived:Boolean(row.archived),parentSession:row.attached_thread_parent_id??null,
          historyMode:row.history_mode??'legacy',rolloutPath:row.rollout_path});
        if(result.length>=MAX_THREADS) break;
      }
      return result;
    });
  }

  threads(options={}) {
    try { return this._metadata(options); } catch { throw unavailable(); }
  }

  _registrations() {
    const file=path.join(this.stateDir,'projects.json');
    if(!fs.existsSync(file)) return [];
    noLinks(file);
    if(fs.statSync(file).size>MAX_ITEM) throw unavailable();
    const items=JSON.parse(fs.readFileSync(file,'utf8'));
    if(!Array.isArray(items) || items.length>MAX_PROJECTS) throw unavailable();
    return items.filter(x=>x && typeof x.id==='string' && typeof x.title==='string' && typeof x.path==='string');
  }

  projects() {
    try {
      const threads=this._metadata();
      const result=this._nativeProjects(threads).map(({rootCount,...row})=>row);
      // Local registrations and cwd-only entries are fallbacks for roots not on the desktop.
      const add=(id,title,raw)=>{
        if(typeof title!=='string' || !title.trim() || /[\x00-\x1f]/.test(title)) return;
        let root; try { root=directory(raw); } catch { return; }
        if(result.some(p=>pathKey(p.path)===pathKey(root)) || result.length>=MAX_PROJECTS) return;
        result.push({id:String(id),path:root,title:title.slice(0,200),sessionIds:workspaceSessions(threads,root)});
      };
      for(const row of this._registrations()) add(row.id,row.title,row.path);
      for(const thread of threads) if(!thread.nativeProjectId) add('cwd-'+createHash('sha256').update(pathKey(thread.cwd)).digest('hex').slice(0,24),path.basename(thread.cwd),thread.cwd);
      return result;
    } catch { throw unavailable(); }
  }

  listWorkspaces() { return this.projects(); }

  validateWorkspace(value,title) {
    const root=directory(value);
    if(typeof title!=='string'||!title.trim()||title.length>200||/[\x00-\x1f]/.test(title))throw unavailable();
    return {path:root,title:title.trim()};
  }

  nativeProjects() { return this._nativeProjects(this._metadata()); }

  // A project can have several roots and a root can have several projects.
  _nativeProjects(threads) {
    const state=this._state();if(!state)return [];
    const rows=this._read(state,db=>{
      if(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('projects','project_roots')").all().length!==2)return [];
      return db.prepare(`SELECT CASE WHEN length(CAST(p.id AS BLOB))<=200 THEN p.id END AS id,substr(p.name,1,200) AS name,
        CASE WHEN length(r.path)<=4096 THEN r.path ELSE NULL END AS path,
        (SELECT count(*) FROM project_roots roots WHERE roots.project_id=p.id) AS rootCount
        FROM projects p JOIN project_roots r ON r.project_id=p.id
        ORDER BY p.name,p.id,r.position LIMIT ?`).all(MAX_PROJECTS+1);
    });
    if(rows.length>MAX_PROJECTS)throw unavailable();
    const result=[];
    for(const row of rows){
      if(typeof row.id!=='string'||!row.id||row.id.length>200||/[\x00-\x1f]/.test(row.id))throw unavailable();
      let validated;try{validated=this.validateWorkspace(row.path,row.name)}catch{continue;}
      const key=pathKey(validated.path);
      if(result.some(p=>p.nativeProjectId===row.id && pathKey(p.path)===key))continue;
      result.push({id:row.id,nativeProjectId:row.id,...validated,rootCount:row.rootCount,
        sessionIds:workspaceSessions(threads,validated.path,row.id)});
    }
    return result;
  }

  findNativeProject(value,nativeProjectId) {
    const root=directory(value),matches=this.nativeProjects().filter(p=>pathKey(p.path)===pathKey(root));
    if(nativeProjectId!==undefined){
      const match=matches.find(p=>p.nativeProjectId===nativeProjectId);
      if(!match)throw Object.assign(Error('桌面项目已变化，请重新选择项目。'),{code:'DESKTOP_PROJECT_CHANGED'});
      return match;
    }
    if(matches.length>1)throw Object.assign(Error('该目录属于多个桌面项目，请重新查看项目列表并按序号选择。'),{code:'DESKTOP_PROJECT_AMBIGUOUS'});
    return matches[0]??null;
  }

  registerWorkspace(value,title) {
    try {
      const root=directory(value);
      if(typeof title!=='string' || !title.trim() || title.length>200 || /[\x00-\x1f]/.test(title)) throw unavailable();
      const items=this._registrations(),existing=items.find(p=>pathKey(p.path)===pathKey(root));
      const item={id:existing?.id??'local-'+randomUUID(),path:root,title:title.trim()};
      if(existing) Object.assign(existing,item); else items.push(item);
      if(items.length>MAX_PROJECTS) throw unavailable();
      noLinks(this.stateDir,true); fs.mkdirSync(this.stateDir,{recursive:true,mode:0o700}); noLinks(this.stateDir);
      const target=path.join(this.stateDir,'projects.json'),temporary=target+'.'+randomUUID()+'.tmp';
      noLinks(target,true);
      try { fs.writeFileSync(temporary,JSON.stringify(items,null,2),{flag:'wx',mode:0o600}); fs.renameSync(temporary,target); }
      finally { if(fs.existsSync(temporary)) fs.unlinkSync(temporary); }
      return {...item,sessionIds:workspaceSessions(this._metadata({cwd:root}),root)};
    } catch { throw unavailable(); }
  }

  _selected(id) {
    if(typeof id!=='string' || !id || id.length>200 || /[\x00-\x1f]/.test(id)) throw unavailable();
    const row=this._metadata({id})[0]; if(!row) throw unavailable(); return row;
  }

  readMessages(id) {
    try {
      const thread=this._selected(id); let messages=[];
      if(thread.historyMode==='paginated') {
        messages=this._read(path.join(this.codexHome,'thread_history_1.sqlite'),db=>{
          const rows=db.prepare(`SELECT CASE WHEN length(CAST(item_json AS BLOB))<=262144 THEN item_json ELSE NULL END AS item_json
            FROM thread_items WHERE thread_id=? AND item_type IN ('userMessage','agentMessage')
            ORDER BY created_at_ms DESC,rollout_ordinal DESC LIMIT ?`).all(id,MAX_MESSAGES);
          let total=0;
          return rows.map(row=>{
            if(typeof row.item_json!=='string' || (total+=Buffer.byteLength(row.item_json))>MAX_INPUT) throw unavailable();
            return visible(JSON.parse(row.item_json),true);
          }).filter(Boolean).reverse();
        });
      } else if(thread.historyMode==='legacy') {
        const raw=normalizePath(thread.rolloutPath),file=this._safeFile(path.isAbsolute(raw)?raw:path.join(this.codexHome,raw));
        if(!['sessions','archived_sessions'].some(folder=>within(path.join(this.codexHome,folder),file))
           || path.extname(file)!=='.jsonl' || fs.statSync(file).size>MAX_INPUT) throw unavailable();
        const bytes=fs.readFileSync(file);
        if(bytes.length>MAX_INPUT) throw unavailable();
        const lines=bytes.toString('utf8').split('\n'); if(lines.length>MAX_ROWS+1) throw unavailable();
        for(const line of lines) {
          if(!line.trim()) continue;
          if(Buffer.byteLength(line)>MAX_ITEM) throw unavailable();
          const event=JSON.parse(line);
          if(event?.type==='response_item') { const message=visible(event.payload,false); if(message) messages.push(message); }
          if(messages.length>MAX_MESSAGES) messages.shift();
        }
      } else throw unavailable();
      // Input records and total bytes are bounded above. Preserve complete
      // visible messages so a recap never silently loses the end of an answer.
      return messages.slice(-MAX_MESSAGES);
    } catch { throw unavailable(); }
  }

  snapshot(id) {
    try { return {...this._selected(id),messages:this.readMessages(id)}; } catch { throw unavailable(); }
  }
}
