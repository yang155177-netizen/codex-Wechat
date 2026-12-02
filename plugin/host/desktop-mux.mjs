const own=(o,k)=>Object.hasOwn(o,k);
const object=o=>o!==null&&typeof o==='object'&&!Array.isArray(o);
const validId=id=>typeof id==='string'||(typeof id==='number'&&Number.isFinite(id));
const scope=p=>typeof p?.threadId==='string'?p.threadId:typeof p?.thread?.id==='string'?p.thread.id:null;
const approvals=new Set(['item/commandExecution/requestApproval','item/fileChange/requestApproval']);
const question='item/tool/requestUserInput';
const readMethods=new Set(['model/list','thread/read','thread/list']);
const turnFields=new Map([
  ['turn/start',new Set(['threadId','input'])],
  ['turn/steer',new Set(['threadId','input','expectedTurnId'])],
  ['turn/interrupt',new Set(['threadId','turnId'])],
]);
const nativeId=id=>typeof id==='string'&&id.length>0&&id.length<=256;
const efforts=new Set(['none','minimal','low','medium','high','xhigh','max','ultra']);
function validSettings(p) {
  if(!object(p)||!nativeId(p.threadId)||Object.keys(p).length<2||Object.keys(p).some(k=>!['threadId','model','effort','sandboxPolicy','approvalPolicy','permissions','approvalsReviewer'].includes(k)))return false;
  if(own(p,'model')&&(!nativeId(p.model)||p.model.trim()!==p.model||/[\s\x00-\x1f]/.test(p.model)))return false;
  if(own(p,'effort')&&!efforts.has(p.effort))return false;
  if(own(p,'permissions')||own(p,'approvalsReviewer'))return Object.keys(p).length===4&&
    [':read-only',':workspace',':danger-full-access'].includes(p.permissions)&&p.approvalsReviewer==='user'&&
    p.approvalPolicy===(p.permissions===':danger-full-access'?'never':'on-request');
  if(own(p,'sandboxPolicy')||own(p,'approvalPolicy')) {
    if(own(p,'model')||own(p,'effort'))return false;
    const x=p.sandboxPolicy;if(!object(x))return false;
    const keys=Object.keys(x);
    if(!((x.type==='readOnly'&&keys.length===1&&p.approvalPolicy==='on-request')||
      (x.type==='workspaceWrite'&&keys.length===2&&x.networkAccess===false&&p.approvalPolicy==='on-request')||
      (x.type==='dangerFullAccess'&&keys.length===1&&p.approvalPolicy==='never')))return false;
  }
  return true;
}
function spawnProof(m) {
  const p=m.params,i=p?.item;
  return m.method==='item/completed'&&i?.type==='collabAgentToolCall'&&i.tool==='spawnAgent'&&i.status==='completed'&&
    nativeId(p.threadId)&&nativeId(p.turnId)&&nativeId(i.id)&&i.senderThreadId===p.threadId&&
    Array.isArray(i.receiverThreadIds)&&i.receiverThreadIds.length>0&&i.receiverThreadIds.length<=64&&i.receiverThreadIds.every(nativeId);
}
// Only the native one-time MCP tool gate is mirrored. General forms, URL
// elicitations and permission-management requests remain desktop-only.
function mcpToolApproval(request) {
  const p=request.params,meta=p?._meta,schema=p?.requestedSchema;
  return request.method==='mcpServer/elicitation/request'&&p?.mode==='form'&&
    typeof p.serverName==='string'&&p.serverName.length>0&&object(meta)&&
    meta.codex_approval_kind==='mcp_tool_call'&&typeof meta.tool_name==='string'&&meta.tool_name.length>0&&
    own(meta,'tool_params')&&object(meta.tool_params)&&object(schema)&&schema.type==='object'&&
    Object.keys(schema).length===2&&object(schema.properties)&&Object.keys(schema.properties).length===0;
}
const mirrored=request=>approvals.has(request.method)||request.method===question||mcpToolApproval(request);

function validAnswer(request,result) {
  if(!object(result))return false;
  if(mcpToolApproval(request))return Object.keys(result).length===2&&own(result,'action')&&own(result,'content')&&
    ((result.action==='accept'&&object(result.content)&&Object.keys(result.content).length===0)||
      (['decline','cancel'].includes(result.action)&&result.content===null));
  if(approvals.has(request.method)) {
    const allowed=request.params?.availableDecisions;
    return Object.keys(result).length===1&&['accept','decline','cancel'].includes(result.decision)&&
      (!Array.isArray(allowed)||allowed.includes(result.decision));
  }
  if(request.method!==question||Object.keys(result).length!==1||!object(result.answers))return false;
  const questions=request.params?.questions;
  if(!Array.isArray(questions)||questions.length===0)return false;
  const ids=questions.map(q=>q.id);
  return ids.every(id=>typeof id==='string')&&new Set(ids).size===ids.length&&
    Object.keys(result.answers).length===ids.length&&ids.every(id=>own(result.answers,id)&&
      object(result.answers[id])&&Object.keys(result.answers[id]).length===1&&
      Array.isArray(result.answers[id].answers)&&result.answers[id].answers.every(a=>typeof a==='string'));
}

/** Transport-independent routing. Outer transport authenticates before connectAux and
 * bounds framing/backpressure. Call sweep periodically. Only desktop owns backend lifetime.
 * Descendants require completed native spawnAgent proofs in active parent turns.
 * Derived observation never grants auxiliary turn control or backend ownership.
 */
export function createDesktopMux({sendPrimary,sendBackend,maxPeers=8,maxPending=1024,
  maxAuxPending=256,maxPeerPending=64,
  maxServerRequests=256,maxMessageBytes=4*1024*1024,maxSubscriptions=64,
  maxCachedItems=256,maxCachedItemBytes=16*1024*1024,
  maxChildRecords=256,maxChildMetadataBytes=16*1024*1024,
  requestTimeoutMs=120000,now=Date.now}={}) {
  if(typeof sendPrimary!=='function'||typeof sendBackend!=='function')throw new TypeError('Message callbacks required');
  for(const value of [maxPeers,maxPending,maxAuxPending,maxPeerPending,maxServerRequests,maxMessageBytes,maxSubscriptions,maxCachedItems,maxCachedItemBytes,maxChildRecords,maxChildMetadataBytes,requestTimeoutMs])
    if(!Number.isSafeInteger(value)||value<1)throw new TypeError('Limits must be positive integers');
  const peers=new Set(), pending=new Map(), server=new Map();
  const settings=new Map();
  const items=new Map();let cachedItemBytes=0;
  const turns=new Map(),proofs=new Map(),retired=new Map();
  let childBytes=0,childRoutingDisabled=false;
  const auxPendingLimit=Math.min(maxAuxPending,maxPending-1);
  const primaryPeer={send:sendPrimary,ids:new Map(),primary:true};
  // Internal verification is auxiliary traffic: it shares auxiliary quotas and
  // cannot consume the desktop's reserved request/transport capacity.
  const verificationPeer={key:'verify',send:()=>{},ids:new Map(),primary:false};
  let sequence=0n,peerSequence=0n,initResult,initSucceeded=false,initialized=false;
  function observeSettings(threadId,value) {
    if(!nativeId(threadId)||!object(value))return;
    const result={};
    if(nativeId(value.model))result.model=value.model;
    const effort=value.effort??value.reasoningEffort;if(efforts.has(effort))result.effort=effort;
    if(['on-request','never','untrusted','on-failure'].includes(value.approvalPolicy))result.approvalPolicy=value.approvalPolicy;
    if(['user','auto_review','guardian_subagent'].includes(value.approvalsReviewer))result.approvalsReviewer=value.approvalsReviewer;
    const profile=value.activePermissionProfile;
    if(profile===null)result.activePermissionProfile=null;
    else if(object(profile)&&nativeId(profile.id))result.activePermissionProfile={id:profile.id,...(profile.extends===null||nativeId(profile.extends)?{extends:profile.extends}:{})};
    const policy=value.sandboxPolicy??value.sandbox;
    if(object(policy)&&['readOnly','workspaceWrite','dangerFullAccess','externalSandbox'].includes(policy.type)&&Buffer.byteLength(JSON.stringify(policy))<=8192)result.sandboxPolicy=JSON.parse(JSON.stringify(policy));
    if(!Object.keys(result).length)return;
    settings.delete(threadId);while(settings.size>=maxSubscriptions)settings.delete(settings.keys().next().value);
    settings.set(threadId,result);
  }
  function disconnect(peer) {
    peers.delete(peer);peer.closed=true;peer.subscriptions.clear();peer.busy.clear();peer.derived.clear();peer.proofs.clear();
    for(const [id,p] of pending)if(p.peer===peer)pending.delete(id);
    peer.ids.clear();
    for(const s of server.values())s.recipients.delete(peer);
  }
  function send(peer,m) {
    if(peer.primary){peer.send(m);return;}
    if(peer.closed)return;
    try {peer.send(m);}catch {disconnect(peer);}
  }
  function error(peer,id,code,message) {send(peer,{id,error:{code,message}});}
  function visible(peer,threadId) {return peer.subscriptions.has(threadId)||peer.derived.has(threadId);}
  function removeDerived(peer,threadId) {
    const removed=new Set([threadId]);let changed;
    do {changed=false;for(const [id,d] of peer.derived)if(removed.has(id)||removed.has(d.parent)){
      peer.derived.delete(id);removed.add(id);changed=true;
    }}while(changed);
    for(const s of server.values())if(removed.has(s.threadId)&&!peer.subscriptions.has(s.threadId))s.recipients.delete(peer);
    // Proof markers are bounded by the ledger and can safely be replayed on a new chain.
    for(const [key,p] of proofs)if(removed.has(p.message.params.threadId))peer.proofs.delete(key);
  }
  function disableChildren() {
    childRoutingDisabled=true;turns.clear();proofs.clear();retired.clear();childBytes=0;
    for(const peer of peers){for(const id of [...peer.derived.keys()])removeDerived(peer,id);peer.proofs.clear();}
  }
  function storeChild(map,key,value) {
    if(childRoutingDisabled)return false;
    const bytes=Buffer.byteLength(key)+Buffer.byteLength(JSON.stringify(value));
    // Retirement history is a FIFO replay guard, never a reservation of active
    // capacity. The native stream is ordered; after old guards are evicted a
    // proof still needs an observed, currently active parent turn to authorize.
    deleteChild(map,key);
    const full=()=>turns.size+proofs.size+retired.size+1>maxChildRecords||childBytes+bytes>maxChildMetadataBytes;
    while(full()&&retired.size)deleteChild(retired,retired.keys().next().value);
    if(full()){
      if(map!==retired)disableChildren(); // Exhaustion of active metadata fails closed.
      return false;
    }
    childBytes+=bytes;map.set(key,{...value,bytes});return true;
  }
  function deleteChild(map,key) {const value=map.get(key);if(value){childBytes-=value.bytes;map.delete(key);}}
  function observeChildren(m) {
    if(childRoutingDisabled)return;
    const p=m.params,threadId=scope(p),turnId=p?.turn?.id??p?.turnId;
    if(m.method==='turn/started'&&nativeId(threadId)&&nativeId(turnId)){
      if(retired.has(JSON.stringify([threadId,turnId])))return;
      const previous=turns.get(threadId);
      if(previous&&previous.turnId!==turnId){
        // Ambiguous overlapping turns cannot safely authorize descendant ownership.
        disableChildren();return;
      }
      storeChild(turns,threadId,{turnId,message:m});
    } else if(m.method==='item/completed'&&p?.item?.type==='subAgentActivity'&&
      ['started','interacted'].includes(p.item.kind)&&nativeId(threadId)&&nativeId(p.turnId)&&
      nativeId(p.item.agentThreadId)&&p.item.agentThreadId!==threadId&&turns.get(threadId)?.turnId===p.turnId) {
      const childThreadId=p.item.agentThreadId;
      const key=JSON.stringify(['source',threadId,p.turnId,childThreadId]);
      if(proofs.has(key)||[...pending.values()].some(entry=>entry.verification?.key===key))return;
      const verification={key,threadId,turnId:p.turnId,childThreadId};
      try {forward(verificationPeer,{id:key,method:'thread/read',params:{threadId:childThreadId,includeTurns:false}},undefined,verification);}
      catch {/* A pre-enqueue auxiliary transport rejection drops verification only. */}
    } else if(spawnProof(m)) {
      if(retired.has(JSON.stringify([threadId,p.turnId])))return;
      storeChild(proofs,JSON.stringify([threadId,p.turnId,p.item.id]),{message:m});
    } else if(m.method==='turn/completed'||m.method==='thread/closed'){
      const current=turns.get(threadId);
      if(m.method==='thread/closed'||current?.turnId===turnId)deleteChild(turns,threadId);
      for(const [key,proof] of proofs)if(proof.message.params.threadId===threadId&&
        (m.method==='thread/closed'||proof.message.params.turnId===turnId)){
        deleteChild(proofs,key);for(const peer of peers)peer.proofs.delete(key);
      }
      if(nativeId(threadId)&&nativeId(turnId??current?.turnId))storeChild(retired,JSON.stringify([threadId,turnId??current.turnId]),{});
    }
  }
  function expandChildren(peer) {
    if(childRoutingDisabled||peer.closed)return;
    let changed;
    do {
      changed=false;
      for(const [key,proof] of proofs){
        const p=proof.message.params;
        if(peer.closed||peer.proofs.has(key)||!visible(peer,p.threadId)||turns.get(p.threadId)?.turnId!==p.turnId)continue;
        const children=[...new Set(proof.message.method==='bridge/childVerified'?[p.childThreadId]:p.item.receiverThreadIds)];
        // Explicitly selected chats are never reassigned through a spawn claim.
        if(children.some(id=>id===p.threadId||[...peers].some(other=>other.subscriptions.has(id))||peer.derived.has(id)))continue;
        if(peer.derived.size+children.length>maxChildRecords){disableChildren();return;}
        const parent=peer.derived.get(p.threadId);
        const root=parent?.root??p.threadId,rootTurn=parent?.rootTurn??p.turnId;
        if(turns.get(root)?.turnId!==rootTurn)continue;
        peer.proofs.add(key);send(peer,proof.message);
        if(peer.closed||turns.get(root)?.turnId!==rootTurn)continue;
        for(const id of children){
          peer.derived.set(id,{root,rootTurn,parent:p.threadId});changed=true;
          const turn=turns.get(id);if(turn)send(peer,turn.message);
          replayPending(peer,id);
        }
      }
    }while(changed&&!childRoutingDisabled);
  }
  function itemKey(threadId,turnId,itemId) {
    return [threadId,turnId,itemId].every(v=>typeof v==='string'&&v.length)?JSON.stringify([threadId,turnId,itemId]):null;
  }
  function removeItem(key) {
    const item=items.get(key);if(item){cachedItemBytes-=item.bytes;items.delete(key);}
  }
  function cacheItem(m) {
    const threadId=scope(m.params),turnId=m.params?.turnId;
    const key=itemKey(threadId,turnId,m.params?.item?.id);if(!key)return;
    removeItem(key);
    const bytes=Buffer.byteLength(JSON.stringify(m));if(bytes>maxCachedItemBytes)return;
    while(items.size>=maxCachedItems||cachedItemBytes+bytes>maxCachedItemBytes)removeItem(items.keys().next().value);
    items.set(key,{message:m,bytes,threadId,turnId});cachedItemBytes+=bytes;
  }
  function replayPending(peer,threadId) {
    for(const [id,s] of server){
      if(peer.closed||!visible(peer,threadId))return;
      if(s.answered||s.threadId!==threadId||s.recipients.has(peer)||!mirrored(s.message))continue;
      const params=s.message.params;
      if(!peer.subscriptions.has(threadId)&&turns.get(threadId)?.turnId!==params?.turnId)continue;
      const item=items.get(itemKey(threadId,params?.turnId,params?.itemId));
      // Missing/evicted previews are never reconstructed or represented as complete.
      // Consumers must decline file approvals if the native item preview is unavailable.
      if(item)send(peer,item.message);
      // A callback may synchronously resolve a request while receiving its preview.
      if(peer.closed||s.answered||server.get(id)!==s)continue;
      s.recipients.add(peer);send(peer,s.message);
    }
  }
  function finish(id,p) {pending.delete(id);p.peer.ids.delete(p.originalId);}
  function sweep() {
    const time=now();
    // Primary requests and native approvals have native lifetimes: never expire them
    // merely because a transport timeout elapsed. A timed-out auxiliary request may
    // still execute natively; its late response is discarded, never reassigned.
    for(const [id,p] of pending)if(!p.peer.primary&&time-p.started>=requestTimeoutMs){
      finish(id,p);error(p.peer,p.originalId,-32002,'Auxiliary request timed out; native operation may still complete');
    }
  }
  function forward(peer,m,subscription,verification,cancellation) {
    if(peer.ids.has(m.id)){error(peer,m.id,-32600,'Duplicate active request ID');return;}
    if(!peer.primary&&(peer.ids.size>=maxPeerPending||pending.size-primaryPeer.ids.size>=auxPendingLimit)){
      error(peer,m.id,-32003,'Auxiliary pending request limit reached');return;
    }
    if(pending.size>=maxPending){error(peer,m.id,-32003,'Pending request limit reached');return;}
    const id=`bridge:${peer.primary?'primary':peer.key}:${++sequence}`;
    const p={peer,originalId:m.id,method:m.method,afterInitialize:initSucceeded,threadId:scope(m.params),subscription,verification,cancellation,started:now()};
    pending.set(id,p);peer.ids.set(m.id,id);
    try {sendBackend({...m,id},{primary:peer.primary===true});}catch(e){finish(id,p);throw e;}
  }
  function cancelNext(peer,state) {
    if(peer.closed)return;
    const completed=retired.has(JSON.stringify([state.threadId,state.turnId]));
    if(!peer.subscriptions.has(state.threadId)||(!completed&&turns.get(state.threadId)?.turnId!==state.turnId)){
      error(peer,state.id,-32001,'Root turn is no longer active; cancellation stopped');return;
    }
    for(const [threadId,d] of peer.derived){
      const turnId=turns.get(threadId)?.turnId,key=JSON.stringify([threadId,turnId]);
      if(!completed&&d.root===state.threadId&&d.rootTurn===state.turnId&&turnId&&!state.targets.has(key)){
        if(state.targets.size>=maxChildRecords){error(peer,state.id,-32003,'Child cancellation limit reached');return;}
        state.targets.set(key,{threadId,turnId});
      }
    }
    // Explicit cancellation authorizes these exact child turns even if the root
    // finishes during a previous interrupt. Never follow a replacement child turn.
    let target;
    for(const [key,candidate] of state.targets)if(!state.attempted.has(key)&&turns.get(candidate.threadId)?.turnId===candidate.turnId&&
      ![...peers].some(other=>other.subscriptions.has(candidate.threadId))){target=candidate;state.attempted.add(key);break;}
    if(!target&&completed){send(peer,{id:state.id,result:{}});return;}
    state.root=!target;
    target??={threadId:state.threadId,turnId:state.turnId};
    try {forward(peer,{id:state.id,method:'turn/interrupt',params:target},undefined,undefined,state);}
    catch {error(peer,state.id,-32003,'Cancellation could not be queued; desktop remains connected');}
  }
  function answer(peer,m) {
    const s=server.get(m.id);
    if(!s||s.answered||(!peer.primary&&!s.recipients.has(peer)))return;
    if(!peer.primary&&(!own(m,'result')||own(m,'error')||!validAnswer(s.message,m.result)))return;
    // Keep mirrored recipients until native resolution so the losing UI also closes.
    // These entries share the bounded server map and are retired on turn/thread end.
    s.answered=true;
    if(!mirrored(s.message))server.delete(m.id);
    try {sendBackend(m,{primary:peer.primary===true});}catch(e){
      // Transport rejects auxiliary writes before enqueueing; keep desktop able to answer.
      s.answered=false;server.set(m.id,s);throw e;
    }
  }
  function receive(peer,m) {
    if(peer.closed||!object(m))return;
    if(!peer.primary){
      let bytes;try {bytes=Buffer.byteLength(JSON.stringify(m));}catch{return;}
      if(bytes>maxMessageBytes){if(validId(m.id)&&typeof m.method==='string')error(peer,m.id,-32600,'Message too large');return;}
    }
    if(!own(m,'method')){if(validId(m.id))answer(peer,m);return;}
    if(peer.primary){
      if(!own(m,'id')){if(m.method==='initialized'&&initSucceeded)initialized=true;sendBackend(m,{primary:true});return;}
      if(validId(m.id))forward(peer,m);return;
    }
    if(!own(m,'id'))return; // initialized is intentionally local; no aux notifications enter native.
    if(!validId(m.id))return;
    if(m.method==='initialize'){
      if(!initSucceeded||!initialized){error(peer,m.id,-32001,'Desktop backend is not ready');return;}
      peer.initialized=true;send(peer,{id:m.id,result:initResult});return;
    }
    if(!peer.initialized){error(peer,m.id,-32001,'Auxiliary initialize required');return;}
    if(m.method==='bridge/cancelTurn'){
      const p=m.params;
      if(!object(p)||Object.keys(p).length!==2||!nativeId(p.threadId)||!nativeId(p.turnId)||
        !peer.subscriptions.has(p.threadId)||turns.get(p.threadId)?.turnId!==p.turnId){
        error(peer,m.id,-32602,'Cancellation requires the selected current root turn');return;
      }
      cancelNext(peer,{id:m.id,threadId:p.threadId,turnId:p.turnId,attempted:new Set(),targets:new Map(),root:false});return;
    }
    if(m.method==='bridge/subscribe'){
      const id=m.params?.threadId;
      if(typeof id!=='string'||!id||Object.keys(m.params).length!==1){error(peer,m.id,-32602,'threadId required');return;}
      const inFlight=[...pending.values()].filter(p=>p.peer===peer&&p.subscription).length;
      if(peer.subscriptions.size+inFlight>=maxSubscriptions){error(peer,m.id,-32003,'Subscription limit reached');return;}
      forward(peer,{...m,method:'thread/read',params:{threadId:id,includeTurns:false}},id);return;
    }
    const scoped=object(m.params)&&peer.subscriptions.has(m.params.threadId);
    if(m.method==='bridge/getSettings'){
      if(!scoped||Object.keys(m.params).length!==1){error(peer,m.id,-32602,'Selected root required');return;}
      send(peer,{id:m.id,result:{threadSettings:settings.get(m.params.threadId)??null}});return;
    }
    if(m.method==='thread/settings/update'){
      if(!scoped||!validSettings(m.params)){error(peer,m.id,-32602,'Invalid settings or selected root');return;}
      if(childRoutingDisabled||peer.busy.has(m.params.threadId)||turns.has(m.params.threadId)||[...server.values()].some(s=>s.threadId===m.params.threadId)||[...pending.values()].some(p=>p.threadId===m.params.threadId&&['turn/start','turn/steer','thread/settings/update'].includes(p.method))){error(peer,m.id,-32001,'Wait for the current turn or settings update to finish');return;}
      forward(peer,m);return;
    }
    const allowedTurnFields=turnFields.get(m.method);
    const turn=allowedTurnFields&&scoped&&Object.keys(m.params).every(k=>allowedTurnFields.has(k));
    const resume=m.method==='thread/resume'&&scoped&&Object.keys(m.params).every(k=>['threadId','excludeTurns'].includes(k))&&
      (!own(m.params,'excludeTurns')||typeof m.params.excludeTurns==='boolean');
    const create=m.method==='thread/start'&&object(m.params)&&typeof m.params.cwd==='string'&&m.params.cwd.length>0&&m.params.cwd.length<=32767&&
      !/[\x00-\x1f]/.test(m.params.cwd)&&Object.keys(m.params).every(k=>['cwd','projectId'].includes(k))&&(!own(m.params,'projectId')||nativeId(m.params.projectId));
    if(!readMethods.has(m.method)&&!turn&&!resume&&!create){error(peer,m.id,-32601,'Auxiliary method or thread is not allowed');return;}
    forward(peer,m);
  }
  function backend(m) {
    if(!object(m))return;
    if(!own(m,'method')) {
      const p=pending.get(m.id);if(!p)return;
      finish(m.id,p);
      if(p.cancellation){
        if(own(m,'error')||p.cancellation.root)send(p.peer,{...m,id:p.originalId});
        else cancelNext(p.peer,p.cancellation);
        return;
      }
      if(p.verification){
        const v=p.verification,thread=m.result?.thread;
        if(childRoutingDisabled||own(m,'error')||turns.get(v.threadId)?.turnId!==v.turnId||
          thread?.id!==v.childThreadId||thread.source?.subAgent?.thread_spawn?.parent_thread_id!==v.threadId||
          (thread.parentThreadId!=null&&thread.parentThreadId!==v.threadId))return;
        const message={method:'bridge/childVerified',params:{threadId:v.threadId,turnId:v.turnId,childThreadId:v.childThreadId}};
        if(storeChild(proofs,v.key,{message}))for(const peer of peers)expandChildren(peer);
        return;
      }
      if(!own(m,'error')&&['thread/start','thread/resume'].includes(p.method))observeSettings(m.result?.thread?.id,m.result);
      if(p.peer.primary&&p.method==='initialize'&&own(m,'result')&&!own(m,'error')){initSucceeded=true;initResult=m.result;}
      // Some official desktop clients omit the optional initialized notification.
      // A successful native response to a primary request sent AFTER the successful
      // handshake proves readiness; pre-handshake requests and errors never do.
      if(p.peer.primary&&p.method!=='initialize'&&p.afterInitialize&&initSucceeded&&own(m,'result')&&!own(m,'error'))initialized=true;
      if(p.subscription&&!own(m,'error')) {
        if(m.result?.thread?.id!==p.subscription){error(p.peer,p.originalId,-32603,'Thread validation returned a different thread');return;}
        p.peer.subscriptions.add(p.subscription);if(m.result.thread.status?.type==='active')p.peer.busy.add(p.subscription);send(p.peer,{id:p.originalId,result:{threadId:p.subscription}});
        for(const peer of peers)removeDerived(peer,p.subscription);
        const turn=turns.get(p.subscription);if(turn)send(p.peer,turn.message);
        replayPending(p.peer,p.subscription);expandChildren(p.peer);return;
      }
      send(p.peer,{...m,id:p.originalId});return;
    }
    const threadId=scope(m.params);
    if(validId(m.id)){
      if(server.size>=maxServerRequests)throw new Error('Native server request limit reached');
      if(server.has(m.id))throw new Error('Duplicate active native server request ID');
      const recipients=new Set();
      const entry={message:m,threadId,recipients,answered:false};
      server.set(m.id,entry);
      send(primaryPeer,m);
      if(mirrored(m))for(const peer of peers)if(!entry.answered&&threadId&&visible(peer,threadId)&&
        (peer.subscriptions.has(threadId)||turns.get(threadId)?.turnId===m.params?.turnId)){
        recipients.add(peer);send(peer,m);
      }
      return;
    }
    if(m.method==='thread/settings/updated')observeSettings(threadId,m.params?.threadSettings);
    if(m.method==='thread/closed')settings.delete(threadId);
    for(const peer of peers)if(peer.subscriptions.has(threadId)){
      if(m.method==='turn/started'||(m.method==='thread/status/changed'&&m.params?.status?.type==='active'))peer.busy.add(threadId);
      else if(m.method==='thread/closed'||(m.method==='thread/status/changed'&&m.params?.status?.type==='idle')||m.method==='turn/completed')peer.busy.delete(threadId);
    }
    let resolvedRecipients;
    observeChildren(m);
    if(m.method==='item/started')cacheItem(m);
    if(m.method==='serverRequest/resolved'){
      const s=server.get(m.params?.requestId);resolvedRecipients=s?.recipients;server.delete(m.params?.requestId);
    }
    if(m.method==='turn/completed'||m.method==='thread/closed'){
      const turnId=m.params?.turnId??m.params?.turn?.id;
      for(const [key,item] of items)if(threadId&&item.threadId===threadId&&
        (m.method==='thread/closed'||(turnId&&item.turnId===turnId)))removeItem(key);
      for(const [id,s] of server)if(threadId&&s.threadId===threadId&&
        (m.method==='thread/closed'||(turnId&&s.message.params?.turnId===turnId)))server.delete(id);
    }
    send(primaryPeer,m);
    for(const peer of peers)if(((threadId&&visible(peer,threadId))||resolvedRecipients?.has(peer))&&!spawnProof(m))send(peer,m);
    if(m.method==='turn/completed'||m.method==='thread/closed')for(const peer of peers){
      const ended=m.params?.turn?.id??m.params?.turnId;
      for(const [id,d] of peer.derived)if(d.root===threadId&&(m.method==='thread/closed'||d.rootTurn===ended))removeDerived(peer,id);
      if(m.method==='thread/closed')removeDerived(peer,threadId);
    }
    if(m.method==='thread/closed')for(const peer of peers)peer.subscriptions.delete(threadId);
    if(m.method==='turn/started')for(const peer of peers)if(visible(peer,threadId))replayPending(peer,threadId);
    for(const peer of peers)expandChildren(peer);
  }
  return {
    primary:m=>receive(primaryPeer,m),backend,sweep,
    connectAux(sendCallback) {
      if(peers.size>=maxPeers)throw new Error('Auxiliary peer limit reached');
      if(typeof sendCallback!=='function')throw new TypeError('Auxiliary callback required');
      const peer={key:`aux${++peerSequence}`,send:sendCallback,ids:new Map(),subscriptions:new Set(),busy:new Set(),derived:new Map(),proofs:new Set(),initialized:false,closed:false};
      peers.add(peer);return {message:m=>receive(peer,m),disconnect:()=>disconnect(peer)};
    },
  };
}
