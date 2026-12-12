import test from 'node:test'
import assert from 'node:assert/strict'
import { createWechatTools } from '../vendor/dsh-wechat/lib/tools.js'
for(const change of ['binding','disconnect','target','cancel'])test(`frozen file delivery refuses ${change}`,async()=>{
 const agent={id:'owner'},ctx={get:()=>({currentInitiator:()=>agent})};let origin='p2p:owner',connected=true,targetAllowed=true,cancelled=false,sent=0
 const bridge={conversationForAgent:()=>origin,maySendTo:()=>targetAllowed,prepareFileDelivery:()=>{const initial=origin;return()=>{if(!connected||origin!==initial)throw Error('binding changed')}},deliverFile:async()=>{sent++;return{name:'test',size:1}}}
 const tool=createWechatTools({ctx,bridge})[1]
 assert.equal(typeof tool.prepareDelivery,'function')
 const pending=tool.prepareDelivery({toUserId:'target'},{assertCurrent:()=>{if(cancelled)throw Error('cancelled')}})
 if(change==='binding')origin='p2p:other';if(change==='disconnect')connected=false;if(change==='target')targetAllowed=false;if(change==='cancel')cancelled=true
 await assert.rejects(pending.execute({path:'frozen'}));assert.equal(sent,0)
})

import { uploadLocalFile } from '../vendor/dsh-wechat/lib/ilink/media.js'
import { mkdtemp,writeFile,rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
test('a replaced snapshot cannot be uploaded under the approved digest', async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'cw-replaced-'))
 t.after(()=>rm(dir,{recursive:true,force:true}))
 const filePath=path.join(dir,'report.txt')
 await writeFile(filePath,'unapproved contents')
 let uploads=0
 const client={getUploadUrl:async()=>{uploads++;return {uploadParam:'fake'}},uploadCdn:async()=>'fake'}
 await assert.rejects(uploadLocalFile({client,filePath,toUserId:'test',expectedSha256:'0'.repeat(64)}),/内容已变化/)
 assert.equal(uploads,0)
})
test('cancel while obtaining upload URL stops the byte upload',async t=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'cw-upload-'));t.after(()=>rm(dir,{recursive:true,force:true}))
 const filePath=path.join(dir,'report.txt');await writeFile(filePath,'synthetic')
 let cancelled=false,uploads=0
 const client={getUploadUrl:async()=>{cancelled=true;return{uploadParam:'fake'}},uploadCdn:async()=>{uploads++;return'fake'}}
 await assert.rejects(uploadLocalFile({client,filePath,toUserId:'test',assertCurrent:()=>{if(cancelled)throw Error('cancelled')}}),/cancelled/)
 assert.equal(uploads,0)
})
