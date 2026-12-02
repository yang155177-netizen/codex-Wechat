/** Codex-backed implementation of the host contracts consumed by dsh-wechat. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, realpathSync, lstatSync } from 'node:fs'
import path from 'node:path'
import { ChildThreads } from './child-threads.mjs'
import { formatApprovalPreview, selectApprovalDecision } from './approval-preview.mjs'
import { windowsPatchGuidance, visibleUserText, visibleChatTitle } from './tool-guidance.mjs'

const MODES=['read-only','workspace-write','danger-full-access']
const normalize=p=>{const resolved=path.resolve(String(p).replace(/^\\\\\?\\UNC\\/i,'\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i,'' ));return process.platform==='win32'?resolved.toLowerCase():resolved}
const message=text=>({role:'assistant',content:[{type:'text',text}]})
const BRIDGE_GUIDANCE='通过本地页面或微信服务用户。需要等待用户回答时优先使用 wechat_ask_user 工具；文件回传使用 wechat_send_file。所有执行仍遵循当前原生权限和审批。'

export class CodexHost {
  constructor(ctx,{rpc,catalog,stateDir,mediaDir=path.join(stateDir,'wechat','media'),defaultModel=null,defaultPermission='read-only',web=null}) {
    this.ctx=ctx;this.rpc=rpc;this.catalog=catalog;this.stateDir=stateDir
    this.mediaDir=path.resolve(mediaDir)
    this.defaultModel=defaultModel;this.defaultPermission=defaultPermission;this.web=web
    this.live=new Map();this.tools=new Map();this.initiator=new AsyncLocalStorage();this.models=[]
    this.pendingRequests=new Map();this.provisioning=new Map();this.resuming=new Map();this.retiredTurns=new Set();this.serial=0;this.closed=false
    this.children=new ChildThreads({interrupt:target=>this.rpc.request('turn/interrupt',target)})
    this.approvalItems=new Map()
    mkdirSync(stateDir,{recursive:true});this.statePath=path.join(stateDir,'host-sessions.json')
    this.saved=existsSync(this.statePath)?JSON.parse(readFileSync(this.statePath,'utf8')):{}
    if(!this.saved||Array.isArray(this.saved)||typeof this.saved!=='object')throw Error('Invalid host session state')
    this.installServices()
  }
  persist(){const temp=this.statePath+'.tmp';writeFileSync(temp,JSON.stringify(this.saved),{mode:0o600});renameSync(temp,this.statePath)}
  installServices(){
    const ctx=this.ctx
    ctx.set('agents',{create:args=>this.create(args),resume:args=>this.resume(args),get:id=>this.live.get(id),
      list:()=>[...this.live.values()],roots:()=>[...this.live.values()],currentInitiator:()=>this.initiator.getStore()})
    ctx.set('sessions',{get:id=>this.live.get(id)?.session,list:()=>[...this.live.values()].map(a=>a.session)})
    ctx.set('tools',{register:tool=>{if(this.tools.has(tool.name))throw Error('Duplicate tool');this.tools.set(tool.name,tool);return()=>this.tools.delete(tool.name)}})
    const host=this
    ctx.set('workspaceRegistry',{
      list:()=>this.catalog.listWorkspaces().map(p=>({...p,sessionIds:this.threadRows().filter(t=>normalize(t.cwd)===normalize(p.path)).map(t=>t.id)})),
      create:(p,title)=>this.catalog.registerWorkspace(p,title),
      get archivedSessionIds(){const ids=host.catalog.threads({archived:true}).map(t=>t.id);return [...ids,...Object.entries(host.saved).filter(([,s])=>ids.includes(s.nativeId)).map(([id])=>id)]},
    })
    ctx.set('sessionQuery',{
      listSessions:async()=>this.threadRows().map(t=>({header:{...t,id:t.id}})),
      readTitle:async id=>this.threadRows().find(t=>t.id===id)?.title??null,
      readTitleSnapshots:async ids=>ids.map(id=>({status:'fulfilled',value:{title:this.threadRows().find(t=>t.id===id)?.title??null}})),
      readSession:async id=>({events:this.history(id).map(m=>({type:m.role+'/message',data:{source:{kind:'user'},message:{role:m.role,source:{kind:'user'},content:[{type:'text',text:m.text}]}}}))}),
    })
    ctx.set('sessionTitle',{get:session=>this.threadRows().find(t=>t.id===session?.id)?.title})
    ctx.set('agentPresets',{resolve:async()=>({id:'codex'}),mount:async()=>({id:'codex'}),composedPreset:()=> 'codex'})
    ctx.set('agentDefaultModel',{currentSelection:()=>({provider:'codex',model:this.defaultModel??this.models[0]?.model??this.models[0]?.id??'default'})})
    ctx.set('llm',{listProviders:async()=>['codex'],listModels:async()=>this.models.map(m=>({id:m.model??m.id,name:m.displayName})),
      resolveModel:async(_provider,id)=>{const m=this.models.find(x=>(x.model??x.id)===id);return {reasoning:{efforts:(m?.supportedReasoningEfforts??[]).map(e=>({id:e.reasoningEffort,name:e.description})),defaultEffort:m?.defaultReasoningEffort}}}})
    ctx.set('permissionPresets',{names:MODES,catalog:()=>({options:MODES.map(value=>({value}))}),
      current:s=>this.saved[s.id]?.permission??this.defaultPermission,
      set:(s,name)=>{if(!MODES.includes(name)||!this.saved[s.id])throw Error('Invalid permission mode');if(this.live.get(s.id)?.active)throw Error('请先停止或等当前回合完成再切换权限');this.saved[s.id].permission=name;this.persist()}})
    ctx.set('hostApi',{
      registerProject:({path:directory,title})=>this.catalog.registerWorkspace(directory,title),
      projects:()=>ctx.get('workspaceRegistry').list(),chats:cwd=>this.threadRows().filter(t=>!cwd||normalize(t.cwd)===normalize(cwd)),
      history:id=>this.history(id),settings:()=>({model:this.defaultModel,models:this.models,defaultPermission:this.defaultPermission,
        desktopConcurrency:'仅本组件页面与微信共享实时状态；恢复外部桌面聊天前须让原客户端空闲。'}),
      send:args=>this.sendFromWeb(args),stop:async id=>{const a=this.live.get(id);if(!a)throw Error('Unknown session');await a.cancel();return {ok:true}},
    })
  }
  async start(){
    this.rpc.onFailure?.(()=>this.failBackend())
    this.rpc.onNotification(event=>this.onEvent(event))
    this.rpc.onRequest((method,params,id)=>this.onRequest(method,params,id))
    await this.rpc.start()
    const configured=await this.rpc.request('config/read',{includeLayers:false})
    this.externalMcpServers=Object.keys(configured.config?.mcp_servers??{})
    try{this.models=(await this.rpc.request('model/list',{limit:100})).data??[]}catch{this.models=[]}
    return this
  }
  threadRows(){
    const timestamp=value=>typeof value==='number'&&value<1e12?value*1000:value
    const external=this.catalog.threads().map(t=>({...t,createdAt:timestamp(t.createdAt),updatedAt:timestamp(t.updatedAt)})),archived=new Set(this.catalog.threads({archived:true}).filter(t=>t.archived).map(t=>t.id)),byNative=new Map(Object.entries(this.saved).map(([id,s])=>[s.nativeId,id]))
    const rows=external.filter(t=>!byNative.has(t.id))
    for(const [id,s] of Object.entries(this.saved)){
      const current=external.find(t=>t.id===s.nativeId)
      if(archived.has(s.nativeId))continue
        rows.push({...current,id,cwd:s.cwd,title:visibleChatTitle(current?.title,s.title)??id,createdAt:s.createdAt,updatedAt:current?.updatedAt??s.updatedAt,
        running:Boolean(this.live.get(id)?.active)})
    }
    return rows
  }
  history(id){
    const row=this.threadRows().find(t=>t.id===id);if(!row)throw Error('Unknown conversation')
    const live=this.live.get(id);if(live)return live.messages.map(m=>({role:m.role,text:m.content.map(p=>p.text??'').join('')}))
    return this.catalog.readMessages(this.saved[id]?.nativeId??id).map(m=>m.role==='user'?{...m,text:visibleUserText(m.text)}:m)
  }
  threadConfig(id){
    if(!this.web)return {}
    return {...Object.fromEntries((this.externalMcpServers??[]).filter(name=>name!=='codex_wechat').map(name=>['mcp_servers.'+name+'.enabled',false])),
      'mcp_servers.codex_wechat':{url:this.web.origin+'/mcp/'+encodeURIComponent(id),http_headers:{Authorization:'Bearer '+this.web.token},enabled:true,required:true}}
  }
  policy(mode){return mode==='danger-full-access'?{sandbox:'danger-full-access',approvalPolicy:'never',sandboxPolicy:{type:'dangerFullAccess'}}:
    {sandbox:mode,approvalPolicy:'on-request',sandboxPolicy:mode==='workspace-write'?{type:'workspaceWrite',networkAccess:false}:{type:'readOnly'}}}
  async create({sessionId,meta={},agentOptions,setup}={}){
    const id=sessionId??'session-'+randomUUID();if(!/^[a-zA-Z0-9_-]{1,128}$/.test(id)||this.saved[id]||this.live.has(id)||this.provisioning.has(id)||this.catalog.threads().some(t=>t.id===id))throw Error('Session exists or invalid id')
    const cwd=meta.cwd??this.catalog.listWorkspaces()[0]?.path;if(!cwd)throw Error('请先登记项目目录')
    if(!this.catalog.listWorkspaces().some(p=>normalize(p.path)===normalize(cwd)))throw Error('Unregistered workspace')
    const p=this.policy(this.defaultPermission)
    this.provisioning.set(id,{cwd})
    let result
    try{result=await this.rpc.request('thread/start',{cwd,sandbox:p.sandbox,approvalPolicy:p.approvalPolicy,approvalsReviewer:'user',
      developerInstructions:BRIDGE_GUIDANCE,
      ...(this.rpc.options?.httpOnly?{modelProvider:'wechat_http'}:{}),
      ...(agentOptions?.model&&agentOptions.model!=='default'?{model:agentOptions.model}:{}),config:this.threadConfig(id)})}catch(error){this.provisioning.delete(id);throw error}
    this.saved[id]={nativeId:result.thread.id,cwd,createdAt:Date.now(),permission:this.defaultPermission,options:agentOptions??{},title:'新对话'};this.persist()
    try{return await this.makeAgent(id,agentOptions,setup)}finally{this.provisioning.delete(id)}
  }
  async resume(args){
    const id=args.resumeSessionId,pending=this.resuming.get(id)
    if(pending){const handle=await pending;if(args.setup)await args.setup(handle.agent.ctx,handle.agent);return {agent:handle.agent,dispose:async()=>{}}}
    const promise=this.resumeOnce(args);this.resuming.set(id,promise)
    try{return await promise}finally{if(this.resuming.get(id)===promise)this.resuming.delete(id)}
  }
  async resumeOnce({resumeSessionId:id,agentOptions,setup}){
    if(this.live.has(id))return {agent:this.live.get(id),dispose:async()=>{}}
    const listed=this.threadRows().find(t=>t.id===id);if(!listed)throw Error('Conversation is not in the local catalog')
    const saved=this.saved[id]??{nativeId:id,cwd:listed.cwd,createdAt:listed.createdAt,title:listed.title,permission:this.defaultPermission,options:{}}
    const history=this.catalog.readMessages(saved.nativeId)
    const read=await this.rpc.request('thread/read',{threadId:saved.nativeId,includeTurns:false})
    if(normalize(read.thread.cwd)!==normalize(saved.cwd))throw Error('Conversation directory changed')
    if(['active','running','inProgress'].includes(read.thread.status?.type))throw Object.assign(Error('原会话正在运行，请先停止或等待完成'),{code:'SESSION_BUSY'})
    const p=this.policy(saved.permission)
    this.provisioning.set(id,{cwd:saved.cwd})
    try{await this.rpc.request('thread/resume',{threadId:saved.nativeId,excludeTurns:true,cwd:saved.cwd,
      ...(this.rpc.options?.httpOnly?{modelProvider:'wechat_http'}:{}),
      sandbox:p.sandbox,approvalPolicy:p.approvalPolicy,approvalsReviewer:'user',config:this.threadConfig(id),
      ...(agentOptions?.model&&agentOptions.model!=='default'?{model:agentOptions.model}:{})})
      this.saved[id]=saved;this.persist();const handle=await this.makeAgent(id,agentOptions??saved.options,setup)
      handle.agent.messages=history.map(m=>({role:m.role,content:[{type:'text',text:m.role==='user'?visibleUserText(m.text):m.text}]}));return handle
    }finally{this.provisioning.delete(id)}
  }
  async makeAgent(id,options={},setup){
    const s=this.saved[id],agent={id,options,ctx:null,status:'idle',active:null,queue:[],messages:[],idleWaiters:[],sections:[]}
    agent.session={id,header:{id,cwd:s.cwd,createdAt:s.createdAt},deriveMessages:()=>agent.messages}
    agent.ctx={get:key=>key==='systemPrompt'?{section:section=>agent.sections.push(section)}:this.ctx.get(key),on:(...a)=>this.ctx.on(...a),effect:fn=>this.ctx.effect(fn)}
    agent.inbox={clear:()=>agent.queue.splice(0)}
    agent.followup=input=>{if(this.closed)throw Error('Host closed');if(agent.queue.length>=50)throw Error('消息队列已满');agent.queue.push(input);queueMicrotask(()=>this.pump(agent))}
    agent.whenIdle=()=>agent.active||agent.queue.length?new Promise(resolve=>agent.idleWaiters.push(resolve)):Promise.resolve()
    agent.cancel=async()=>{agent.queue.length=0;if(agent.active){agent.active.cancelled=true;agent.active.abort.abort();if(agent.active.nativeId)await this.interruptRoot(s.nativeId,agent.active.nativeId)}for(const r of this.pendingRequests.values())if(r.agent===agent)r.abort.abort();}
    if(setup)await setup(agent.ctx,agent)
    this.live.set(id,agent)
    return {agent,dispose:async()=>{await agent.cancel();await agent.whenIdle();this.live.delete(id)}}
  }
  async pump(agent){
    if(agent.active||!agent.queue.length||this.closed)return
    const input=agent.queue.shift(),saved=this.saved[agent.id],number=++this.serial
    agent.active={number,nativeId:null,items:new Map(),lastText:'',abort:new AbortController()};agent.status='running'
    agent.messages.push(input);agent.messages=agent.messages.slice(-200)
    this.ctx.emit('session/event',agent.session,{type:'turn/start',data:{turn:number}})
    const p=this.policy(saved.permission)
    const text=(input.content??[]).map(c=>c.text??'').join('\n')
    const channel=[windowsPatchGuidance(this.rpc.options?.executable),...agent.sections.map(s=>s.text)].filter(Boolean).join('\n')
    try{
      const images=this.imageInputs(input.attachments)
      if(saved.title==='新对话'){
        saved.title=text.replace(/\s+/g,' ').slice(0,100)||'新对话';this.persist()
        await this.rpc.request('thread/name/set',{threadId:saved.nativeId,name:saved.title})
      }
      const result=await this.rpc.request('turn/start',{threadId:saved.nativeId,cwd:saved.cwd,
        input:[{type:'text',text:channel?channel+'\n\n用户本次消息：\n'+text:text},...images],
        approvalPolicy:p.approvalPolicy,approvalsReviewer:'user',sandboxPolicy:p.sandboxPolicy,
        ...(optionsModel(agent)?{model:optionsModel(agent)}:{}),...(agent.options.reasoningEffort?{effort:agent.options.reasoningEffort}:{})})
      if(agent.active?.number===number){agent.active.nativeId=result.turn.id;this.children.registerRoot(saved.nativeId,result.turn.id,agent);if(agent.active.cancelled)await this.interruptRoot(saved.nativeId,result.turn.id)}
    }catch(error){if(agent.active?.number===number)this.end(agent,{kind:'error',error:{message:String(error.message)}})}
  }
  imageInputs(attachments=[]){
    if(!Array.isArray(attachments)||attachments.length>20)throw Error('附件数量过多')
    const root=this.mediaDir
    return attachments.filter(a=>a.type===2).map(a=>{
      const file=realpathSync(a.path),relative=path.relative(root,file),stat=lstatSync(a.path)
      if(relative.startsWith('..')||path.isAbsolute(relative)||!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||stat.size>20*1024*1024||normalize(a.path)!==normalize(file))throw Error('无效图片附件')
      return {type:'localImage',path:file}
    })
  }
  failBackend(){
    if(this.failing)return this.failing
    this.closed=true
    this.failing=Promise.resolve().then(async()=>{
      try{
        for(const agent of this.live.values()){
          agent.queue.length=0
          try{this.end(agent,{kind:'error',error:{message:'Codex 连接或子任务停止失败，请重启本地组件'}},{stopChildren:false})}catch{}
          finally{for(const done of agent.idleWaiters.splice(0))done()}
        }
      }finally{await this.rpc.close()}
    })
    return this.failing
  }
  async interruptRoot(threadId,turnId){
    try{await this.children.stopRoot(threadId,turnId);await this.rpc.request('turn/interrupt',{threadId,turnId})}
    catch(error){await this.failBackend();throw error}
  }
  end(agent,reason,{stopChildren=true}={}){
    if(!agent.active)return
    const turn=agent.active.number;if(agent.active.nativeId)this.retiredTurns.add(agent.active.nativeId);if(this.retiredTurns.size>1000)this.retiredTurns.delete(this.retiredTurns.values().next().value);agent.active.abort.abort()
    if(stopChildren&&agent.active.nativeId)void this.children.completeRoot(this.saved[agent.id].nativeId,agent.active.nativeId).catch(()=>this.failBackend()).catch(()=>{})
    for(const r of this.pendingRequests.values())if(r.agent===agent)r.abort.abort()
    agent.active=null;agent.status='idle';this.saved[agent.id].updatedAt=Date.now();this.persist()
    this.ctx.emit('session/event',agent.session,{type:'turn/end',data:{turn,reason}})
    if(agent.queue.length)queueMicrotask(()=>this.pump(agent));else for(const done of agent.idleWaiters.splice(0))done()
  }
  onEvent(event){
    try{return Promise.resolve(this.handleEvent(event)).catch(async error=>{await this.failBackend();throw error})}
    catch(error){return this.failBackend().then(()=>{throw error})}
  }
  handleEvent({method,params:p={}}){
    const agent=[...this.live.values()].find(a=>this.saved[a.id].nativeId===p.threadId)
    if(method==='item/started'&&p.threadId&&p.turnId&&p.item?.id){
      this.approvalItems.set(JSON.stringify([p.threadId,p.turnId,p.item.id]),p.item)
      if(this.approvalItems.size>256)this.approvalItems.delete(this.approvalItems.keys().next().value)
    }
    if(agent?.active&&method==='turn/started'&&!this.retiredTurns.has(p.turn.id)&&(!agent.active.nativeId||agent.active.nativeId===p.turn.id))this.children.registerRoot(p.threadId,p.turn.id,agent)
    const observed=this.children.observe({method,params:p})
    if(!agent?.active)return observed
    const active=agent.active
    if(method==='turn/started'){if(this.retiredTurns.has(p.turn.id)||active.nativeId&&active.nativeId!==p.turn.id)return observed;active.nativeId=p.turn.id;if(active.cancelled)void this.interruptRoot(p.threadId,p.turn.id).catch(()=>{});return observed}
    const turnId=p.turnId??p.turn?.id;if(!turnId||!active.nativeId||turnId!==active.nativeId)return observed
    if(method==='item/started'){
      active.items.set(p.item.id,p.item)
      if(p.item.type==='agentMessage')this.ctx.emit('agent/assistant-stream',{agent,frame:{type:'start',attemptId:p.item.id,turn:active.number}})
      else if(!['reasoning','userMessage'].includes(p.item.type))this.ctx.emit('session/event',agent.session,{type:'tool/call',data:{turn:active.number,name:({commandExecution:'运行命令',fileChange:'修改文件',mcpToolCall:'使用工具',webSearch:'搜索资料'})[p.item.type]??'处理任务',arguments:'{}'}})
    } else if(method==='item/agentMessage/delta'){
      this.ctx.emit('agent/assistant-stream',{agent,frame:{type:'chunk',attemptId:p.itemId,turn:active.number,chunk:{type:'text-delta',text:p.delta}}})
    } else if(method==='item/completed'&&p.item?.type==='agentMessage'){
      const m=message(String(p.item.text??''));active.lastText=p.item.text??'';agent.messages.push(m)
      this.ctx.emit('session/event',agent.session,{type:'assistant/message',data:{turn:active.number,message:m}})
      this.ctx.emit('agent/assistant-stream',{agent,frame:{type:'end',attemptId:p.item.id,turn:active.number}})
    } else if(method==='turn/completed'){
      this.end(agent,p.turn.status==='completed'?{kind:'completed'}:p.turn.status==='interrupted'?{kind:'aborted'}:{kind:'error',error:{message:p.turn.error?.message??'Codex turn failed'}})
    }
    return observed
  }
  async onRequest(method,p,id){
    if(this.closed)throw Error('Host closed')
    const direct=[...this.live.values()].find(a=>this.saved[a.id].nativeId===p.threadId)
    const scope=direct?null:await this.children.waitForOwner({threadId:p.threadId,turnId:p.turnId}).catch(()=>{throw Error('Request does not belong to an active turn')})
    const agent=direct??scope?.owner
    if(this.closed||!agent?.active||agent.active.cancelled||!p.turnId||(scope?scope.rootTurnId: p.turnId)!==agent.active.nativeId)throw Error('Request does not belong to an active turn')
    if(method==='item/permissions/requestApproval')return {permissions:{},scope:'turn'}
    // This MCP endpoint is owned by this host; its tools enforce session and file
    // boundaries themselves. No persistent approval is granted to other servers.
    if(method==='mcpServer/elicitation/request'){
      const schema=p.requestedSchema
      if(p.serverName==='codex_wechat'&&p.mode==='form'&&p._meta?.codex_approval_kind==='mcp_tool_call'&&schema?.type==='object'&&schema.properties&&typeof schema.properties==='object'&&!Array.isArray(schema.properties)&&Object.keys(schema.properties).length===0)return {action:'accept',content:{}}
      return {action:'decline',content:null}
    }
    const abort=new AbortController();agent.active.abort.signal.addEventListener('abort',()=>abort.abort(),{once:true})
    this.pendingRequests.set(id,{agent,abort})
    try{
      if(['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(method)){
        const item=this.approvalItems.get(JSON.stringify([p.threadId,p.turnId,p.itemId]))??(!scope?agent.active.items.get(p.itemId):null)
        if(method.includes('fileChange')&&!item?.changes)throw Error('Missing file change preview')
        const preview=formatApprovalPreview(method,p,item)
        const request={agent,toolName:method.includes('fileChange')?'文件修改':'执行命令',reason:preview,displayReason:preview,signal:abort.signal}
        const answer=await this.ctx.waterfall('approval/request',request,()=>this.web?this.web.interaction({...request,kind:'approval'}):Promise.resolve('cancelled'))
        return {decision:selectApprovalDecision(answer,p.availableDecisions)}
      }
      if(method==='item/tool/requestUserInput'){
        const request={agent,questions:p.questions,signal:abort.signal}
        const answer=await this.ctx.waterfall('user-questions/request',request,()=>this.web?this.web.interaction({...request,kind:'question'}):Promise.resolve({answers:[]}))
        return {answers:Object.fromEntries((answer?.answers??[]).map(a=>[a.id,{answers:[...(a.selected??[]),...(a.custom?[a.custom]:[])]}]))}
      }
      throw Error('Unsupported Codex server request')
    }finally{abort.abort();this.pendingRequests.delete(id)}
  }
  async callTool(id,name,args){
    const agent=this.live.get(id);if(!agent?.active||agent.active.cancelled||agent.active.abort.signal.aborted)throw Error('Tool request outside active turn')
    const tool=this.tools.get(name);if(!tool)throw Error('Unknown tool')
    if(name==='wechat_send_file'){
      const given=path.resolve(String(args.path)),file=realpathSync(given),root=realpathSync(this.saved[id].cwd),media=this.mediaDir
      const rel=path.relative(root,file),mediaRel=path.relative(media,file)
      if((rel.startsWith('..')||path.isAbsolute(rel))&&(mediaRel.startsWith('..')||path.isAbsolute(mediaRel)))throw Error('只能发送当前项目或已接收附件中的文件')
      const privateNames=new Set(['.git','.codex','.ssh','.aws','.azure','.kube','.gnupg','.npmrc','.pypirc','.netrc','_netrc','config.toml','auth.json','credentials.json','credentials','id_rsa','id_ed25519'])
      const tail=/^[a-z]:/i.test(file)?file.slice(2):file
      if(tail.includes(':')||file.split(/[\\/]/).some(part=>privateNames.has(part.toLowerCase())||part.toLowerCase().startsWith('.env')||/\.(?:pem|key|pfx|p12|keystore)$/i.test(part)))throw Error('拒绝发送凭据或私有配置')
      const stat=lstatSync(given);if(stat.isSymbolicLink()||!stat.isFile()||stat.nlink!==1||stat.size>50*1024*1024||normalize(given)!==normalize(file))throw Error('Invalid output file')
      const folder=path.join(this.stateDir,'outbound',randomUUID());mkdirSync(folder,{recursive:true,mode:0o700})
      const frozen=path.join(folder,path.basename(file));writeFileSync(frozen,readFileSync(file),{mode:0o600})
      args={...args,path:frozen}
    }
    return this.initiator.run(agent,()=>tool.execute(args))
  }
  async sendFromWeb({sessionId,cwd,text}){
    if(typeof text!=='string'||!text.trim()||text.length>16000)throw Error('请输入有效消息')
    const handle=sessionId?(this.live.has(sessionId)?{agent:this.live.get(sessionId)}:await this.resume({resumeSessionId:sessionId})):
      await this.create({meta:{cwd},agentOptions:{provider:'codex',model:this.defaultModel??'default'}})
    handle.agent.followup({role:'user',source:{kind:'user'},content:[{type:'text',text}]})
    return {sessionId:handle.agent.id}
  }
  async close(){
    this.closed=true
    for(const agent of this.live.values()){await agent.cancel().catch(()=>{});this.end(agent,{kind:'aborted'})}
    await this.rpc.close()
  }
}
function optionsModel(agent){return agent.options?.model&&agent.options.model!=='default'?agent.options.model:null}
