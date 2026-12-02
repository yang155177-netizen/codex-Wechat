import {open,lstat} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

const MAX_BYTES=256*1024;
export async function readConfigFile(file){
  if(typeof file!=='string'||!path.isAbsolute(file))throw Error('Invalid configuration path');
  const stat=await lstat(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>MAX_BYTES)throw Error('Invalid configuration file');
  const handle=await open(file,'r');
  try{
    const buffer=Buffer.alloc(MAX_BYTES+1);let size=0;
    for(;;){const {bytesRead}=await handle.read(buffer,size,buffer.length-size,null);size+=bytesRead;if(size>MAX_BYTES)throw Error('Configuration is too large');if(!bytesRead)break;}
    return new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,size)).replace(/^\uFEFF/,'');
  }finally{await handle.close();}
}
const stable=value=>JSON.stringify(value,(_key,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
const hostSettings=({wechat,mediaDir,...host})=>host;
const digest=text=>createHash('sha256').update(text).digest('hex');
const messages={idle:'微信配置已生效。',pending:'等待当前任务、审批和消息发送结束后更新微信配置。',applying:'正在更新微信配置。',
  invalid:'配置文件暂不可用或格式无效，继续使用当前设置。','restart-required':'宿主设置发生变化，需要重启；当前设置保持不变。',
  failed:'微信配置更新失败；未自动重发任务。请检查设置后重新保存配置。',stopped:'配置监听已停止。'};

/** Serializes configuration proposals; the embedding host owns safe plugin replacement. */
export class ConfigReload{
  constructor({file,current,read=()=>readConfigFile(file),normalize,apply,isAvailable=()=>true,intervalMs=1000,onStatus=()=>{}}={}){
    if(!current||typeof read!=='function'||typeof normalize!=='function'||typeof apply!=='function'||!Number.isInteger(intervalMs)||intervalMs<25)throw Error('Invalid reload configuration');
    Object.assign(this,{current,read,normalize,apply,isAvailable,intervalMs,onStatus});this.controller=new AbortController();this.closed=false;this.revision=0;this.failed=null;this.inflight=null;this.timer=null;
    this.requestedGeneration=0;this.activeGeneration=0;this.observed=null;
    this.status={state:'idle',revision:0,activeGeneration:0,requestedGeneration:0,activeAvailable:isAvailable(),message:messages.idle};
  }
  _status(state){
    const next={state,revision:this.revision,activeGeneration:this.activeGeneration,requestedGeneration:this.requestedGeneration,activeAvailable:this.isAvailable(),message:messages[state]};
    if(stable(next)===stable(this.status))return;
    this.status=next;try{this.onStatus({...next})}catch{}
  }
  start(){if(!this.closed&&!this.timer){this.timer=setInterval(()=>{void this.check()},this.intervalMs);this.timer.unref?.();void this.check()}return this;}
  check(){
    if(this.closed)return Promise.resolve();
    return this.inflight??=(this._check().catch(()=>{if(!this.closed)this._status('failed')}).finally(()=>{this.inflight=null}));
  }
  async _check(){
    let text,next;
    try{
      text=await this.read();if(typeof text!=='string'||Buffer.byteLength(text)>MAX_BYTES)throw Error('Invalid configuration');
      const signature=digest(text);
      if(signature!==this.observed){if(this.observed!==null)this.requestedGeneration++;this.observed=signature;}
      next=this.normalize(JSON.parse(text));
      if(this.requestedGeneration===0&&stable(next)!==stable(this.current))this.requestedGeneration++;
    }
    catch{if(!this.closed)this._status('invalid');return;}
    if(this.closed)return;
    const signature=digest(text);
    if(stable(next)===stable(this.current)&&this.isAvailable()){this.failed=null;this.activeGeneration=this.requestedGeneration;this._status('idle');return;}
    if(stable(hostSettings(next))!==stable(hostSettings(this.current))){this._status('restart-required');return;}
    if(this.failed===signature){this._status('failed');return;}
    const stillCurrent=async()=>{
      if(this.closed)return false;
      try{return digest(await this.read())===signature&&!this.closed}catch{return false}
    };
    this._status('applying');
    try{
      const accepted=await this.apply(next,{signal:this.controller.signal,stillCurrent});
      if(this.closed)return;
      if(!accepted){this._status('pending');return;}
      this.current=next;this.revision++;this.activeGeneration=this.requestedGeneration;this.failed=null;this._status('idle');
    }catch{if(!this.closed){this.failed=signature;this._status('failed')}}
  }
  async close(){
    this.closed=true;clearInterval(this.timer);this.timer=null;this.controller.abort();
    await this.inflight;this._status('stopped');
  }
}
