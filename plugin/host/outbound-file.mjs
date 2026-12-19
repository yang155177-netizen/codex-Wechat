import path from 'node:path'
import { createHash } from 'node:crypto'
import { mkdirSync,mkdtempSync,realpathSync,lstatSync,openSync,closeSync,fstatSync,readSync,writeFileSync,unlinkSync,rmdirSync } from 'node:fs'
const normalized=p=>process.platform==='win32'?path.resolve(p).toLowerCase():path.resolve(p)
const inside=(root,file)=>{const rel=path.relative(normalized(root),normalized(file));return rel===''||rel!=='..'&&!rel.startsWith('..'+path.sep)&&!path.isAbsolute(rel)}
const privateNames=new Set(['.git','.codex','.codexbridge','codex-wechat-desktop','codex-wechat-plugin','.ssh','.aws','.azure','.kube','.gnupg','.npmrc','.pypirc','.netrc','_netrc','config.toml','auth.json','credentials.json','credentials','id_rsa','id_ed25519'])
function readOutboundFile({given,project,mediaDir,stateDir,privateRoots=[],maxBytes}){
 if(typeof given!=='string'||!path.isAbsolute(given))throw Error('Invalid output file path: requires absolute path')
 // Never resolve a UNC share or device namespace while preparing an approval.
 if(process.platform==='win32'&&!/^[a-z]:[\\/]/i.test(given))throw Error('Invalid output file path: local drive required')
 const original=path.resolve(given),tail=/^[a-z]:/i.test(original)?original.slice(2):original
 const received=inside(mediaDir,original)
 const names=received?path.relative(mediaDir,original):original
 if(tail.includes(':')||names.split(/[\\/]/).some(part=>privateNames.has(part.toLowerCase())||part.toLowerCase().startsWith('.env')||/\.(?:pem|key|pfx|p12|keystore)$/i.test(part)))throw Error('拒绝发送凭据或私有配置')
 const file=realpathSync(original)
 for(let part=original;;part=path.dirname(part)){if(lstatSync(part).isSymbolicLink())throw Error('Invalid output file link');if(path.dirname(part)===part)break}
 if(normalized(file)!==normalized(original))throw Error('Invalid output file link')
 if(!received&&[stateDir,...privateRoots].some(root=>inside(root,file)||inside(realpathOrOriginal(root),file)))throw Error('拒绝发送凭据或私有状态目录')
 const stat=lstatSync(original)
 if(!stat.isFile()||stat.nlink!==1||stat.size>maxBytes)throw Error('Invalid output file size or type')
 let bytes,fd
 try{
  fd=openSync(file,'r');const before=fstatSync(fd)
  if(!before.isFile()||before.nlink!==1||before.size>maxBytes||before.ino!==stat.ino||before.dev!==stat.dev)throw Error('Invalid output file changed')
  const buffer=Buffer.alloc(before.size+1);let count=0,n
  while(count<buffer.length&&(n=readSync(fd,buffer,count,buffer.length-count,null)))count+=n
  const after=fstatSync(fd)
  if(count!==before.size||after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs)throw Error('Invalid output file changed while reading')
  bytes=buffer.subarray(0,count)
 }finally{if(fd!==undefined)closeSync(fd)}
 const outside=!received&&!inside(realpathSync(project),file)
 return {original,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex'),outside,bytes}
}
// Review only metadata and the hash. Do not keep a file copy while waiting.
export function inspectOutboundFile(options){
 const {bytes,...info}=readOutboundFile(options)
 return info
}
export function prepareOutboundFile(options){
 const {stateDir}=options
 const {bytes,...info}=readOutboundFile(options)
 const base=path.join(stateDir,'outbound');mkdirSync(base,{recursive:true,mode:0o700})
 if(lstatSync(base).isSymbolicLink()||normalized(realpathSync(base))!==normalized(base))throw Error('Invalid outbound snapshot directory')
 const folder=mkdtempSync(path.join(base,'transfer-')),frozen=path.join(folder,path.basename(info.original))
 const cleanup=()=>{try{unlinkSync(frozen)}catch(e){if(e.code!=='ENOENT')throw e}try{rmdirSync(folder)}catch(e){if(e.code!=='ENOENT')throw e}}
 try{writeFileSync(frozen,bytes,{mode:0o600,flag:'wx'})}catch(e){cleanup();throw e}
 return {path:frozen,...info,cleanup}
}
function realpathOrOriginal(root){try{return realpathSync(root)}catch{return root}}
export function outboundPreview(file,destination){
 const content=JSON.stringify({path:file.original,filename:path.basename(file.original),bytes:file.size,sha256:file.sha256,destination},null,2)
 let longest=2;for(const match of content.matchAll(/`+/g))longest=Math.max(longest,match[0].length)
 const fence='`'.repeat(longest+1)
 return '发送项目外文件（仅本次批准）\n完整路径、文件、大小、SHA-256 与目标：\n'+fence+'json\n'+content+'\n'+fence
}
export function waitForApproval(promise,signal){
 return new Promise((resolve,reject)=>{
  const abort=()=>reject(Error('Tool call cancelled'))
  if(signal.aborted){abort();return}
  signal.addEventListener('abort',abort,{once:true})
  Promise.resolve(promise).then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort))
 })
}
