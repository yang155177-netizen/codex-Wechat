import http from 'node:http';
import path from 'node:path';
import {lstatSync,readFileSync} from 'node:fs';
import {CodexRpc} from './rpc.mjs';
import {jsonLineChannel} from './desktop-proxy.mjs';

/** Auxiliary connection only. It never starts, reconfigures or terminates Codex. */
export class DesktopRpc extends CodexRpc {
  constructor({runtimePath,onRequest}={}) {
    super({onRequest});this.runtimePath=runtimePath;this.ownsBackend=false;
    this.socket=null;this.wire=null;this.connectionRequest=null;this.nativeRequests=new Map();
  }

  async _start() {
    try {
      if(typeof this.runtimePath!=='string')throw Error('Invalid desktop runtime configuration');
      const stat=lstatSync(this.runtimePath);
      if(!stat.isFile()||stat.isSymbolicLink()||stat.size>65536)throw Error('Invalid desktop runtime configuration');
      const runtime=JSON.parse(readFileSync(this.runtimePath,'utf8'));
      if(runtime.version!==1||!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(runtime.origin)||!Number.isInteger(Number(new URL(runtime.origin).port))||!/^[a-f0-9]{64}$/.test(runtime.token))throw Error('Invalid desktop runtime endpoint configuration');
      await new Promise((resolve,reject)=>{
        const request=this.connectionRequest=http.request(runtime.origin+'/rpc',{headers:{Connection:'Upgrade',Upgrade:'codex-wechat',Authorization:'Bearer '+runtime.token}});
        const timer=setTimeout(()=>{request.destroy();reject(Error('Desktop bridge connection timed out'));},5000);
        const fail=()=>{clearTimeout(timer);reject(Error('Desktop bridge connection rejected'));};
        request.once('error',fail);
        request.once('response',response=>{response.resume();fail();});
        request.once('upgrade',(response,socket,head)=>{
          clearTimeout(timer);
          if(this.closed||response.statusCode!==101||response.headers.upgrade?.toLowerCase()!=='codex-wechat'){socket.destroy();fail();return;}
          this.socket=socket;
          this.wire=jsonLineChannel(socket,socket,m=>this._dispatch(m),e=>this._fail(e));
          socket.once('close',()=>{if(!this.closed)this._fail(Error('Desktop bridge connection closed'));});
          socket.once('end',()=>{if(!this.closed)this._fail(Error('Desktop bridge connection ended'));});
          if(head.length)socket.unshift(head);
          resolve();
        });
        request.end();
      });
      const result=await this._request('initialize',{clientInfo:{name:'codex_wechat_auxiliary',version:'0.6.0'},capabilities:{experimentalApi:true}});
      if(this.closed)throw this.failure??Error('Desktop bridge closed during initialization');
      const absolute=value=>typeof value==='string'&&value.length<=32767&&!value.includes('\0')&&path.isAbsolute(value);
      this.desktopLaunch=absolute(runtime.desktopExecutable)&&(runtime.desktopUserData===undefined||absolute(runtime.desktopUserData))?
        {desktopExecutable:runtime.desktopExecutable,...(runtime.desktopUserData===undefined?{}:{desktopUserData:runtime.desktopUserData})}:null;
      this.ready=true;return result;
    }catch(error){this._fail(error);throw error;}
  }

  subscribe(threadId){return this.request('bridge/subscribe',{threadId});}
  _send(message){
    if(this.closed||!this.wire)throw this.failure??Error('Desktop bridge connection closed');
    this.wire.send(message);
  }

  _dispatch(message){
    if(message?.method==='serverRequest/resolved')this._retire(message.params?.requestId);
    if(message?.method==='turn/completed'||message?.method==='thread/closed'){
      const threadId=message.params?.threadId??message.params?.thread?.id;
      const turnId=message.params?.turnId??message.params?.turn?.id;
      for(const [id,r] of this.nativeRequests)if(r.params.threadId===threadId&&
        (message.method==='thread/closed'||r.params.turnId===turnId))this._retire(id);
    }
    super._dispatch(message);
  }
  _retire(id){this.nativeRequests.delete(id);this.serverRequests.delete(id);}

  async _serverRequest(method,params,id){
    if(this.serverRequests.has(id)||this.serverRequests.size>=256){this._fail(Error('Desktop bridge native request limit'));return;}
    // No auxiliary handler means leave the native desktop request untouched.
    if(!this.requestHandler)return;
    const record={params};this.nativeRequests.set(id,record);this.serverRequests.add(id);
    try{
      const result=await this.requestHandler(method,params,id);
      if(result!==undefined&&!this.closed&&this.nativeRequests.get(id)===record)this._send({id,result});
    }catch{
      // An auxiliary UI failure or disconnect must never reject a desktop approval.
    }finally{if(this.nativeRequests.get(id)===record)this._retire(id);}
  }

  async _terminate(){
    this.nativeRequests.clear();this.serverRequests.clear();
    this.wire?.close();this.socket?.destroy();this.connectionRequest?.destroy();
  }
}
