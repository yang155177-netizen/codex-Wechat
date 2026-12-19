import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const html=fs.readFileSync(new URL('../host/web-ui.html',import.meta.url),'utf8')
class Element {
  constructor(){this.children=[];this.style={};this.attributes={};this.value='';this.textContent='';this.disabled=false;this.scrollHeight=0;this.scrollTop=0;this.clientHeight=0}
  append(...items){this.children.push(...items)}
  replaceChildren(...items){this.children=items}
  add(option){this.children.push(option)}
  get options(){return this.children}
  set selectedIndex(index){this.value=this.children[index]?.value??''}
  getAttribute(name){return this.attributes[name]??null}
  set src(value){this.attributes.src=value}
  get src(){return this.attributes.src}
}
function ui(responses={}) {
  const elements=new Map(),calls=[]
  const get=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id)}
  const context=vm.createContext({document:{getElementById:get,createElement:()=>new Element()},
    Option:function(text,value){return {textContent:text,value}},
    fetch:async(url,options)=>{calls.push({url,options});const result=responses[url]??{body:[]};return {ok:(result.status??200)<400,status:result.status??200,text:async()=>JSON.stringify(result.body)}},
    prompt:()=>null,confirm:()=>true,console,encodeURIComponent,decodeURIComponent,setInterval:()=>{},
  })
  const source=html.match(/<script>([\s\S]*?)<\/script>/)[1]
  vm.runInContext(source.slice(0,source.lastIndexOf('\n(async()=>')),context)
  return {get,calls,run:code=>vm.runInContext(code,context)}
}

test('bot status consumes vendor bots, QR URL and POST account endpoints',async()=>{
  const app=ui({'/dsh-wechat/api/status':{body:{bots:[{botId:'bot-fixture',label:'Test',connected:true}],adding:true,phase:'waiting',qrUrl:'/dsh-wechat/api/qr.svg?v=1'}}})
  await app.run('bots()')
  assert.equal(app.get('bots').children[0].children[0].textContent,'Test')
  assert.equal(app.get('qr').src,'/dsh-wechat/api/qr.svg?v=1')
  assert.equal(app.get('addBot').disabled,true)
  await app.get('refreshQr').onclick()
  assert.equal(app.calls.find(call=>call.url==='/dsh-wechat/api/refresh').options.method,'POST')
})

test('disabled WeChat displays an actionable state and disables binding controls',async()=>{
  const app=ui({'/dsh-wechat/api/status':{status:404,body:{error:'没有这个地址'}}})
  await app.run('bots()')
  assert.match(app.get('loginStatus').textContent,/未启用微信/)
  assert.equal(app.get('addBot').disabled,true)
  assert.equal(app.get('refreshQr').disabled,true)
})

test('project registration submits path and title then selects the registered project',async()=>{
  const app=ui({'/api/projects':{body:{id:'new',path:'D:\\Test',title:'Test',sessionIds:[]}},'/api/chats?cwd=D%3A%5CTest':{body:[]}})
  app.get('projectPath').value='D:\\Test';app.get('projectTitle').value='Test'
  assert.equal(typeof app.get('projectForm').onsubmit,'function')
  await app.get('projectForm').onsubmit({preventDefault(){}})
  const request=app.calls.find(call=>call.url==='/api/projects'&&call.options.method==='POST')
  assert.deepEqual(JSON.parse(request.options.body),{path:'D:\\Test',title:'Test'})
  assert.equal(app.get('projects').value,'D:\\Test')
})

test('page explains the external desktop concurrency boundary and safe login entry',()=>{
  assert.match(html,/外部 Codex 桌面/)
  assert.match(html,/空闲/)
  assert.match(html,/open-page\.ps1/)
  assert.doesNotMatch(html,/启动时显示的本机登录链接/)
})

test('historical errors never replace the current connected or binding status',async()=>{
  const body={bots:[{botId:'fixture',connected:false}],connected:false,loggedIn:true,lastError:'old catalog error'}
  const app=ui({'/dsh-wechat/api/status':{body}})
  await app.run('bots()')
  assert.match(app.get('loginStatus').textContent,/已绑定.*未连接/)
  body.connected=true;body.bots[0].connected=true
  await app.run('bots()')
  assert.match(app.get('loginStatus').textContent,/已连接/)
  assert.doesNotMatch(app.get('loginStatus').textContent,/old catalog error/)
  assert.match(app.get('previousError').textContent,/历史.*不代表当前/)
  assert.match(app.get('previousError').textContent,/old catalog error/)
  body.adding=true;body.label='请扫描新二维码'
  await app.run('bots()')
  assert.match(app.get('loginStatus').textContent,/正在添加绑定.*请扫描新二维码/)
  body.lastError=null
  await app.run('bots()')
  assert.equal(app.get('previousError').textContent,'')
  assert.equal(app.get('previousError').hidden,true)
})

test('project and chat selectors have exact explicit accessible labels',()=>{
  assert.match(html,/<label for="projects">项目<\/label>\s*<select id="projects"/)
  assert.match(html,/<label for="chats">聊天<\/label>\s*<select id="chats"/)
})

test('same root and multi-root project choices stay distinct across refresh and sends', async()=>{
  const items=[
    {nativeProjectId:'one',title:'Plan',path:'D:\\Demo'},
    {nativeProjectId:'two',title:'Plan',path:'D:\\Demo'},
    {nativeProjectId:'two',title:'Plan',path:'D:\\Other'},
  ]
  const app=ui({
    '/api/projects':{body:items},
    '/api/chats?cwd=D%3A%5CDemo&nativeProjectId=two':{body:[
      {id:'b',nativeProjectId:'two',title:'design'}, {id:'legacy',title:'notes'},
    ]},
    '/api/chat':{body:{sessionId:'b'}},
  })
  await app.run('projects()')
  const projects=app.get('projects'), chats=app.get('chats')
  assert.equal(new Set(projects.options.map(o=>o.value)).size,4)
  assert.equal(new Set(projects.options.map(o=>o.textContent)).size,4)
  projects.selectedIndex=2
  const picked=projects.value
  await app.run('chats()')
  assert.deepEqual(chats.options.map(o=>o.value),['','b','legacy'])
  assert.match(chats.options[2].textContent,/历史未分配/)
  items.reverse()
  await app.run('projects()')
  assert.equal(projects.value,picked)
  app.get('message').value='new'
  await app.get('chatForm').onsubmit({preventDefault(){}})
  const request=app.calls.find(c=>c.url==='/api/chat')
  assert.deepEqual(JSON.parse(request.options.body),{cwd:'D:\\Demo',nativeProjectId:'two',text:'new'})
  assert.equal(chats.value,'b')
  items.splice(0,2)
  await app.run('projects()')
  assert.equal(projects.value,'')
  assert.equal(chats.value,'')
})

test('an older chat list cannot replace the active project after a quick switch', async()=>{
  const app=ui({'/api/projects':{body:[
    {nativeProjectId:'first',path:'/shared',title:'first'},
    {nativeProjectId:'second',path:'/shared',title:'second'},
  ]}})
  await app.run('projects()')
  await app.run("let finish; api=path=>path.includes('first')?new Promise(resolve=>finish=resolve):Promise.resolve([{id:'latest'}])")
  app.get('projects').selectedIndex=1
  const first=app.run('chats()')
  app.get('projects').selectedIndex=2
  await app.run('chats()')
  assert.equal(app.run('typeof finish'),'function')
  app.run("finish([{id:'late'}])")
  await first
  assert.deepEqual(app.get('chats').options.map(o=>o.value),['','latest'])
})

test('a late registration or send result cannot hijack a more recent selection',async()=>{
  const rows=[{nativeProjectId:'a',path:'/shared',title:'A'},{nativeProjectId:'b',path:'/shared',title:'B'}]
  const app=ui({'/api/projects':{body:rows}})
  await app.run('projects()')
  const select=app.get('projects')
  select.selectedIndex=1
  await select.onchange()
  await app.run(`const original=api;let done;api=(path,body)=>body?new Promise(resolve=>done=resolve):original(path)`)
  app.get('projectPath').value='/shared'
  app.get('projectTitle').value='A'
  const registration=app.get('projectForm').onsubmit({preventDefault(){}})
  select.selectedIndex=2
  const desired=select.value
  await select.onchange()
  app.run("done({nativeProjectId:'a',path:'/shared'})")
  await registration
  assert.equal(select.value,desired)
  app.get('message').value='for B'
  const send=app.get('chatForm').onsubmit({preventDefault(){}})
  select.selectedIndex=1
  await select.onchange()
  app.get('message').value='for A'
  app.run("done({sessionId:'belongs-to-b'})")
  await send
  assert.equal(app.get('chats').value,'')
  assert.equal(app.get('message').value,'for A')
})
