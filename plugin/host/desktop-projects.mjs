import {spawn as spawnProcess} from 'node:child_process';
import {lstatSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const failure=(code,message)=>Object.assign(Error(message),{code});
const disconnected=()=>failure('DESKTOP_DISCONNECTED','桌面连接已变化，本次项目登记未确认；不会自动重发，请重新连接后检查项目。');
const unsupported=()=>failure('DESKTOP_PROJECT_UNSUPPORTED','当前桌面连接没有可验证的项目打开入口，请通过共享启动入口重新打开桌面。');

function checkedPath(value,directory=false){
  if(typeof value!=='string'||!path.isAbsolute(value)||/[\x00-\x1f]/.test(value))throw unsupported();
  const full=path.resolve(value);
  for(let cursor=full;;){
    const stat=lstatSync(cursor);if(stat.isSymbolicLink())throw unsupported();
    if(cursor===full&&!(directory?stat.isDirectory():stat.isFile()))throw unsupported();
    const parent=path.dirname(cursor);if(parent===cursor)break;cursor=parent;
  }
  return full;
}

/** Desktop owns project creation, its sidebar cache and folder consent. */
export class DesktopProjects {
  constructor({catalog,getConnection,spawn=spawnProcess,sleep=ms=>delay(ms),timeoutMs=30000,pollMs=250}={}){
    if(!catalog||typeof getConnection!=='function'||typeof spawn!=='function'||typeof sleep!=='function'||
      !Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>120000||!Number.isSafeInteger(pollMs)||pollMs<1||pollMs>timeoutMs)throw Error('Invalid desktop project adapter');
    Object.assign(this,{catalog,getConnection,spawn,sleep,timeoutMs,pollMs});this.pending=new Map();
  }
  registerWorkspace(value,title){
    let validated;
    try{validated=this.catalog.validateWorkspace(value,title)}catch(error){return Promise.reject(error)}
    const key=process.platform==='win32'?validated.path.toLowerCase():validated.path;
    if(this.pending.has(key))return this.pending.get(key);
    if(this.pending.size>=16)return Promise.reject(failure('DESKTOP_PROJECT_BUSY','项目登记请求过多，请稍后再试。'));
    const operation=this._register(validated).finally(()=>{if(this.pending.get(key)===operation)this.pending.delete(key)});
    this.pending.set(key,operation);return operation;
  }
  async _register({path:root}){
    const connection=this.getConnection();if(!connection?.ready)throw disconnected();
    const generation=connection.generation;
    const current=()=>{const next=this.getConnection();if(!next?.ready||next.generation!==generation)throw disconnected()};
    const existing=this.catalog.findNativeProject(root);if(existing)return existing;
    let executable,userData;
    try{
      executable=checkedPath(connection.desktopExecutable);
      if(path.extname(executable).toLowerCase()!=='.exe')throw unsupported();
      if(connection.desktopUserData!==undefined&&connection.desktopUserData!==null)userData=checkedPath(connection.desktopUserData,true);
    }catch{throw unsupported()}
    current();
    const env={...process.env};
    // A host launched from a test profile must not redirect the registered desktop.
    delete env.CODEX_ELECTRON_USER_DATA_PATH;
    delete env.CODEX_WECHAT_DESKTOP_USER_DATA;
    if(userData){env.CODEX_ELECTRON_USER_DATA_PATH=userData;env.CODEX_WECHAT_DESKTOP_USER_DATA=userData;}
    let child,launchError;
    try{
      // Electron's single-instance routing also requires the Chromium profile
      // argument; the environment variable alone can target the default window.
      const args=[...(userData?[`--user-data-dir=${userData}`]:[]),'--open-project',root];
      child=this.spawn(executable,args,{shell:false,windowsHide:true,stdio:'ignore',env});
      child.on('error',()=>{launchError=true});
      child.once('exit',code=>{if(code!==0&&code!==null)launchError=true});
      child.unref?.();
    }catch{throw failure('DESKTOP_PROJECT_LAUNCH_FAILED','无法打开桌面项目入口；项目登记未确认。')}
    // An exit code is not registration acknowledgement. Never kill the desktop
    // when consent is pending, and never replay the launch across reconnects.
    for(let elapsed=0;;){
      current();
      if(launchError)throw failure('DESKTOP_PROJECT_LAUNCH_FAILED','桌面项目入口启动失败；项目登记未确认。');
      const project=this.catalog.findNativeProject(root);if(project)return project;
      if(elapsed>=this.timeoutMs)throw failure('DESKTOP_PROJECT_PENDING','项目尚未确认登记。请在桌面端完成文件夹确认或检查项目列表，然后重试；本次不会自动重发。');
      const wait=Math.min(this.pollMs,this.timeoutMs-elapsed);await this.sleep(wait);elapsed+=wait;
    }
  }
}
