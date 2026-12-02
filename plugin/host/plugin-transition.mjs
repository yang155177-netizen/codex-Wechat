/** Freeze observations, never executable actions, across a plugin replacement. */
export class PluginTransition {
  constructor({maxEvents=2048,maxBytes=16*1024*1024,onOverflow=()=>{}}={}){
    if(!Number.isSafeInteger(maxEvents)||maxEvents<1||!Number.isSafeInteger(maxBytes)||maxBytes<1)throw Error('Invalid transition capacity')
    this.maxEvents=maxEvents;this.maxBytes=maxBytes;this.onOverflow=onOverflow
    this.active=false;this.queue=[];this.bytes=0;this.waiters=new Set();this.error=null
  }
  begin(){
    if(this.error)throw this.error
    if(this.active)throw Error('Plugin transition already in progress')
    this.active=true;let draining
    return ()=>draining??=(async()=>{
      try{
        while(this.queue.length&&!this.error){const entry=this.queue.shift();this.bytes-=entry.bytes;await entry.fn(entry.payload)}
        if(this.error)throw this.error
        this.active=false;for(const waiter of [...this.waiters])waiter.finish()
      }catch(error){this.close(error);throw error}
    })()
  }
  dispatch(fn,payload){
    if(this.error)return
    if(!this.active)return fn(payload)
    let bytes
    try{bytes=Buffer.byteLength(JSON.stringify(payload)??'null')}
    catch{this.fail(Error('Plugin observation serialization failed'));return}
    if(this.queue.length>=this.maxEvents||this.bytes+bytes>this.maxBytes){this.fail(Error('Plugin observation capacity exceeded'));return}
    this.queue.push({fn,payload,bytes});this.bytes+=bytes
  }
  wait(signal){
    if(signal?.aborted)return Promise.reject(signal.reason??Error('Request cancelled'))
    if(this.error)return Promise.reject(this.error)
    if(!this.active)return Promise.resolve()
    return new Promise((resolve,reject)=>{
      const abort=()=>waiter.finish(signal.reason??Error('Request cancelled'))
      const waiter={finish:error=>{this.waiters.delete(waiter);signal?.removeEventListener('abort',abort);error?reject(error):resolve()}}
      this.waiters.add(waiter);signal?.addEventListener('abort',abort,{once:true})
    })
  }
  fail(error){if(this.error)return;this.close(error);this.onOverflow(error)}
  close(error=Error('Plugin transition closed')){
    if(this.error)return
    this.error=error;this.queue.length=0;this.bytes=0
    for(const waiter of [...this.waiters])waiter.finish(error)
  }
}
