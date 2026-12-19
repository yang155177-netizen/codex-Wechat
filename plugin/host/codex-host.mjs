/** Codex-backed implementation of the host contracts consumed by dsh-wechat. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, realpathSync, lstatSync } from 'node:fs'
import path from 'node:path'
import { prepareOutboundFile, outboundPreview, waitForApproval } from './outbound-file.mjs'
import { ChildThreads } from './child-threads.mjs'
import { PluginTransition } from './plugin-transition.mjs'
import { describeNativeOperation, formatApprovalPreview, selectApprovalDecision } from './approval-preview.mjs'
import { windowsPatchGuidance, visibleUserText, visibleChatTitle } from './tool-guidance.mjs'
import { WechatNavigation } from './wechat-navigation.mjs'

const MODES=['read-only','workspace-write','danger-full-access']
const normalize=p=>{const resolved=path.resolve(String(p).replace(/^\\\\\?\\UNC\\/i,'\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i,'' ));return process.platform==='win32'?resolved.toLowerCase():resolved}
const message=text=>({role:'assistant',content:[{type:'text',text}]})
const BRIDGE_GUIDANCE='通过本地页面或微信服务用户。需要等待用户回答时优先使用 wechat_ask_user 工具；文件回传使用 wechat_send_file。所有执行仍遵循当前原生权限和审批。'

export class CodexHost {
  constructor(ctx,{rpc,catalog,stateDir,mediaDir=path.join(stateDir,'wechat','media'),maxOutboundBytes=50*1024*1024,privateRoots=[],defaultModel=null,defaultPermission='read-only',web=null,desktopProjects=null}) {
    this.ctx=ctx;this.rpc=rpc;this.shared=rpc.ownsBackend===false;this.catalog=catalog;this.stateDir=stateDir
    this.mediaDir=path.resolve(mediaDir)
    this.privateRoots=privateRoots.map(root=>path.resolve(root))
    if(!Number.isSafeInteger(maxOutboundBytes)||maxOutboundBytes<1)throw Error('Invalid outbound file limit')
    this.maxOutboundBytes=maxOutboundBytes
    this.desktopProjects=desktopProjects
    this.defaultModel=defaultModel;this.defaultPermission=defaultPermission;this.web=web
    this.live=new Map();this.tools=new Map();this.initiator=new AsyncLocalStorage();this.toolSignals=new AsyncLocalStorage();this.models=[]
    this.inputOrigins = new WeakMap()
    this.inputGuards = new WeakMap()
    this.pendingRequests=new Map();this.provisioning=new Map();this.resuming=new Map();this.retiredTurns=new Set();this.serial=0;this.closed=false
    this.available=!rpc.reconnecting;this.connectionEpoch=0
    this.nativeRequests=new Map()
    this.pluginTransition=new PluginTransition({onOverflow:()=>{void this.failBackend().catch(()=>{})}})
    this.children=new ChildThreads({interrupt:target=>this.shared?Promise.resolve():this.rpc.request('turn/interrupt',target)})
    this.approvalItems=new Map();this.sharedChoices=new Map()
    mkdirSync(stateDir,{recursive:true});this.statePath=path.join(stateDir,'host-sessions.json')
    this.saved=existsSync(this.statePath)?JSON.parse(readFileSync(this.statePath,'utf8')):{}
    if(!this.saved||Array.isArray(this.saved)||typeof this.saved!=='object')throw Error('Invalid host session state')
    this.installServices()
  }
  persist(){const temp=this.statePath+'.tmp';writeFileSync(temp,JSON.stringify(this.saved),{mode:0o600});renameSync(temp,this.statePath)}
  installServices(){
    const ctx=this.ctx,host=this
    ctx.set('createWechatNavigation', bridge => new WechatNavigation(host, bridge))
    ctx.set('backendCapabilities',{settingsManagedByDesktop:this.shared,sharedSettings:this.shared,get available(){return host.available&&!host.closed}})
    if(this.shared)ctx.set('sharedSettings',{current:id=>this.sharedChoices.get(id)??null,read:id=>this.readSharedSettings(id),update:(id,patch)=>this.updateSharedSettings(id,patch)})
    ctx.set('agents',{create:args=>this.create(args),resume:args=>this.resume(args),get:id=>this.live.get(id),
      list:()=>[...this.live.values()],roots:()=>[...this.live.values()],currentInitiator:()=>this.initiator.getStore()})
    ctx.set('sessions',{get:id=>this.live.get(id)?.session,list:()=>[...this.live.values()].map(a=>a.session)})
    ctx.set('tools',{register:tool=>{if(this.tools.has(tool.name))throw Error('Duplicate tool');this.tools.set(tool.name,tool);return()=>this.tools.delete(tool.name)}})
    ctx.set('workspaceRegistry',{
      list:()=>{
        const rows=this.threadRows()
        return this.catalog.listWorkspaces().map(p=>({...p,sessionIds:rows.filter(t=>
          normalize(t.cwd)===normalize(p.path)&&(!t.nativeProjectId||p.nativeProjectId===t.nativeProjectId)
        ).map(t=>t.id)}))
      },
      create:(p,title)=>this.registerWorkspace(p,title),
      get archivedSessionIds(){const ids=host.catalog.threads({archived:true}).map(t=>t.id);return [...ids,...Object.entries(host.saved).filter(([,s])=>ids.includes(s.nativeId)).map(([id])=>id)]},
    })
    ctx.set('sessionQuery',{
      listSessions:async()=>this.threadRows().map(t=>({header:{...t,id:t.id}})),
      readTitle:async id=>this.threadRows().find(t=>t.id===id)?.title??null,
      readTitleSnapshots:async ids=>{
        const titles=new Map(this.threadRows().map(t=>[t.id,t.title]))
        return ids.map(id=>({status:'fulfilled',value:{title:titles.get(id)??null}}))
      },
      readSession:async id=>({events:this.history(id).map(m=>({type:m.role+'/message',data:{source:{kind:'user'},message:{role:m.role,source:{kind:'user'},content:[{type:'text',text:m.text}]}}}))}),
    })
    ctx.set('sessionTitle',{get:session=>this.threadRows().find(t=>t.id===session?.id)?.title})
    ctx.set('agentPresets',{resolve:async()=>({id:'codex'}),mount:async()=>({id:'codex'}),composedPreset:()=> 'codex'})
    ctx.set('agentDefaultModel',{currentSelection:()=>({provider:'codex',model:this.defaultModel??this.models[0]?.model??this.models[0]?.id??'default'})})
    ctx.set('llm',{listProviders:async()=>['codex'],listModels:async()=>this.models.map(m=>({id:m.model??m.id,name:m.displayName})),
      resolveModel:async(_provider,id)=>{const m=this.models.find(x=>(x.model??x.id)===id);return {reasoning:{efforts:(m?.supportedReasoningEfforts??[]).map(e=>({id:e.reasoningEffort,name:e.description})),defaultEffort:m?.defaultReasoningEffort}}}})
    ctx.set('permissionPresets',{names:MODES,catalog:()=>({options:MODES.map(value=>({value}))}),
      current:s=>this.shared?this.sharedPermission(s.id):this.saved[s.id]?.permission??this.defaultPermission,
      set:(s,name)=>{if(this.shared){if(!MODES.includes(name))throw Error('Invalid permission mode');return this.updateSharedSettings(s.id,{permissions:name==='workspace-write'?':workspace':name==='read-only'?':read-only':':danger-full-access',approvalPolicy:name==='danger-full-access'?'never':'on-request',approvalsReviewer:'user'})};if(!MODES.includes(name)||!this.saved[s.id])throw Error('Invalid permission mode');const agent=this.live.get(s.id);if(!agent||agent.active||agent.queue.length||[...this.pendingRequests.values()].some(r=>r.agent===agent))throw Error('请先停止或等当前回合完成再切换权限');const old=this.saved[s.id].permission;this.saved[s.id].permission=name;try{this.persist()}catch(error){this.saved[s.id].permission=old;throw error}}})
    ctx.set('hostApi',{
      registerProject:({path:directory,title})=>{this.requirePluginReady();return this.registerWorkspace(directory,title)},
      projects:()=>ctx.get('workspaceRegistry').list(),chats:cwd=>this.threadRows().filter(t=>!cwd||normalize(t.cwd)===normalize(cwd)),
      history:id=>this.history(id),settings:()=>({configuration:ctx.get('configReload')?.status,sharedDesktop:this.shared,backendReady:this.available&&!this.closed,model:this.shared?'由桌面端管理':this.defaultModel,models:this.shared?[]:this.models,defaultPermission:this.shared?'由桌面端管理':this.defaultPermission,
        desktopConcurrency:this.shared?(this.available?'已连接桌面共享后端；现有聊天保留桌面设置，文件回传需启用桌面微信工具。':'等待桌面共享连接；请通过共享启动入口打开桌面。断开期间不接收新任务，旧操作不会自动重发。'):'仅本组件页面与微信共享实时状态；恢复外部桌面聊天前须让原客户端空闲。'}),
      send:args=>this.sendFromWeb(args),stop:async id=>{const a=this.live.get(id);if(!a)throw Error('Unknown session');await a.cancel();return {ok:true}},
    })
  }
  sharedPermission(id){
    const p=this.sharedChoices.get(id);if(!p)return '未知（尚未观察到桌面设置）';
    const type=p.sandboxPolicy?.type,profile=p.activePermissionProfile?.id;
    if(profile&&![':read-only',':workspace',':danger-full-access'].includes(profile))return `自定义（${profile}）`;
    if(type==='readOnly'&&p.approvalPolicy==='on-request')return 'read-only';
    if(type==='workspaceWrite'&&p.sandboxPolicy.networkAccess===false&&p.approvalPolicy==='on-request'&&!p.sandboxPolicy.writableRoots?.length)return 'workspace-write';
    if(type==='dangerFullAccess'&&p.approvalPolicy==='never')return 'danger-full-access';
    return `自定义（${type??'未知'} / ${p.approvalPolicy??'未知'}）`;
  }
  async readSharedSettingsAfterSubscribe(id){return this.loadSharedSettings(id,true)}
  async readSharedSettings(id){this.requireConnection();return this.loadSharedSettings(id)}
  async loadSharedSettings(id,optional=false){
    const saved=this.saved[id],agent=this.live.get(id);if(!saved||!agent){if(optional)return null;throw Error('请先选择共享聊天')}
    const epoch=this.connectionEpoch,generation=this.rpc.generation,nativeId=saved.nativeId,revision={};
    // One token per live agent bounds ordering metadata. A newer read or native
    // settings event supersedes this snapshot, including its failure cleanup.
    agent.settingsRevision=revision;
    const connected=()=>!this.closed&&this.connectionEpoch===epoch&&this.rpc.generation===generation&&this.live.get(id)===agent&&this.saved[id]?.nativeId===nativeId;
    const current=()=>connected()&&agent.settingsRevision===revision;
    try{
      const result=await this.rpc.request('bridge/getSettings',{threadId:nativeId});
      if(!connected()){if(optional)return null;throw Error('桌面连接或聊天已变化，请重试读取设置')}
      if(current()){if(result.threadSettings)this.sharedChoices.set(id,result.threadSettings);else this.sharedChoices.delete(id)}
      return this.sharedChoices.get(id)??null;
    }catch(error){
      if(optional){if(current())this.sharedChoices.delete(id);return null}
      if(connected()&&!current())return this.sharedChoices.get(id)??null;
      if(error.code===-32601)throw Error('当前桌面版本不支持共享设置读取，请在桌面端调整');throw error;
    }
  }
  async updateSharedSettings(id,patch){
    this.requirePluginReady()
    this.requireConnection();const saved=this.saved[id],agent=this.live.get(id);if(!saved||!agent)throw Error('请先选择共享聊天');
    if(agent.active||agent.queue.length||agent.settingsUpdate||[...this.pendingRequests.values()].some(r=>r.agent===agent))throw Error('请先停止或等当前回合或设置修改完成再切换设置');
    const epoch=this.connectionEpoch,generation=this.rpc.generation,nativeId=saved.nativeId;
    const connected=()=>!this.closed&&this.available&&this.connectionEpoch===epoch&&this.rpc.generation===generation&&this.live.get(id)===agent&&this.saved[id]?.nativeId===nativeId;
    const matches=value=>value&&Object.entries(patch).every(([key,wanted])=>key==='permissions'?value.activePermissionProfile?.id===wanted:key==='sandboxPolicy'?Object.entries(wanted).every(([field,v])=>value.sandboxPolicy?.[field]===v):value[key]===wanted);
    let finish,timer;const observed=new Promise(resolve=>{finish=resolve});
    const update={observe:value=>{if(connected()&&matches(value))finish({settings:value})},cancel:()=>finish({error:Error('桌面连接或聊天已变化，设置结果尚未确认；请查看当前设置后重试')})};
    agent.settingsUpdate=update;
    try{
      await this.rpc.request('thread/settings/update',{...patch,threadId:nativeId});
      if(!connected())throw Error('桌面连接或聊天已变化，设置结果尚未确认；请查看当前设置后重试');
      // The native acknowledgement may precede settings/updated. A cached snapshot
      // is not evidence of this mutation; require a fresh matching native event.
      timer=setTimeout(()=>finish({error:Error('桌面已接收修改，但尚未确认生效；请稍后查看当前设置，本次不会自动重发')}),5000);
      const result=await observed;if(result.error)throw result.error;
      if(!connected()||!matches(this.sharedChoices.get(id)))throw Error('聊天设置已再次变化，无法确认本次修改；请查看当前设置');
      return this.sharedChoices.get(id);
    }catch(error){if(error.code===-32601)throw Error('当前桌面版本不支持共享设置修改，请在桌面端调整');throw error}
    finally{clearTimeout(timer);if(agent.settingsUpdate===update)delete agent.settingsUpdate}
  }
  async start(){
    if(this.rpc.reconnecting){
      this.rpc.onDisconnect(()=>this.suspendShared())
      this.rpc.onReconnect(({generation})=>this.restoreShared(generation))
    }else this.rpc.onFailure?.(()=>this.failBackend())
    this.rpc.onNotification(event=>this.onEvent(event))
    this.rpc.onRequest((method,params,id)=>this.onRequest(method,params,id))
    await this.rpc.start()
    if(!this.shared){const configured=await this.rpc.request('config/read',{includeLayers:false});this.externalMcpServers=Object.keys(configured.config?.mcp_servers??{})}
    try{this.models=(await this.rpc.request('model/list',{limit:100})).data??[]}catch{this.models=[]}
    return this
  }
  requireConnection(){
    if(this.closed)throw Error('Host closed')
    if(!this.available)throw Error('桌面连接尚未就绪，请通过共享入口打开桌面并稍后重试；本次任务没有排队')
  }
  isPluginBusy(){
    return Boolean(this.pendingRequests.size||this.nativeRequests.size||this.provisioning.size||this.resuming.size||this.desktopProjects?.pending?.size||
      [...this.live.values()].some(agent=>agent.active||agent.queue.length||agent.settingsUpdate))
  }
  beginPluginReload(){
    this.requireConnection()
    return this.beginPluginShutdown()
  }
  beginPluginShutdown(){
    if(this.closed||this.isPluginBusy())throw Error('Host busy; plugin replacement must wait')
    return this.pluginTransition.begin()
  }
  waitPluginReady(signal){return this.pluginTransition.wait(signal)}
  requirePluginReady(){if(this.pluginTransition.active||this.pluginTransition.error)throw Error('配置正在更新或不可用，请稍后重试；本次操作没有排队')}
  suspendShared(){
    if(this.closed)return
    this.available=false;this.connectionEpoch++;this.sharedChoices.clear()
    for(const abort of this.nativeRequests.values())abort.abort()
    for(const request of this.pendingRequests.values())request.abort.abort()
    this.pendingRequests.clear();this.approvalItems.clear()
    for(const agent of this.live.values()){
      agent.settingsUpdate?.cancel()
      this.discardQueue(agent)
      // Keep the visible history offline, but only notifications from the next
      // connection may take precedence over that connection's fresh snapshot.
      agent.nativeMessages.clear()
      this.end(agent,{kind:'error',error:{message:'桌面连接已断开，任务可能仍在桌面运行。正在重连；未发送的消息不会自动重发。'}},{stopChildren:false,retire:false})
      for(const done of agent.idleWaiters.splice(0))done()
    }
    this.children=new ChildThreads({interrupt:()=>Promise.resolve()})
  }
  visibleHistory(nativeId){
    return this.catalog.readMessages(nativeId).map(m=>({role:m.role,content:[
      {type:'text',text:m.role==='user'?visibleUserText(m.text):m.text},
    ]}))
  }
  async readSharedThread(agent,saved,projectId,current){
    const threadId=saved.nativeId
    let observedProjectId=saved.nativeProjectId
    const validate=thread=>{
      if(!thread||thread.id!==threadId||!thread.cwd||normalize(thread.cwd)!==normalize(saved.cwd)||
          (projectId&&thread.projectId!=null&&thread.projectId!==projectId)||
          (observedProjectId&&thread.projectId!=null&&thread.projectId!==observedProjectId)){
        throw Error('聊天与所选项目或目录不一致，请重新选择聊天')
      }
      if(thread.projectId)observedProjectId=thread.projectId
    }
    // Paginated chats are already hydrated from the bounded local history.
    // Avoid requesting the entire transcript through the shared desktop socket.
    const paginated=saved.historyMode==='paginated'
    const read=await this.rpc.request('thread/read',{threadId,includeTurns:!paginated})
    if(!current())throw Error('聊天连接已变化，本次未提交')
    let thread=read.thread
    validate(thread)
    if(thread.status?.type==='notLoaded'){
      const result=await this.rpc.request('thread/resume',{threadId,excludeTurns:true})
      if(!current())throw Error('聊天连接已变化，本次未提交')
      validate(result?.thread)
      thread=result.thread
      if(thread.status?.type==='notLoaded')throw Error('原聊天尚未加载，请稍后重试')
    }
    const turn=thread.turns?.findLast(t=>t.status==='inProgress')
    if(turn)this.observeTurn(agent,turn.id)
    // The proxy replays turn/started upon subscription. A missing active ID is
    // not evidence that an existing desktop task can safely accept new work.
    if(thread.status?.type==='active'&&!agent.active)throw Error('桌面正在处理该聊天，请等当前任务结束后重试')
    if(thread.canAcceptDirectInput===false)throw Error('桌面暂不接受这条聊天的输入，请在原客户端检查')
    if(observedProjectId&&!saved.nativeProjectId){
      saved.nativeProjectId=observedProjectId
      this.persist()
    }
    this.hydrateShared(agent,thread.turns?.length?thread.turns:read.thread.turns??[])
  }
  async restoreShared(generation){
    const epoch=this.connectionEpoch,current=()=>!this.closed&&this.rpc.ready&&this.rpc.generation===generation&&this.connectionEpoch===epoch
    if(!current())return
    this.available=false
    for(const agent of [...this.live.values()]){
      const saved=this.saved[agent.id]
      try{
        // Refresh the bounded local page before subscribing. Later events from
        // this connection take precedence over the snapshot.
        if(saved.historyMode==='paginated')agent.messages=this.visibleHistory(saved.nativeId)
        await this.rpc.subscribe(saved.nativeId);if(!current())return
        await this.readSharedSettingsAfterSubscribe(agent.id);if(!current())return
        await this.readSharedThread(agent,saved,saved.nativeProjectId,current)
        if(!current())return
      }catch{
        if(!current())return
        // A removed or moved conversation cannot block healthy bindings. The
        // channel will reacquire this handle explicitly on its next interaction.
        this.detach(agent)
      }
    }
    if(current()){this.available=true;await this.ctx.emit('backend/available')}
  }
  threadRows(){
    const timestamp=value=>typeof value==='number'&&value<1e12?value*1000:value
    const external=this.catalog.threads().map(t=>({...t,createdAt:timestamp(t.createdAt),updatedAt:timestamp(t.updatedAt)})),archived=new Set(this.catalog.threads({archived:true}).filter(t=>t.archived).map(t=>t.id)),byNative=new Map(Object.entries(this.saved).map(([id,s])=>[s.nativeId,id]))
    const rows=external.filter(t=>!byNative.has(t.id))
    for(const [id,s] of Object.entries(this.saved)){
      const current=external.find(t=>t.id===s.nativeId)
      if(archived.has(s.nativeId)||(current&&normalize(current.cwd)!==normalize(s.cwd)))continue
      if(s.nativeProjectId&&current?.nativeProjectId&&s.nativeProjectId!==current.nativeProjectId)continue
      const nativeProjectId=current?.nativeProjectId??s.nativeProjectId
      rows.push({...current,id,cwd:s.cwd,...(nativeProjectId?{nativeProjectId}:{}),
        historyMode:current?.historyMode??s.historyMode,title:visibleChatTitle(current?.title,s.title)??id,createdAt:s.createdAt,updatedAt:current?.updatedAt??s.updatedAt,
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
    if(this.shared||!this.web)return {}
    return {...Object.fromEntries((this.externalMcpServers??[]).filter(name=>name!=='codex_wechat').map(name=>['mcp_servers.'+name+'.enabled',false])),
      'mcp_servers.codex_wechat':{url:this.web.origin+'/mcp/'+encodeURIComponent(id),http_headers:{Authorization:'Bearer '+this.web.token},enabled:true,required:true}}
  }
  policy(mode){return mode==='danger-full-access'?{sandbox:'danger-full-access',approvalPolicy:'never',sandboxPolicy:{type:'dangerFullAccess'}}:
    {sandbox:mode,approvalPolicy:'on-request',sandboxPolicy:mode==='workspace-write'?{type:'workspaceWrite',networkAccess:false}:{type:'readOnly'}}}
  registerWorkspace(directory,title){
    if(this.shared){
      this.requireConnection()
      if(!this.desktopProjects)throw Error('当前桌面连接没有项目登记入口，请通过共享启动入口重新打开桌面。')
      return this.desktopProjects.registerWorkspace(directory,title)
    }
    return this.catalog.registerWorkspace(directory,title)
  }
  async create({sessionId,meta={},agentOptions,setup}={}){
    this.requireConnection()
    const epoch=this.connectionEpoch,generation=this.rpc.generation
    const id=sessionId??'session-'+randomUUID();if(!/^[a-zA-Z0-9_-]{1,128}$/.test(id)||this.saved[id]||this.live.has(id)||this.provisioning.has(id)||this.catalog.threads().some(t=>t.id===id))throw Error('Session exists or invalid id')
    const workspaces=this.catalog.listWorkspaces()
    const cwd=meta.cwd??workspaces[0]?.path;if(!cwd)throw Error('请先登记项目目录')
    const matches=workspaces.filter(p=>normalize(p.path)===normalize(cwd))
    if(!matches.length)throw Error('Unregistered workspace')
    const selected=meta.nativeProjectId
    if(selected!==undefined&&(!meta.cwd||!selected||!matches.some(p=>p.nativeProjectId===selected)))throw Error('项目已变化，请重新选择项目')
    if(selected===undefined&&matches.length>1)throw Error('此目录对应多个项目，请按序号重新选择项目')
    const p=this.policy(this.defaultPermission)
    this.provisioning.set(id,{cwd})
    let result,projectId
    try{
      if(this.shared&&this.catalog.findNativeProject){
        let project=this.catalog.findNativeProject(cwd,selected)
        if(selected&&project?.nativeProjectId!==selected)throw Error('桌面项目已变化，请重新选择项目')
        if(!project){await this.registerWorkspace(cwd,this.catalog.listWorkspaces().find(p=>normalize(p.path)===normalize(cwd))?.title??path.basename(cwd));project=this.catalog.findNativeProject(cwd)}
        if(!project?.nativeProjectId)throw Error('桌面项目登记尚未确认，未创建聊天。')
        projectId=project.nativeProjectId
        this.requireConnection()
      }
      if(this.shared&&(this.connectionEpoch!==epoch||this.rpc.generation!==generation))throw Error('桌面连接已变化，未创建聊天；请确认项目后重新发送。')
      result=await this.rpc.request('thread/start',this.shared?{cwd,...(projectId?{projectId}:{})}:{cwd,sandbox:p.sandbox,approvalPolicy:p.approvalPolicy,approvalsReviewer:'user',
      developerInstructions:BRIDGE_GUIDANCE,
      ...(this.rpc.options?.httpOnly?{modelProvider:'wechat_http'}:{}),
      ...(agentOptions?.model&&agentOptions.model!=='default'?{model:agentOptions.model}:{}),config:this.threadConfig(id)})
      const thread=result?.thread
      if(!thread?.id||this.shared&&(!thread.cwd||normalize(thread.cwd)!==normalize(cwd)||
          (projectId&&(thread.projectId!==undefined||matches.length>1)&&thread.projectId!==projectId)))
        throw Error('桌面返回的聊天与项目不一致，未提交需求，请重新选择项目')
      if(this.shared&&(this.connectionEpoch!==epoch||this.rpc.generation!==generation))throw Error('连接已变化，创建结果待核对，请先查看聊天列表')
      this.saved[id]={nativeId:thread.id,cwd,...(projectId||selected?{nativeProjectId:projectId??selected}:{}),
        historyMode:thread.historyMode,createdAt:Date.now(),permission:this.defaultPermission,options:agentOptions??{},title:'新对话'}
      this.persist()
      const handle=await this.makeAgent(id,agentOptions,setup)
      if(this.shared){
        try{await this.rpc.subscribe(thread.id);await this.readSharedSettingsAfterSubscribe(id)}
        catch(error){this.detach(handle.agent);throw error}
      }
      return handle
    }finally{this.provisioning.delete(id)}
  }
  async resume(args){
    this.requireConnection()
    const id=args.resumeSessionId,pending=this.resuming.get(id)
    if(pending){const handle=await pending;if(args.setup)await args.setup(handle.agent.ctx,handle.agent);return {agent:handle.agent,dispose:async()=>{}}}
    const promise=this.resumeOnce(args);this.resuming.set(id,promise)
    try{return await promise}finally{if(this.resuming.get(id)===promise)this.resuming.delete(id)}
  }
  async resumeOnce({resumeSessionId:id,agentOptions,setup,nativeProjectId}){
    if(this.live.has(id))return {agent:this.live.get(id),dispose:async()=>{}}
    const listed=this.threadRows().find(t=>t.id===id);if(!listed)throw Error('Conversation is not in the local catalog')
    if(nativeProjectId&&listed.nativeProjectId&&nativeProjectId!==listed.nativeProjectId)throw Error('项目与聊天不一致')
    const saved=this.saved[id]??{nativeId:id,cwd:listed.cwd,createdAt:listed.createdAt,title:listed.title,permission:this.defaultPermission,options:{}}
    if(listed.nativeProjectId)saved.nativeProjectId=listed.nativeProjectId
    if(listed.historyMode)saved.historyMode=listed.historyMode
    const history=this.visibleHistory(saved.nativeId)
    if(this.shared){
      const epoch=this.connectionEpoch
      this.saved[id]=saved;this.persist()
      const handle=await this.makeAgent(id,{},setup)
      const current=()=>!this.closed&&this.available&&this.connectionEpoch===epoch&&this.live.get(id)===handle.agent
      handle.agent.messages=history
      try{
        await this.rpc.subscribe(saved.nativeId)
        if(!current())throw Error('聊天连接已变化，本次未提交')
        await this.readSharedThread(handle.agent,saved,nativeProjectId,current)
        await this.readSharedSettingsAfterSubscribe(id)
        if(!current())throw Error('聊天连接已变化，本次未提交')
        return handle
      }catch(error){this.detach(handle.agent);throw error}
    }
    const read=await this.rpc.request('thread/read',{threadId:saved.nativeId,includeTurns:false})
    if(read.thread.id!==saved.nativeId||normalize(read.thread.cwd)!==normalize(saved.cwd))throw Error('Conversation identity changed')
    if(['active','running','inProgress'].includes(read.thread.status?.type))throw Object.assign(Error('原会话正在运行，请先停止或等待完成'),{code:'SESSION_BUSY'})
    const p=this.policy(saved.permission)
    this.provisioning.set(id,{cwd:saved.cwd})
    try{await this.rpc.request('thread/resume',{threadId:saved.nativeId,excludeTurns:true,cwd:saved.cwd,
      ...(this.rpc.options?.httpOnly?{modelProvider:'wechat_http'}:{}),
      sandbox:p.sandbox,approvalPolicy:p.approvalPolicy,approvalsReviewer:'user',config:this.threadConfig(id),
      ...(agentOptions?.model&&agentOptions.model!=='default'?{model:agentOptions.model}:{})})
      this.saved[id]=saved;this.persist();const handle=await this.makeAgent(id,agentOptions??saved.options,setup)
      handle.agent.messages=history;return handle
    }finally{this.provisioning.delete(id)}
  }
  originOf(input) { return this.inputOrigins.get(input) ?? {origin:'web'} }
  discardQueue(agent) {
    const removed = agent.queue.splice(0)
    const ids = removed.map(input => this.originOf(input).requestId).filter(Boolean)
    if (ids.length) void this.ctx.emit('session/event',agent.session,{type:'queue/dropped',data:{ids}})
    return removed
  }
  async makeAgent(id,options={},setup){
    const s=this.saved[id],agent={id,options,ctx:null,status:'idle',active:null,queue:[],messages:[],nativeMessages:new Map(),completedItems:new Set(),idleWaiters:[],sections:[]}
    agent.session={id,header:{id,cwd:s.cwd,createdAt:s.createdAt},deriveMessages:()=>agent.messages}
    agent.ctx={get:key=>key==='systemPrompt'?{section:section=>agent.sections.push(section)}:this.ctx.get(key),on:(...a)=>this.ctx.on(...a),effect:fn=>this.ctx.effect(fn)}
    agent.inbox={clear:()=>this.discardQueue(agent)}
    agent.followup=(input, tracking)=>{
      this.requireConnection()
      this.requirePluginReady()
      if(this.live.get(id)!==agent)throw Error('聊天连接已更新，请重新选择聊天')
      if(agent.queue.length>=50)throw Error('消息队列已满')
      if(tracking?.requestId)this.inputOrigins.set(input,{origin:'wechat',requestId:tracking.requestId})
      if(tracking?.verifyTarget)this.inputGuards.set(input,tracking)
      agent.queue.push(input)
      queueMicrotask(()=>this.pump(agent))
    }
    agent.whenIdle=()=>agent.active||agent.queue.length?new Promise(resolve=>agent.idleWaiters.push(resolve)):Promise.resolve()
    agent.cancel=async()=>{if(this.shared)this.requireConnection();this.discardQueue(agent);if(agent.active){agent.active.cancelled=true;agent.active.abort.abort();if(agent.active.nativeId)await this.interruptRoot(s.nativeId,agent.active.nativeId)}for(const r of this.pendingRequests.values())if(r.agent===agent)r.abort.abort();}
    if(setup)await setup(agent.ctx,agent)
    this.live.set(id,agent)
    return {agent,dispose:async()=>{if(this.pluginTransition.active&&!this.closed)return;if(this.shared){this.discardQueue(agent);if(agent.active){agent.active.abort.abort();agent.active.abort=new AbortController()}return}await agent.cancel();await agent.whenIdle();this.live.delete(id)}}
  }
  async pump(agent){
    if(agent.active||!agent.queue.length||this.closed||!this.available)return
    const input=agent.queue.shift(),saved=this.saved[agent.id],number=++this.serial
    agent.active={number,...this.originOf(input),nativeId:null,items:new Map(),lastText:'',abort:new AbortController()};agent.status='running'
    this.ctx.emit('session/event',agent.session,{type:'turn/start',data:{turn:number,...this.originOf(input)}})
    const p=this.policy(saved.permission)
    const text=(input.content??[]).map(c=>c.text??'').join('\n')
    const channel=[windowsPatchGuidance(this.rpc.options?.executable),...agent.sections.map(s=>s.text)].filter(Boolean).join('\n')
    const guard=this.inputGuards.get(input)
    this.inputGuards.delete(input)
    try{
      if (guard?.requireReadOnly) {
        if (this.shared) {
          try { await this.readSharedSettings(agent.id) }
          catch { throw Error('无法核实桌面只读设置，本次未提交。') }
        }
        const permission=this.shared?this.sharedPermission(agent.id):saved.permission
        if(permission!=='read-only')throw Error('当前聊天未确认只读权限，本次未提交。请先核对权限模式。')
      }
      if (guard) {
        if (agent.active?.number!==number || agent.active.cancelled || !this.available) {
          throw Error('状态已变化，本次未提交。')
        }
        guard.verifyTarget()
      }
      agent.messages.push(input);agent.messages=agent.messages.slice(-200)
      const images=this.imageInputs(input.attachments)
      if(!this.shared&&saved.title==='新对话'){
        saved.title=text.replace(/\s+/g,' ').slice(0,100)||'新对话';this.persist()
        await this.rpc.request('thread/name/set',{threadId:saved.nativeId,name:saved.title})
      }
      const result=await this.rpc.request('turn/start',this.shared?{threadId:saved.nativeId,input:[{type:'text',text},...images]}:{threadId:saved.nativeId,cwd:saved.cwd,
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
    this.pluginTransition.close();for(const abort of this.nativeRequests.values())abort.abort()
    this.failing=Promise.resolve().then(async()=>{
      try{
        for(const agent of this.live.values()){
      this.discardQueue(agent)
          try{this.end(agent,{kind:'error',error:{message:'Codex 连接或子任务停止失败，请重启本地组件'}},{stopChildren:false})}catch{}
          finally{for(const done of agent.idleWaiters.splice(0))done()}
        }
      }finally{await this.rpc.close()}
    })
    return this.failing
  }
  async interruptRoot(threadId,turnId){
    if(this.shared){
      // Only explicit user cancellation invokes this operation. The shared mux
      // validates current descendant ownership and interrupts children before root.
      // Detach/completion retain the ledger's no-op interrupt callback.
      await this.rpc.request('bridge/cancelTurn',{threadId,turnId})
      await this.children.stopRoot(threadId,turnId)
      return
    }
    try{await this.children.stopRoot(threadId,turnId);await this.rpc.request('turn/interrupt',{threadId,turnId})}
    catch(error){await this.failBackend();throw error}
  }
  end(agent,reason,{stopChildren=true,retire=true}={}){
    if(!agent.active)return
    const {origin,requestId}=agent.active
    const turn=agent.active.number;if(retire&&agent.active.nativeId)this.retiredTurns.add(agent.active.nativeId);if(this.retiredTurns.size>1000)this.retiredTurns.delete(this.retiredTurns.values().next().value);agent.active.abort.abort()
    if(stopChildren&&agent.active.nativeId)void this.children.completeRoot(this.saved[agent.id].nativeId,agent.active.nativeId).catch(()=>this.failBackend()).catch(()=>{})
    for(const r of this.pendingRequests.values())if(r.agent===agent)r.abort.abort()
    agent.active=null;agent.status='idle';this.saved[agent.id].updatedAt=Date.now();this.persist()
    this.ctx.emit('session/event',agent.session,{type:'turn/end',data:{turn,reason,origin,requestId}})
    if(agent.queue.length)queueMicrotask(()=>this.pump(agent));else for(const done of agent.idleWaiters.splice(0))done()
  }
  onEvent(event){
    if(this.shared&&event.method==='thread/settings/updated'){for(const [id,agent] of this.live)if(this.saved[id]?.nativeId===event.params?.threadId){agent.settingsRevision={};this.sharedChoices.set(id,event.params.threadSettings);agent.settingsUpdate?.observe(event.params.threadSettings)};return}
    // Resolution is cancellation, not an observation to replay to a new plugin.
    if(event.method==='serverRequest/resolved'){this.nativeRequests.get(event.params?.requestId)?.abort();this.pendingRequests.get(event.params?.requestId)?.abort.abort();return}
    const epoch=this.connectionEpoch
    return this.pluginTransition.dispatch(value=>{if(!this.closed&&this.connectionEpoch===epoch)return this.dispatchEvent(value)},event)
  }
  dispatchEvent(event){
    try{return Promise.resolve(this.handleEvent(event)).catch(async error=>{await this.failBackend();throw error})}
    catch(error){return this.failBackend().then(()=>{throw error})}
  }
  nativeMessage(agent,turnId,item,{snapshot=false}={}){
    if(!item?.id||!['agentMessage','userMessage'].includes(item.type))return
    const key=JSON.stringify([turnId,item.id]),existing=agent.nativeMessages.get(key)
    if(snapshot&&existing)return
    const m=item.type==='agentMessage'?message(String(item.text??'')):{role:'user',content:(item.content??[]).filter(c=>c.type==='text').map(c=>({type:'text',text:visibleUserText(c.text??'')}))}
    if(existing){const index=agent.messages.indexOf(existing);if(index>=0)agent.messages[index]=m}else agent.messages.push(m)
    agent.nativeMessages.set(key,m)
  }
  hydrateShared(agent,turns){
    // Native item IDs correlate the initial snapshot with notifications delivered
    // while thread/read was in flight; newer completed messages win over the snapshot.
    if(!turns.length)return
    const liveMessages=agent.nativeMessages;agent.nativeMessages=new Map();agent.messages=[]
    for(const turn of turns)for(const item of turn.items??[]){
      const key=JSON.stringify([turn.id,item.id]),live=liveMessages.get(key)
      if(live){agent.nativeMessages.set(key,live);agent.messages.push(live);liveMessages.delete(key)}
      else this.nativeMessage(agent,turn.id,item,{snapshot:true})
      if(agent.active?.nativeId===turn.id&&!agent.active.items.has(item.id))agent.active.items.set(item.id,item)
    }
    for(const [key,m] of liveMessages){agent.nativeMessages.set(key,m);agent.messages.push(m)}
  }
  observeTurn(agent,turnId){
    if(agent.active||!turnId||this.retiredTurns.has(turnId))return
    agent.active={number:++this.serial,nativeId:turnId,items:new Map(),lastText:'',abort:new AbortController(),external:true,origin:'desktop'};agent.status='running'
    this.children.registerRoot(this.saved[agent.id].nativeId,turnId,agent)
    this.ctx.emit('session/event',agent.session,{type:'turn/start',data:{turn:agent.active.number,origin:'desktop'}})
  }
  detach(agent){
    agent.settingsUpdate?.cancel()
    this.discardQueue(agent)
    this.end(agent,{kind:'aborted'})
    this.live.delete(agent.id)
  }
  handleEvent({method,params:p={}}){
    if(method==='serverRequest/resolved'){this.pendingRequests.get(p.requestId)?.abort.abort();return}
    if(this.closed)return

    const agent=[...this.live.values()].find(a=>this.saved[a.id].nativeId===(p.threadId??p.thread?.id))
    if(method==='bridge/childVerified'){
      if(!this.shared)return
      if(agent)this.observeTurn(agent,p.turnId)
      return this.children.verifyChild(p)
    }
    if(this.shared&&agent&&method==='thread/closed'){this.sharedChoices.delete(agent.id);this.detach(agent);return}
    if(this.shared&&agent&&(method==='turn/started'||method==='item/started'))this.observeTurn(agent,p.turn?.id??p.turnId)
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
      else if(!['reasoning','userMessage'].includes(p.item.type))this.ctx.emit('session/event',agent.session,{type:'tool/call',data:{turn:active.number,origin:active.origin,requestId:active.requestId,callId:p.item.id,name:({commandExecution:'运行命令',fileChange:'修改文件',mcpToolCall:'使用工具',webSearch:'搜索资料'})[p.item.type]??'处理任务'}})
    } else if(method==='item/agentMessage/delta'){
      this.ctx.emit('agent/assistant-stream',{agent,frame:{type:'chunk',attemptId:p.itemId,turn:active.number,chunk:{type:'text-delta',text:p.delta}}})
    } else if(this.shared&&active.external&&method==='item/completed'&&p.item?.type==='userMessage'){
      this.nativeMessage(agent,turnId,p.item)
    } else if(method==='item/completed'&&p.item?.type==='agentMessage'){
      const key=JSON.stringify([turnId,p.item.id]);if(this.shared&&agent.completedItems.has(key))return observed
      if(this.shared)agent.completedItems.add(key)
      const m=message(String(p.item.text??''));active.lastText=p.item.text??'';if(this.shared)this.nativeMessage(agent,turnId,p.item);else agent.messages.push(m)
      this.ctx.emit('session/event',agent.session,{type:'assistant/message',data:{turn:active.number,origin:active.origin,requestId:active.requestId,message:m}})
      this.ctx.emit('agent/assistant-stream',{agent,frame:{type:'end',attemptId:p.item.id,turn:active.number}})
    } else if(method==='turn/completed'){
      this.end(agent,p.turn.status==='completed'?{kind:'completed'}:p.turn.status==='interrupted'?{kind:'aborted'}:{kind:'error',error:{message:p.turn.error?.message??'Codex turn failed'}})
    }
    return observed
  }
  async onRequest(method,p,id){
    const abort=new AbortController(),epoch=this.connectionEpoch
    this.nativeRequests.set(id,abort)
    try{
      if(this.pluginTransition.active)await this.waitPluginReady(abort.signal)
      if(abort.signal.aborted||epoch!==this.connectionEpoch)return undefined
      return await this.onReadyRequest(method,p,id)
    }catch(error){if(abort.signal.aborted)return undefined;throw error}
    finally{if(this.nativeRequests.get(id)===abort)this.nativeRequests.delete(id)}
  }
  async onReadyRequest(method,p,id){
    if(this.closed)throw Error('Host closed')
    const epoch=this.connectionEpoch
    const direct=[...this.live.values()].find(a=>this.saved[a.id].nativeId===p.threadId)
    // This is a native request delivered only by the authenticated, scoped RPC.
    // Late subscription replay can precede both an item preview and thread/read.
    if(this.shared&&direct)this.observeTurn(direct,p.turnId)
    const scope=direct?null:await this.children.waitForOwner({threadId:p.threadId,turnId:p.turnId}).catch(()=>{throw Error('Request does not belong to an active turn')})
    const agent=direct??scope?.owner
    if(this.closed||epoch!==this.connectionEpoch||!agent?.active||agent.active.cancelled||!p.turnId||(scope?scope.rootTurnId: p.turnId)!==agent.active.nativeId)throw Error('Request does not belong to an active turn')
    if(this.shared&&method==='item/permissions/requestApproval')return undefined
    let mcpPreview
    if(this.shared&&method==='mcpServer/elicitation/request'){mcpPreview=sharedMcpPreview(p);if(mcpPreview===null)return undefined}
    if(method==='item/permissions/requestApproval')return {permissions:{},scope:'turn'}
    // This MCP endpoint is owned by this host; its tools enforce session and file
    // boundaries themselves. No persistent approval is granted to other servers.
    if(!this.shared&&method==='mcpServer/elicitation/request'){
      const schema=p.requestedSchema
      if(p.serverName==='codex_wechat'&&p.mode==='form'&&p._meta?.codex_approval_kind==='mcp_tool_call'&&schema?.type==='object'&&schema.properties&&typeof schema.properties==='object'&&!Array.isArray(schema.properties)&&Object.keys(schema.properties).length===0)return {action:'accept',content:{}}
      return {action:'decline',content:null}
    }
    const abort=new AbortController();agent.active.abort.signal.addEventListener('abort',()=>abort.abort(),{once:true})
    const record={agent,abort};this.pendingRequests.set(id,record)
    try{
      if(mcpPreview!==undefined){
        const request={agent,toolName:'原生工具调用（仅本次）',reason:mcpPreview,displayReason:mcpPreview,operation:describeNativeOperation(p.serverName,p._meta.tool_name,p._meta.tool_params),signal:abort.signal}
        const answer=await this.ctx.waterfall('approval/request',request,()=>this.web?this.web.interaction({...request,kind:'approval'}):Promise.resolve('cancelled'))
        if(abort.signal.aborted)return undefined
        return answer==='allowed-once'?{action:'accept',content:{}}:{action:answer==='rejected'?'decline':'cancel',content:null}
      }
      if(['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(method)){
        const item=this.approvalItems.get(JSON.stringify([p.threadId,p.turnId,p.itemId]))??(!scope?agent.active.items.get(p.itemId):null)
        if(method.includes('fileChange')&&!item?.changes)throw Error('Missing file change preview')
        const preview=formatApprovalPreview(method,p,item)
        const request={agent,toolName:method.includes('fileChange')?'文件修改':'执行命令',reason:preview,displayReason:preview,signal:abort.signal}
        const answer=await this.ctx.waterfall('approval/request',request,()=>this.web?this.web.interaction({...request,kind:'approval'}):Promise.resolve('cancelled'))
        if(this.shared&&abort.signal.aborted)return undefined
        return {decision:selectApprovalDecision(answer,p.availableDecisions)}
      }
      if(method==='item/tool/requestUserInput'){
        const request={agent,questions:p.questions,signal:abort.signal}
        const answer=await this.ctx.waterfall('user-questions/request',request,()=>this.web?this.web.interaction({...request,kind:'question'}):Promise.resolve({answers:[]}))
        if(this.shared&&abort.signal.aborted)return undefined
        return {answers:Object.fromEntries((answer?.answers??[]).map(a=>[a.id,{answers:[...(a.selected??[]),...(a.custom?[a.custom]:[])]}]))}
      }
      throw Error('Unsupported Codex server request')
    }finally{abort.abort();if(this.pendingRequests.get(id)===record)this.pendingRequests.delete(id)}
  }
  async callTool(id,name,args,{signal}={}){
    if(signal?.aborted)throw Error('Tool call cancelled')
    const agent=this.live.get(id);if(!agent?.active||agent.active.cancelled||agent.active.abort.signal.aborted)throw Error('Tool request outside active turn')
    const tool=this.tools.get(name);if(!tool)throw Error('Unknown tool')
    if(name==='wechat_send_file'){
      args={...args}
      const active=agent.active,epoch=this.connectionEpoch,abort=new AbortController()
      const combined=AbortSignal.any([active.abort.signal,...(signal?[signal]:[]),abort.signal])
      const assertCurrent=()=>{if(this.closed||!this.available||combined.aborted||this.live.get(id)!==agent||agent.active!==active||active.cancelled||this.connectionEpoch!==epoch)throw Error('Tool call cancelled or outside active turn')}
      assertCurrent()
      const file=prepareOutboundFile({given:args.path,project:this.saved[id].cwd,mediaDir:this.mediaDir,stateDir:this.stateDir,privateRoots:this.privateRoots,maxBytes:this.maxOutboundBytes})
      const key=Symbol('outbound-file'),record={agent,abort};this.pendingRequests.set(key,record)
      try{
        // Trusted tool hook captures the bridge destination before any approval wait.
        const delivery=this.initiator.run(agent,()=>tool.prepareDelivery?.({...args},{assertCurrent,expectedSha256:file.sha256}))
        if(file.outside){
          const destination=args.toUserId?String(args.toUserId):'当前绑定的微信会话'+(delivery?.destination?'（'+delivery.destination+'）':'')
          const preview=outboundPreview(file,destination)
          const request={agent,toolName:'发送项目外文件（仅本次）',reason:preview,displayReason:preview,signal:combined}
          const answer=await waitForApproval(this.ctx.waterfall('approval/request',request,()=>typeof this.web?.interaction==='function'?this.web.interaction({...request,kind:'approval'}):Promise.resolve('cancelled')),combined)
          assertCurrent()
          if(answer!=='allowed-once')throw Error('项目外文件发送未获本次批准；已取消（需要可用的审批入口）')
        }
        assertCurrent()
        const frozenArgs={...args,path:file.path}
        return await this.toolSignals.run(combined,()=>this.initiator.run(agent,()=>delivery?delivery.execute(frozenArgs):tool.execute(frozenArgs)))
      }finally{abort.abort();this.pendingRequests.delete(key);file.cleanup()}
    }
    return this.toolSignals.run(signal,()=>this.initiator.run(agent,()=>tool.execute(args)))
  }
  async sendFromWeb({sessionId,cwd,nativeProjectId,text}){
    this.requirePluginReady()
    if(typeof text!=='string'||!text.trim()||text.length>16000)throw Error('请输入有效消息')
    const verifyTarget=()=>{
      if(nativeProjectId!==undefined&&(!nativeProjectId||!cwd||!this.catalog.listWorkspaces().some(p=>
        p.nativeProjectId===nativeProjectId&&normalize(p.path)===normalize(cwd))))throw Error('项目已变化，请重新选择')
      if(!sessionId||!cwd)return
      const row=this.threadRows().find(t=>t.id===sessionId)
      if(!row||normalize(row.cwd)!==normalize(cwd)||(nativeProjectId&&row.nativeProjectId&&row.nativeProjectId!==nativeProjectId))
        throw Error('聊天与所选项目不一致，请重新选择')
    }
    verifyTarget()
    const handle=sessionId?await this.resume({resumeSessionId:sessionId,nativeProjectId}):
      await this.create({meta:{cwd,nativeProjectId},agentOptions:{provider:'codex',model:this.defaultModel??'default'}})
    sessionId=handle.agent.id
    handle.agent.followup({role:'user',source:{kind:'user'},content:[{type:'text',text}]},{verifyTarget})
    return {sessionId:handle.agent.id}
  }
  async close(){
    this.closed=true
    this.pluginTransition.close();for(const abort of this.nativeRequests.values())abort.abort()
    for(const agent of this.live.values()){if(this.shared)this.detach(agent);else{await agent.cancel().catch(()=>{});this.end(agent,{kind:'aborted'})}}
    await this.rpc.close()
  }
}
function optionsModel(agent){return agent.options?.model&&agent.options.model!=='default'?agent.options.model:null}

// Native MCP tool authorization only; ordinary elicitation forms remain desktop-owned.
function sharedMcpPreview(p){
  const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v),meta=p._meta,schema=p.requestedSchema
  if(p.mode!=='form'||typeof p.serverName!=='string'||!p.serverName.trim()||!object(meta)||meta.codex_approval_kind!=='mcp_tool_call'||typeof meta.tool_name!=='string'||!meta.tool_name.trim()||!Object.hasOwn(meta,'tool_params')||!object(meta.tool_params)||!object(schema)||schema.type!=='object'||Object.keys(schema).length!==2||!object(schema.properties)||Object.keys(schema.properties).length!==0)return null
  // Serialize the actual arguments, never the shortened display value supplied by UI.
  const content=JSON.stringify({server:p.serverName,tool:meta.tool_name,arguments:meta.tool_params},null,2)
  if(Buffer.byteLength(content,'utf8')>64*1024)throw Error('无法审批：完整工具预览过大，请在桌面端处理')
  let longest=2;for(const match of content.matchAll(/`+/g))longest=Math.max(longest,match[0].length)
  const fence='`'.repeat(longest+1)
  return '请求调用原生工具（仅本次）\n以下为完整服务、工具及参数；文件发送工具会按所列路径传输文件。\n\n'+fence+'json\n'+content+'\n'+fence
}
