import http from 'node:http';
import {spawn} from 'node:child_process';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {writeFileSync,unlinkSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createDesktopMux} from './desktop-mux.mjs';
import {protectStateDirectory} from './private-state.mjs';

/** Bounded UTF-8 JSON lines; callers choose whether a failure owns the backend. */
export function jsonLineChannel(input,output,onMessage,onError,{maxLine=4*1024*1024,maxQueue=16*1024*1024}={}) {
  let buffer=Buffer.alloc(0),closed=false;
  const fail=()=>{if(!closed){close();onError(new Error('Desktop bridge protocol connection failed'));}};
  const receive=chunk=>{
    try {
      let offset=0;
      while(offset<chunk.length&&!closed){
        const end=chunk.indexOf(10,offset),part=chunk.subarray(offset,end<0?chunk.length:end);
        if(buffer.length+part.length>maxLine)throw Error('Frame limit');
        buffer=buffer.length?Buffer.concat([buffer,part]):Buffer.from(part);
        if(end<0)break;
        const line=buffer;buffer=Buffer.alloc(0);offset=end+1;
        const message=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(line));
        if(!message||typeof message!=='object'||Array.isArray(message))throw Error('Invalid message');
        onMessage(message);
      }
    }catch{fail();}
  };
  const ended=()=>{if(buffer.length)fail();};
  function close(){closed=true;buffer=Buffer.alloc(0);input.off('data',receive);input.off('end',ended);}
  input.on('data',receive);input.on('end',ended);
  // Keep error listeners after detach: an already queued stream error must not crash the desktop proxy.
  input.on('error',fail);if(input!==output)output.on('error',fail);
  return {close,send(message,{maxBufferedBytes}={}){
    if(closed||!output.writable)throw Error('Desktop bridge connection closed');
    const bytes=Buffer.from(JSON.stringify(message)+'\n');
    // Reject auxiliary admission before touching the shared writer's fatal limit.
    if(maxBufferedBytes!==undefined&&output.writableLength+bytes.length>maxBufferedBytes)throw Error('Desktop bridge auxiliary queue limit');
    if(bytes.length>maxLine||output.writableLength+bytes.length>maxQueue){fail();throw Error('Desktop bridge output limit');}
    output.write(bytes);
  }};
}

export async function startDesktopProxy({nativeExecutable,nativeArgs,stateDir,desktopExecutable,desktopUserData,cwd=process.cwd(),env=process.env,
  input=process.stdin,output=process.stdout,errorOutput=process.stderr}={}) {
  desktopUserData??=env.CODEX_WECHAT_DESKTOP_USER_DATA||env.CODEX_ELECTRON_USER_DATA_PATH||undefined;
  if(typeof nativeExecutable!=='string'||!nativeExecutable||!Array.isArray(nativeArgs)||nativeArgs.some(x=>typeof x!=='string')||typeof stateDir!=='string'||!path.isAbsolute(stateDir))throw Error('Invalid desktop proxy configuration');
  protectStateDirectory(stateDir);
  const token=randomBytes(32).toString('hex'),sockets=new Set();
  const runtimePath=path.join(stateDir,`desktop-runtime-${process.pid}-${randomBytes(6).toString('hex')}.json`);
  const child=spawn(nativeExecutable,nativeArgs,{cwd,env,shell:false,windowsHide:true,stdio:['pipe','pipe','pipe']});
  let closing=false,closePromise,primaryWire,backendWire,sweepTimer,origin;
  let finish;
  const done=new Promise(resolve=>{finish=resolve;});
  let childFinished=false;
  const childDone=new Promise(resolve=>{
    child.once('error',()=>{childFinished=true;resolve({code:1});});
    child.once('exit',()=>{childFinished=true;});
    // close follows stdout/stderr EOF; exit alone can precede the final protocol frames.
    child.once('close',(code,signal)=>{childFinished=true;resolve({code:code??1,signal});});
  });
  const server=http.createServer((_req,res)=>{res.writeHead(404,{'Connection':'close'});res.end();});
  server.maxConnections=16;server.requestTimeout=5000;server.headersTimeout=5000;
  server.on('connection',socket=>{sockets.add(socket);socket.once('close',()=>sockets.delete(socket));socket.on('error',()=>{});});
  server.on('clientError',(_e,socket)=>socket.destroy());
  function reject(socket,status){socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);}
  const fatal=()=>{void close(1);};
  const mux=createDesktopMux({sendPrimary:m=>primaryWire.send(m),sendBackend:(m,source)=>backendWire.send(m,source?.primary?{}:{maxBufferedBytes:8*1024*1024})});
  primaryWire=jsonLineChannel(input,output,m=>mux.primary(m),fatal,{maxLine:16*1024*1024,maxQueue:64*1024*1024});
  backendWire=jsonLineChannel(child.stdout,child.stdin,m=>mux.backend(m),fatal,{maxLine:16*1024*1024,maxQueue:64*1024*1024});
  // Native stderr is kept separate from the JSON protocol; never emit credentials or diagnostics to stdout.
  const stderrChunk=data=>{if(errorOutput.writableLength+data.length>4*1024*1024){child.stderr.pause();errorOutput.once('drain',()=>child.stderr.resume());}errorOutput.write(data);};
  child.stderr.on('data',stderrChunk);child.stderr.on('error',fatal);errorOutput.on('error',fatal);
  input.once('end',()=>{void close();});
  server.on('upgrade',(request,socket,head)=>{
    if(closing)return socket.destroy();
    const host=new URL(origin).host;
    if(request.headers.host!==host||request.headers.origin!==undefined)return reject(socket,'403 Forbidden');
    const supplied=Buffer.from(request.headers.authorization??''),expected=Buffer.from('Bearer '+token);
    if(supplied.length!==expected.length||!timingSafeEqual(supplied,expected))return reject(socket,'401 Unauthorized');
    if(request.method!=='GET'||request.url!=='/rpc'||request.headers.upgrade?.toLowerCase()!=='codex-wechat')return reject(socket,'400 Bad Request');
    let peer,wire;
    const detach=()=>{peer?.disconnect();wire?.close();socket.destroy();};
    try {
      peer=mux.connectAux(m=>wire.send(m));
      socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: codex-wechat\r\n\r\n');
      wire=jsonLineChannel(socket,socket,m=>peer.message(m),detach);
      socket.once('close',()=>{peer.disconnect();wire.close();});
      socket.once('end',detach);
      if(head.length)socket.unshift(head);
    }catch{detach();}
  });
  async function close(code=0){
    if(closePromise)return closePromise;
    closing=true;
    closePromise=(async()=>{
      clearInterval(sweepTimer);primaryWire?.close();backendWire?.close();input.pause();
      for(const socket of sockets)socket.destroy();
      if(server.listening)await new Promise(resolve=>server.close(resolve));
      try{unlinkSync(runtimePath);}catch{}
      child.stdin.end();
      const timer=setTimeout(()=>{if(!childFinished)child.kill();},1500);
      const result=await childDone;clearTimeout(timer);
      child.stderr.off('data',stderrChunk);errorOutput.off('error',fatal);
      finish({code:code||result.code,signal:result.signal});
    })();
    return closePromise;
  }
  childDone.then(result=>{void close(result.code);});
  try{
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    if(closing)throw Error('Native desktop backend exited during startup');
    origin=`http://127.0.0.1:${server.address().port}`;
    const absolute=value=>typeof value==='string'&&value.length<=32767&&!value.includes('\0')&&path.isAbsolute(value);
    const desktopLaunch=absolute(desktopExecutable)&&(desktopUserData===undefined||absolute(desktopUserData))?
      {desktopExecutable,...(desktopUserData===undefined?{}:{desktopUserData})}:{};
    writeFileSync(runtimePath,JSON.stringify({version:1,pid:process.pid,backendPid:child.pid,origin,token,...desktopLaunch}),{mode:0o600,flag:'wx'});
    sweepTimer=setInterval(()=>mux.sweep(),1000);sweepTimer.unref();
    return {runtimePath,close,done};
  }catch(e){await close(1);throw e;}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const args=process.argv.slice(2),split=args.indexOf('--');
  if(split!==4||args[0]!=='--native'||args[2]!=='--state-dir'){
    process.stderr.write('Invalid desktop bridge launch arguments\n');process.exitCode=1;
  }else{
    try{
      const proxy=await startDesktopProxy({nativeExecutable:args[1],stateDir:args[3],nativeArgs:args.slice(5),
        desktopExecutable:process.env.CODEX_WECHAT_DESKTOP_EXECUTABLE});
      for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>{void proxy.close();});
      process.exitCode=(await proxy.done).code;
    }catch{process.stderr.write('Desktop bridge could not start\n');process.exitCode=1;}
  }
}
