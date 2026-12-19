import { mkdirSync, readFileSync, writeFileSync, openSync, closeSync, unlinkSync, existsSync, appendFileSync, statSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createContext } from './context.mjs'
import { createPluginScope } from './plugin-scope.mjs'
import { ConfigReload, readConfigFile } from './config-reload.mjs'
import { createWebHost } from './web.mjs'
import { CodexRpc } from './rpc.mjs'
import { DesktopConnection } from './desktop-connection.mjs'
import { CodexCatalog } from './catalog.mjs'
import { DesktopProjects } from './desktop-projects.mjs'
import { CodexHost } from './codex-host.mjs'
import { registerMcp } from './mcp.mjs'
import { registerDesktopMcp } from './desktop-mcp.mjs'
import { protectStateDirectory } from './private-state.mjs'
import { apply } from '../vendor/dsh-wechat/lib/index.js'
import { resolvePaths } from '../vendor/dsh-wechat/lib/store.js'
import { normalizeConfig as normalizeWechatConfig } from '../vendor/dsh-wechat/lib/config.js'

export const VERSION='0.9.2'
const outboundLimit=config=>config.wechat?.media?.maxOutboundBytes??50*1024*1024
export function defaultStateDir(){return path.join(process.env.LOCALAPPDATA??path.join(homedir(),'.local','state'),'codex-Wechat-Plugin')}
export function resolveConfig(input={}){
  if(!input||Array.isArray(input)||typeof input!=='object')throw Error('配置必须是 JSON 对象')
  if(input.wechat!==undefined&&input.wechat!==false&&(!input.wechat||typeof input.wechat!=='object'||Array.isArray(input.wechat)))throw Error('微信配置必须是对象或 false')
  const stateDir=path.resolve(input.stateDir??defaultStateDir()),codexHome=path.resolve(input.codexHome??path.join(homedir(),'.codex'))
  if(!path.isAbsolute(input.stateDir??stateDir)||!path.isAbsolute(input.codexHome??codexHome))throw Error('数据目录必须使用完整路径')
  const relative=path.relative(codexHome,stateDir)
  if(relative===''||(!relative.startsWith('..')&&!path.isAbsolute(relative)))throw Error('组件数据目录必须放在 Codex 配置目录之外')
  if(!['read-only','workspace-write'].includes(input.defaultPermission??'read-only'))throw Error('默认权限只能为只读或项目写入；完全权限必须在聊天中单独启用')
  if(input.desktopRuntimePath!==undefined&&(typeof input.desktopRuntimePath!=='string'||!path.isAbsolute(input.desktopRuntimePath)))throw Error('桌面连接配置必须使用完整路径')
  if(input.desktopRuntimeDir!==undefined&&(typeof input.desktopRuntimeDir!=='string'||!path.isAbsolute(input.desktopRuntimeDir)))throw Error('桌面连接目录必须使用完整路径')
  if(input.desktopRuntimeDir!==undefined&&input.desktopRuntimePath!==undefined)throw Error('不能同时设置桌面连接目录与固定连接文件')
  const port=input.port??0;if(!Number.isInteger(port)||port<0||port>65535)throw Error('无效端口')
  if(input.wechat?.media?.dir!=null&&(typeof input.wechat.media.dir!=='string'||!path.isAbsolute(input.wechat.media.dir)))throw Error('附件目录必须使用完整路径')
  const wechat=input.wechat===false?false:normalizeWechatConfig({autoLogin:false,qrInCard:true,...input.wechat,stateDir:path.join(stateDir,'wechat'),logLevel:input.wechat?.logLevel??'error'})
  if(wechat!==false&&!Number.isSafeInteger(wechat.media.maxOutboundBytes))throw Error('发送文件大小限制必须是安全整数')
  const mediaDir=resolvePaths({...wechat,stateDir:path.join(stateDir,'wechat')}).media
  const native=path.join(process.env.APPDATA??'', 'npm','node_modules','@openai','codex','node_modules','@openai','codex-win32-x64','vendor','x86_64-pc-windows-msvc','bin','codex.exe')
  return {...input,wechat,stateDir,codexHome,mediaDir,port,defaultPermission:input.defaultPermission??'read-only',executable:input.executable??(process.platform==='win32'&&existsSync(native)?native:'codex')}
}

export function acquireLock(stateDir){
  mkdirSync(stateDir,{recursive:true,mode:0o700})
  const file=path.join(stateDir,'instance.lock')
  for(let attempt=0;attempt<2;attempt++){
    try{const fd=openSync(file,'wx',0o600);writeFileSync(fd,JSON.stringify({pid:process.pid}));closeSync(fd)
      return ()=>{try{if(JSON.parse(readFileSync(file,'utf8')).pid===process.pid)unlinkSync(file)}catch{}}
    }catch(error){
      if(error.code!=='EEXIST')throw error
      let pid;try{pid=JSON.parse(readFileSync(file,'utf8')).pid}catch{throw Error('实例锁损坏，请先确认组件没有运行，再移除 instance.lock')}
      if(!Number.isInteger(pid)||pid<=0)throw Error('实例锁无效')
      try{process.kill(pid,0);throw Error('组件已经运行，请打开已有页面')}catch(e){if(e.code!=='ESRCH')throw e}
      unlinkSync(file)
    }
  }
  throw Error('无法获取实例锁')
}

export async function createApplication(input={},dependencies={}){
  let config=resolveConfig(input)
  protectStateDirectory(config.stateDir)
  if(config.wechat?.media?.dir)protectStateDirectory(config.mediaDir)
  const release=acquireLock(config.stateDir)
  const ctx=createContext(),web=createWebHost(ctx,{port:config.port})
  let host,unregister,unregisterDesktop,closing,reload,pluginScope,plugin,pluginHealthy=false
  const runtimeFile=path.join(config.stateDir,'runtime.json')
  const close=()=>closing??=(async()=>{
    try{await reload?.close();await host?.close()}finally{
      try{try{await pluginScope?.dispose()}finally{await ctx.dispose()}}finally{
        unregister?.();unregisterDesktop?.();await web.close()
        try{if(JSON.parse(readFileSync(runtimeFile,'utf8')).pid===process.pid)unlinkSync(runtimeFile)}catch{}
        release()
      }
    }
  })()
  const mount=async(next,startPaused=false)=>{
    if(next.wechat===false||next.wechat.enabled===false){pluginScope=null;plugin=null;pluginHealthy=true;return}
    const scope=createPluginScope(ctx)
    try{
      const lifecycle=(dependencies.applyWechat??apply)(scope,next.wechat,{startPaused})
      if(!lifecycle?.ready||typeof lifecycle.quiesce!=='function')throw Error('微信插件缺少生命周期接口')
      await lifecycle.ready
      pluginScope=scope;plugin=lifecycle;pluginHealthy=true
    }catch(error){await scope.dispose().catch(()=>{});throw error}
  }
  try{
    const catalog=dependencies.catalog??new CodexCatalog({codexHome:config.codexHome,stateDir:config.stateDir})
    for(const project of config.projects??[])catalog.registerWorkspace(project.path,project.title)
    const rpc=dependencies.rpc??(config.desktopRuntimeDir?new DesktopConnection({runtimeDir:config.desktopRuntimeDir}):config.desktopRuntimePath?new DesktopConnection({runtimePath:config.desktopRuntimePath}):new CodexRpc({executable:dependencies.executableOverride??config.executable,codexHome:config.codexHome,cwd:config.stateDir,model:config.model,httpOnly:config.httpOnly===true}))
    await web.start()
    ctx.get('webServer').register({kind:'prefix',path:'/api/shutdown',handler:async(req,res)=>{
      if(req.method!=='POST'){res.writeHead(405);res.end();return}
      res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true}))
      setImmediate(()=>void close().catch(()=>{process.exitCode=1}))
    }})
    // The installer has a separate authenticated, fail-closed stop path. Older
    // versions must never interpret this request as an unconditional shutdown.
    let preparingUpdate=false
    ctx.get('webServer').register({kind:'prefix',path:'/api/prepare-update',handler:async(req,res)=>{
      if(req.method!=='POST'){res.writeHead(405);res.end();return}
      const busy=()=>closing||!host||host.closed||host.pluginTransition.active||host.isPluginBusy()||web.hasPending
      const refuse=()=>{res.writeHead(409);res.end()}
      if(preparingUpdate||busy()||plugin?.isBusy())return refuse()
      preparingUpdate=true
      const old=plugin
      try {
        if(old&&!await old.quiesce(busy))return refuse()
        if(busy()||old!==plugin||old?.isBusy()){
          if(old===plugin&&!closing)await old?.resumeIngress()
          return refuse()
        }
        // An idle shared host may be offline because the user exited the desktop to upgrade.
        try{host.beginPluginShutdown()}catch{
          if(old===plugin&&!closing)await old?.resumeIngress()
          return refuse()
        }
        res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true}))
        setImmediate(()=>void close().catch(()=>{process.exitCode=1}))
      }finally{preparingUpdate=false}
    }})
    const desktopProjects=rpc.ownsBackend===false?new DesktopProjects({catalog,getConnection:()=>({
      ready:rpc.ready,generation:rpc.generation??0,...(rpc.current?.desktopLaunch??rpc.desktopLaunch??{}),
    })}):null
    host=new CodexHost(ctx,{rpc,catalog,stateDir:config.stateDir,mediaDir:config.mediaDir,maxOutboundBytes:outboundLimit(config),privateRoots:[config.codexHome,...(dependencies.configFile?[path.dirname(path.resolve(dependencies.configFile))]:[])],defaultModel:config.model,defaultPermission:config.defaultPermission,web,desktopProjects})
    unregister=registerMcp(ctx,host,web)
    if(host.shared)unregisterDesktop=registerDesktopMcp(ctx,host,web)
    ctx.get('tools').register({name:'wechat_ask_user',description:'Ask the owner a concise question with optional choices; wait for the answer in WeChat or the local page.',
      parameters:{type:'object',properties:{question:{type:'string'},options:{type:'array',items:{type:'string'},maxItems:5}},required:['question'],additionalProperties:false},
      execute:async args=>{
        if(typeof args.question!=='string'||!args.question.trim()||args.question.length>4000||args.options!==undefined&&(!Array.isArray(args.options)||args.options.length>5||args.options.some(x=>typeof x!=='string'||!x.trim()||x.length>200)))throw Error('无效问题')
        const agent=ctx.get('agents').currentInitiator();if(!agent?.active)throw Error('会话不在运行中')
        const toolSignal=host.toolSignals.getStore()
        const request={agent,signal:toolSignal?AbortSignal.any([agent.active.abort.signal,toolSignal]):agent.active.abort.signal,questions:[{id:'owner',header:'请回答',question:args.question,options:(args.options??[]).map(label=>({label,description:''}))}]}
        const result=await ctx.waterfall('user-questions/request',request,()=>web.interaction({...request,kind:'question'}))
        return JSON.stringify(result)
      }})
    await host.start()
    await mount(config)
    if(dependencies.configFile){
      reload=new ConfigReload({file:dependencies.configFile,current:config,intervalMs:dependencies.reloadIntervalMs??1000,
        isAvailable:()=>pluginHealthy,
        normalize:value=>resolveConfig(dependencies.forceNoWechat?{...value,wechat:false}:value),
        apply:async(next,{signal,stillCurrent})=>{
          const busy=()=>preparingUpdate||host.closed||!host.available||host.isPluginBusy()||Boolean(plugin?.isBusy())
          if(signal.aborted||busy())return false
          if(plugin&&!await plugin.quiesce(()=>host.isPluginBusy()))return false
          // Revalidate after stopping ingress; a newer file or native turn wins.
          if(!await stillCurrent()||signal.aborted||busy()){await plugin?.resumeIngress();return false}
          try{if(next.wechat?.media?.dir)protectStateDirectory(next.mediaDir)}catch(error){await plugin?.resumeIngress();throw error}
          const previous=config,oldScope=pluginScope
          let end
          try{end=host.beginPluginReload()}catch(error){await plugin?.resumeIngress();if(host.closed||!host.available||host.isPluginBusy())return false;throw error}
          try{
            pluginHealthy=false;await oldScope?.dispose();pluginScope=null;plugin=null
            if(signal.aborted)return false
            host.mediaDir=next.mediaDir;host.maxOutboundBytes=outboundLimit(next)
            try{await mount(next,true);config=next}
            catch(error){
              host.mediaDir=previous.mediaDir;host.maxOutboundBytes=outboundLimit(previous)
              if(!signal.aborted)await mount(previous,true)
              throw error
            }
            return true
          }finally{try{await end()}finally{if(!signal.aborted)await plugin?.resumeIngress()}}
        },
      })
      ctx.set('configReload',reload);reload.start()
    }
    writeFileSync(runtimeFile,JSON.stringify({pid:process.pid,origin:web.origin,url:web.url,version:VERSION}),{mode:0o600})
    return {ctx,web,host,get config(){return config},reload,close}
  }catch(error){await close().catch(()=>{});throw error}
}

async function main(){
  const args=process.argv.slice(2);let file,executableOverride,noWechat=false,check=false
  for(let i=0;i<args.length;i++){
    if(args[i]==='--config'&&args[i+1])file=path.resolve(args[++i])
    else if(args[i]==='--native-exe'&&path.isAbsolute(args[i+1]??''))executableOverride=args[++i]
    else if(args[i]==='--no-wechat')noWechat=true
    else if(args[i]==='--check')check=true
    else throw Error('用法：node host/main.mjs [--config 完整配置路径] [--native-exe 完整路径] [--no-wechat] [--check]')
  }
  const defaultFile=path.join(defaultStateDir(),'config.json')
  const configFile=file??defaultFile
  const input=file||existsSync(defaultFile)?JSON.parse(await readConfigFile(configFile)):{}
  if(noWechat||check)input.wechat=false
  if(!check){
    const config=resolveConfig(input);protectStateDirectory(config.stateDir)
    const folder=path.join(config.stateDir,'logs');protectStateDirectory(folder)
    const logfile=path.join(folder,'host.log')
    const log=(level,values)=>{try{
      if(existsSync(logfile)&&statSync(logfile).size>2*1024*1024){const previous=logfile+'.1';if(existsSync(previous))unlinkSync(previous);renameSync(logfile,previous)}
      appendFileSync(logfile,new Date().toISOString()+' '+level+' '+values.map(String).join(' ')+'\n',{mode:0o600})
    }catch{}}
    for(const level of ['log','warn','error']){const original=console[level].bind(console);console[level]=(...values)=>{log(level,values);original(...values)}}
  }
  const app=await createApplication(input,{executableOverride,...(check?{}:{configFile,forceNoWechat:noWechat})})
  console.log(`codex-Wechat ${VERSION} 已启动：${app.web.origin}。请用 scripts/open-page.ps1 打开已认证页面。`)
  if(check){const ready=app.host.available!==false;console.log(ready?'Codex 连接检查通过；未启动微信接收、未运行模型任务。':'桌面共享连接尚未就绪；请从共享启动入口打开桌面端。');await app.close();if(!ready)process.exitCode=1;return}
  let stopping=false
  const stop=async()=>{if(stopping)return;stopping=true;await app.close();process.exitCode=0}
  process.once('SIGINT',stop);process.once('SIGTERM',stop)
  const fail=async()=>{console.error('组件遇到未处理错误，正在停止；请重新启动。');await app.close().catch(()=>{});process.exitCode=1}
  process.once('uncaughtException',fail);process.once('unhandledRejection',fail)
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  main().catch(error=>{console.error('启动失败：'+error.message);process.exitCode=1})
}
