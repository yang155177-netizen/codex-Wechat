import {createHash} from 'node:crypto';

const MAX_BODY=64*1024,MAX_RESULT=1024*1024;
export const MCP_VERSIONS=['2024-11-05','2025-03-26','2025-06-18'];
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const fail=message=>{throw new Error(message);};
const aliases={thread:['openai/threadId','openai/thread_id','codexThreadId','codex_thread_id','threadId','thread_id'],turn:['openai/turnId','openai/turn_id','codexTurnId','codex_turn_id','turnId','turn_id'],call:['openai/toolCallId','openai/tool_call_id','codexCallId','codex_call_id','callId','call_id']};

/** Only native stdio request metadata is identity. Arguments and process environment are never identity. */
export function nativeCallIdentity(meta) {
  if(!object(meta))fail('Missing native metadata');
  const sources=[meta];
  if(Object.hasOwn(meta,'x-codex-turn-metadata')){
    let turn=meta['x-codex-turn-metadata'];
    if(typeof turn==='string'){try{turn=JSON.parse(turn);}catch{fail('Invalid turn metadata');}}
    if(!object(turn))fail('Invalid turn metadata');sources.push(turn);
  }
  const result={};
  for(const [kind,keys] of Object.entries(aliases)){
    const values=[];
    for(const source of sources){
      for(const key of keys)if(Object.hasOwn(source,key))values.push(source[key]);
      if(Object.hasOwn(source,kind)){
        if(!object(source[kind])||!Object.hasOwn(source[kind],'id'))fail('Invalid native metadata');
        values.push(source[kind].id);
      }
    }
    if(!values.length||values.some(v=>typeof v!=='string'||!v.trim()||v.length>512)||new Set(values).size!==1)fail('Missing or conflicting native identity');
    result[kind+'Id']=values[0];
  }
  return result;
}
const stable=value=>Array.isArray(value)?'['+value.map(stable).join(',')+']':object(value)?'{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+stable(value[k])).join(',')+'}':JSON.stringify(value);
function scope(host,{threadId,turnId}){
  if(host.closed)fail('Host unavailable');
  let matches=[...host.live].filter(([alias])=>host.saved?.[alias]?.nativeId===threadId);
  if(matches.length===0){
    const proof=host.children?.resolve(threadId,turnId);
    if(proof){matches=[...host.live].filter(([alias,agent])=>agent===proof.owner&&host.saved?.[alias]?.nativeId===proof.rootThreadId);turnId=proof.rootTurnId;}
  }
  if(matches.length!==1)fail('Native thread is not uniquely bound');
  const [alias,agent]=matches[0],turn=agent.active;
  if(!turn||turn.nativeId!==turnId||turn.cancelled||turn.abort?.signal.aborted)fail('Native turn is inactive');
  return {alias,agent,turn};
}
function readBody(req){
  return new Promise((resolve,reject)=>{
    let size=0,done=false;const chunks=[];
    const finish=(error,value)=>{if(done)return;done=true;clearTimeout(timer);req.off('data',data);req.off('end',end);req.off('aborted',aborted);req.off('error',aborted);if(error){req.resume();reject(error);}else resolve(value);};
    const timer=setTimeout(()=>finish(Object.assign(Error('Read timed out'),{status:408})),15000);
    const data=chunk=>{size+=chunk.length;if(size>MAX_BODY)finish(Object.assign(Error('Request too large'),{status:413}));else chunks.push(chunk);};
    const end=()=>{try{finish(null,JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks))));}catch{finish(Error('Invalid JSON'));}};
    const aborted=()=>finish(Error('Request aborted'));
    req.on('data',data);req.once('end',end);req.once('aborted',aborted);req.once('error',aborted);
  });
}

/** Authenticated local hop from the globally configured stdio adapter. */
export function registerDesktopMcp(ctx,host,_web,{maxCalls=256}={}){
  if(!Number.isSafeInteger(maxCalls)||maxCalls<1||maxCalls>4096)throw Error('Invalid call capacity');
  const registry=ctx.get('webServer');if(!registry?.register)throw Error('Desktop MCP requires local web host');
  const calls=new Map();let active=true;
  const unregister=registry.register({kind:'prefix',path:'/desktop-mcp',handler:async(req,res)=>{
    const send=(status,body)=>{if(res.destroyed||res.writableEnded)return;res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(body));};
    const error=(status,id,code,message)=>send(status,{jsonrpc:'2.0',id,error:{code,message}});
    let id=null;
    try{
      let rejection=503;
      try{const connection=ctx.get('connection');if(typeof connection?.requestRejection==='function')rejection=connection.requestRejection(req);}catch{rejection=403;}
      if(rejection!==undefined){error(Number.isInteger(rejection)?rejection:403,null,-32000,'Authentication required');return;}
      if(!active){error(503,null,-32000,'Desktop MCP unavailable');return;}
      if(new URL(req.url,'http://127.0.0.1').pathname!=='/desktop-mcp'){error(404,null,-32600,'Unknown endpoint');return;}
      if(req.method!=='POST'){res.setHeader('Allow','POST');error(405,null,-32600,'Only POST supported');return;}
      if(Number(req.headers['content-length']??0)>MAX_BODY){req.resume();error(413,null,-32600,'Request too large');return;}
      if(String(req.headers['content-type']??'').split(';')[0].trim().toLowerCase()!=='application/json'){req.resume();error(415,null,-32600,'JSON required');return;}
      const request=await readBody(req);
      if(!object(request)||request.jsonrpc!=='2.0'||typeof request.method!=='string'||request.params!==undefined&&!object(request.params)){error(400,null,-32600,'Invalid request');return;}
      if(!Object.hasOwn(request,'id')){
        if(['notifications/initialized','notifications/cancelled'].includes(request.method)){res.writeHead(202);res.end();return;}
        error(400,null,-32600,'Request id required');return;
      }
      if(typeof request.id!=='string'&&!Number.isSafeInteger(request.id)){error(400,null,-32600,'Invalid request id');return;}
      id=request.id;const {method,params={}}=request;
      // Keep native identity and deduplication checks after readiness. Only
      // observations are replayed by the host; each action executes at most once.
      while(host.pluginTransition?.active){
        const abort=new AbortController(),cancel=()=>abort.abort();res.once('close',cancel);
        try{if(res.destroyed)abort.abort();await host.waitPluginReady(abort.signal);}
        finally{res.off('close',cancel);}
      }
      if(!active||host.closed||res.destroyed)throw Error('Bridge closed');
      const reply=result=>{const body={jsonrpc:'2.0',id,result};if(Buffer.byteLength(JSON.stringify(body))>MAX_RESULT)error(200,id,-32603,'Result exceeds size limit');else send(200,body);};
      if(!active)throw Error('Bridge closed');
      if(method==='initialize'){reply({protocolVersion:MCP_VERSIONS.includes(params.protocolVersion)?params.protocolVersion:MCP_VERSIONS.at(-1),capabilities:{tools:{listChanged:false}},serverInfo:{name:'codex-wechat-desktop',version:'0.6.0'}});return;}
      if(method==='ping'){reply({});return;}
      if(method==='tools/list'){reply({tools:[...host.tools.values()].map(tool=>({name:tool.name,description:tool.description??'',inputSchema:tool.parameters??{type:'object',properties:{}}}))});return;}
      if(method!=='tools/call'){error(200,id,-32601,'Method unsupported');return;}
      const identity=nativeCallIdentity(params._meta),bound=scope(host,identity);
      if(typeof params.name!=='string'||!host.tools.has(params.name)||params.arguments!==undefined&&!object(params.arguments))throw Error('Invalid tool arguments');
      const args=params.arguments??{};
      // Release only records whose native turn has ended. Active retries remain protected at capacity.
      for(const [key,record] of calls){if(!record.settled)continue;try{if(scope(host,record.identity).turn!==record.turn)calls.delete(key);}catch{calls.delete(key);}}
      const key=JSON.stringify([identity.threadId,identity.turnId,identity.callId]);
      const fingerprint=createHash('sha256').update(stable([params.name,args])).digest('hex');
      let record=calls.get(key);
      if(record){if(record.fingerprint!==fingerprint)throw Error('Conflicting call identity');}
      else{
        if(calls.size>=maxCalls)throw Error('Call capacity reached');
        if(res.destroyed)return;
        record={identity,turn:bound.turn,fingerprint,controller:new AbortController(),waiters:new Set()};calls.set(key,record);
      }
      // Attach before invoking: a closed last waiter cancels only this tool scope.
      // Identical retries share that scope; a cancelled record never starts again.
      record.waiters.add(res);
      const disconnected=()=>{
        record.waiters.delete(res);
        if(!res.writableEnded&&!record.settled&&!record.waiters.size)record.controller.abort();
      };
      res.once('close',disconnected);
      if(res.destroyed)disconnected();
      if(!record.promise){
        record.promise=(async()=>{
          try{
            // No asynchronous gap between the final ownership check and host invocation.
            if(!active||res.destroyed||record.controller.signal.aborted||scope(host,identity).turn!==bound.turn)throw Error('Turn changed or request cancelled');
            const text=String(await host.callTool(bound.alias,params.name,args,{signal:record.controller.signal}));
            if(record.controller.signal.aborted)throw Error('Tool request cancelled');
            if(Buffer.byteLength(JSON.stringify(text))>MAX_RESULT-256)throw Error('Result too large');
            return {content:[{type:'text',text}],isError:false};
          }catch{return {content:[{type:'text',text:'Tool execution failed or was refused'}],isError:true};}
        })().finally(()=>{record.settled=true;});
      }
      try{reply(await record.promise);}finally{res.off('close',disconnected);record.waiters.delete(res);}
    }catch(err){error(err.status??200,id,-32602,'Desktop tool request invalid or unavailable');}
  }});
  return ()=>{active=false;unregister?.();for(const record of calls.values())if(!record.settled)record.controller.abort();calls.clear();};
}
