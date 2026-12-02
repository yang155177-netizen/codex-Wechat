import {lstat,open,realpath} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {jsonLineChannel} from './desktop-proxy.mjs';
import {MCP_VERSIONS} from './desktop-mcp.mjs';

const canonicalPath=value=>process.platform==='win32'?path.normalize(value).toLowerCase():path.normalize(value);

/** Read the known private runtime on every request, never a token from argv or environment. */
export async function readDesktopRuntime(runtimePath){
  if(typeof runtimePath!=='string'||!path.isAbsolute(runtimePath))throw Error('Invalid runtime path');
  const before=await lstat(runtimePath);
  if(before.isSymbolicLink()||!before.isFile()||before.nlink!==1||before.size>65536||canonicalPath(await realpath(runtimePath))!==canonicalPath(runtimePath))throw Error('Invalid runtime file');
  const file=await open(runtimePath,'r');let runtime;
  try{
    const stat=await file.stat();if(!stat.isFile()||stat.dev!==before.dev||stat.ino!==before.ino||stat.size>65536)throw Error('Runtime changed');
    const buffer=Buffer.alloc(65537),{bytesRead}=await file.read(buffer,0,buffer.length,0);if(bytesRead>65536)throw Error('Runtime too large');
    runtime=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(buffer.subarray(0,bytesRead)));
  }finally{await file.close();}
  const origin=new URL(runtime.origin),url=new URL(runtime.url);
  if(origin.protocol!=='http:'||origin.hostname!=='127.0.0.1'||!origin.port||origin.username||origin.password||origin.search||origin.hash||origin.pathname!=='/'||runtime.origin!==origin.origin||url.origin!==origin.origin||url.username||url.password||url.search||url.pathname!=='/'||!/^#[A-Za-z0-9_-]{16,256}$/.test(url.hash))throw Error('Invalid local runtime');
  return {origin:origin.origin,token:url.hash.slice(1)};
}

export function startDesktopMcpStdio({runtimePath,input=process.stdin,output=process.stdout,maxConcurrent=32,timeoutMs=15*60*1000,onError=()=>{}}={}){
  if(!Number.isSafeInteger(maxConcurrent)||maxConcurrent<1||maxConcurrent>256||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>15*60*1000)throw Error('Invalid stdio limits');
  const pending=new Map();let closed=false,wire;
  const send=message=>{if(!closed)try{wire.send(message);}catch{close();}};
  const error=(id,code,message)=>send({jsonrpc:'2.0',id,error:{code,message}});
  const close=()=>{if(closed)return;closed=true;for(const entry of pending.values())entry.abort();pending.clear();wire?.close();input.off('end',close);};
  wire=jsonLineChannel(input,output,request=>{
    if(request.jsonrpc!=='2.0'||typeof request.method!=='string'){error(null,-32600,'Invalid request');return;}
    if(!Object.hasOwn(request,'id')){if(request.method==='notifications/cancelled')pending.get(request.params?.requestId)?.abort();return;}
    const {id,method,params={}}=request;
    if(typeof id!=='string'&&!Number.isSafeInteger(id)){error(null,-32600,'Invalid request id');return;}
    if(!params||typeof params!=='object'||Array.isArray(params)){error(id,-32602,'Invalid params');return;}
    if(pending.has(id)){error(id,-32600,'Duplicate request id');return;}
    if(method==='initialize'){send({jsonrpc:'2.0',id,result:{protocolVersion:MCP_VERSIONS.includes(params.protocolVersion)?params.protocolVersion:MCP_VERSIONS.at(-1),capabilities:{tools:{listChanged:false}},serverInfo:{name:'codex-wechat-desktop',version:'0.6.0'}}});return;}
    if(method==='ping'){send({jsonrpc:'2.0',id,result:{}});return;}
    if(!['tools/list','tools/call'].includes(method)){error(id,-32601,'Unsupported method');return;}
    if(pending.size>=maxConcurrent){error(id,-32000,'Too many pending requests');return;}
    const controller=new AbortController();pending.set(id,controller);
    const timer=setTimeout(()=>controller.abort(),timeoutMs);
    void(async()=>{
      try{
        const {origin,token}=await readDesktopRuntime(runtimePath);
        const response=await fetch(origin+'/desktop-mcp',{method:'POST',redirect:'error',signal:controller.signal,headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(request)});
        let size=0;const chunks=[];
        for await(const chunk of response.body){size+=chunk.length;if(size>1024*1024)throw Error('Response too large');chunks.push(chunk);}
        const body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
        if(body.jsonrpc!=='2.0'||body.id!==id||Object.hasOwn(body,'result')===Object.hasOwn(body,'error'))throw Error('Invalid response');
        send(body);
      }catch{error(id,-32000,'Desktop tool bridge unavailable or request cancelled');}
      finally{clearTimeout(timer);pending.delete(id);}
    })();
  },()=>{close();onError(new Error('Desktop MCP protocol connection failed'));},{maxLine:1024*1024+1024,maxQueue:4*1024*1024});
  input.once('end',close);
  return {close};
}

if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  if(process.argv.length!==4||process.argv[2]!=='--runtime-file'||!path.isAbsolute(process.argv[3]))process.exitCode=1;
  else startDesktopMcpStdio({runtimePath:process.argv[3],onError:()=>{process.exitCode=1;process.stdin.pause();}});
}
