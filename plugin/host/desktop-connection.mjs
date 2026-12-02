import {opendir,lstat,realpath} from 'node:fs/promises';
import path from 'node:path';
import {DesktopRpc} from './desktop-rpc.mjs';

const unavailable=()=>Object.assign(Error('桌面连接暂不可用，请打开共享桌面并等待重连后重新发送；请求不会自动重发。'),{code:'DESKTOP_DISCONNECTED'});
const samePath=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;

/** Stable auxiliary facade. Each connection attempt owns only a fresh socket client. */
export class DesktopConnection {
  constructor({runtimeDir,runtimePath,rpcFactory=options=>new DesktopRpc(options),retryMs=2000,probeTimeoutMs=5000,maxCandidates=16}={}){
    if(Boolean(runtimeDir)===Boolean(runtimePath)||![runtimeDir,runtimePath].filter(Boolean).every(p=>typeof p==='string'&&path.isAbsolute(p)))throw Error('桌面连接需要一个完整运行目录或运行文件路径');
    if(!Number.isInteger(retryMs)||retryMs<1||!Number.isInteger(probeTimeoutMs)||probeTimeoutMs<1||!Number.isInteger(maxCandidates)||maxCandidates<1||maxCandidates>32)throw Error('Invalid desktop discovery limits');
    this.runtimeDir=runtimeDir;this.runtimePath=runtimePath;this.rpcFactory=rpcFactory;
    this.retryMs=retryMs;this.probeTimeoutMs=probeTimeoutMs;this.maxCandidates=maxCandidates;
    this.ownsBackend=false;this.reconnecting=true;this.ready=false;this.closed=false;this.generation=0;
    this.current=null;this.candidates=new Set();this.notifications=new Set();this.states=new Set();
    this.disconnects=new Set();this.reconnects=new Set();this.failures=new Set();this.requestHandler=null;
    this.state={state:'disconnected',status:'waiting',generation:0};
  }
  _listen(set,fn){if(typeof fn!=='function')throw TypeError('Observer must be a function');set.add(fn);return ()=>set.delete(fn);}
  onNotification(fn){return this._listen(this.notifications,fn);}
  onState(fn){return this._listen(this.states,fn);}
  onDisconnect(fn){return this._listen(this.disconnects,fn);}
  onReconnect(fn){return this._listen(this.reconnects,fn);}
  // Transient losses use onState/onDisconnect, never terminal onFailure.
  onFailure(fn){return this._listen(this.failures,fn);}
  onClose(fn){return this.onFailure(fn);}
  onRequest(fn){if(typeof fn!=='function')throw TypeError('Handler must be a function');this.requestHandler=fn;return ()=>{if(this.requestHandler===fn)this.requestHandler=null;};}
  _emit(set,value){for(const fn of [...set])try{Promise.resolve(fn(value)).catch(()=>{});}catch{}}
  _state(state){
    const next={state,status:state==='disconnected'?'waiting':state,generation:this.generation};
    if(this.state.state===next.state&&this.state.generation===next.generation)return;
    this.state=next;this._emit(this.states,next);
  }
  start(){
    if(this.closed)return Promise.reject(unavailable());
    if(!this.startPromise)this.startPromise=this._scan().then(()=>this);
    return this.startPromise;
  }
  async _paths(){
    if(this.runtimePath)return [this.runtimePath];
    const stat=await lstat(this.runtimeDir);
    if(!stat.isDirectory()||stat.isSymbolicLink()||!samePath(await realpath(this.runtimeDir),path.resolve(this.runtimeDir)))throw Error('Invalid private desktop directory');
    const files=[];let entries=0;
    for await(const entry of await opendir(this.runtimeDir)){
      if(++entries>256)throw Error('Desktop discovery limit');
      if(!/^desktop-runtime-\d+-[a-z0-9]+\.json$/.test(entry.name))continue;
      if(!entry.isFile()||entry.isSymbolicLink())continue;
      files.push(path.join(this.runtimeDir,entry.name));
      if(files.length>this.maxCandidates)throw Object.assign(Error('Desktop discovery limit'),{code:'AMBIGUOUS'});
    }
    return files;
  }
  _schedule(){
    if(this.closed||this.ready||this.timer)return;
    this.timer=setTimeout(()=>{this.timer=null;void this._scan();},this.retryMs);
    // Keep the reconnect service alive even while the desktop is closed.
  }
  async _probe(runtimePath){
    if(this.closed)return null;
    let rpc,timer;
    try{
      const stat=await lstat(runtimePath);
      if(this.closed||!stat.isFile()||stat.isSymbolicLink()||stat.size>65536||!samePath(await realpath(runtimePath),path.resolve(runtimePath)))return null;
      rpc=this.rpcFactory({runtimePath});this.candidates.add(rpc);
      await Promise.race([rpc.start(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(unavailable()),this.probeTimeoutMs);})]);
      if(this.closed||rpc.closed||!rpc.ready)throw unavailable();
      return rpc;
    }catch{
      // DesktopRpc retains socket after an authenticated HTTP upgrade even when
      // initialize says the primary is not ready. That is still a live endpoint,
      // so it must count towards ambiguity rather than silently losing selection.
      const authenticated=Boolean(rpc?.socket);
      if(rpc){await rpc.close().catch(()=>{});this.candidates.delete(rpc);}
      return authenticated?rpc:null;
    }
    finally{clearTimeout(timer);}
  }
  _scan(){
    if(this.scanPromise)return this.scanPromise;
    if(this.closed||this.ready)return Promise.resolve();
    this.scanPromise=this._discover().finally(()=>{this.scanPromise=null;this._schedule();});
    return this.scanPromise;
  }
  async _discover(){
    let results=[];
    try{
      const paths=await this._paths();
      results=(await Promise.all(paths.map(file=>this._probe(file)))).filter(Boolean);
      if(this.closed)return;
      if(results.length!==1){this._state(results.length>1?'ambiguous':'disconnected');return;}
      const rpc=results[0];
      // It may have failed after completing initialization but before other probes.
      if(rpc.closed||!rpc.ready){this._state('disconnected');return;}
      this.current=rpc;this.candidates.delete(rpc);this.generation++;this.ready=true;
      const generation=this.generation;
      rpc.onNotification(message=>{if(this.current===rpc&&this.generation===generation&&!this.closed)this._emit(this.notifications,message);});
      rpc.onRequest((...args)=>this.current===rpc&&this.generation===generation&&!this.closed?this.requestHandler?.(...args):undefined);
      rpc.onFailure(()=>this._lost(rpc));
      this._state('connected');this._emit(this.reconnects,{generation,rpc});
    }catch(error){if(!this.closed)this._state(error.code==='AMBIGUOUS'?'ambiguous':'disconnected');}
    finally{
      await Promise.all(results.filter(rpc=>rpc!==this.current).map(async rpc=>{this.candidates.delete(rpc);await rpc.close().catch(()=>{});}));
    }
  }
  _lost(rpc){
    if(this.closed||this.current!==rpc)return;
    this.current=null;this.ready=false;
    this._state('disconnected');this._emit(this.disconnects,unavailable());
    void rpc.close().catch(()=>{});this._schedule();
  }
  request(method,params={},options={}){
    if(this.closed||!this.ready||!this.current)return Promise.reject(unavailable());
    // Return the original request outcome; never retry a possibly committed mutation.
    return this.current.request(method,params,options);
  }
  subscribe(threadId){return this.request('bridge/subscribe',{threadId});}
  close(){
    if(this.closePromise)return this.closePromise;
    this.closed=true;this.ready=false;clearTimeout(this.timer);this.timer=null;
    const rpc=this.current;this.current=null;this._state('closed');
    this.closePromise=(async()=>{
      await Promise.all([...this.candidates,rpc].filter(Boolean).map(client=>client.close().catch(()=>{})));
      await this.scanPromise?.catch(()=>{});
      this.candidates.clear();this.requestHandler=null;
      for(const set of [this.notifications,this.states,this.disconnects,this.reconnects,this.failures])set.clear();
    })();
    return this.closePromise;
  }
}
