/** Stateless, authenticated Streamable HTTP MCP for a single host session per URL. */
const MAX_BODY = 64 * 1024
const MAX_RESULT = 1024 * 1024
const VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18']
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const validId = id => typeof id === 'string' || Number.isSafeInteger(id)

function json(res, status, body) {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8', 'Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff'})
  res.end(JSON.stringify(body))
}
function error(res, status, id, code, message) {
  json(res, status, {jsonrpc:'2.0', id, error:{code, message}})
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = []
    const timer = setTimeout(() => finish(Object.assign(new Error('timeout'), {status:408})), 15_000)
    const finish = (err, value) => {
      clearTimeout(timer)
      req.removeListener('data', data); req.removeListener('end', end)
      req.removeListener('aborted', aborted); req.removeListener('error', aborted)
      if (err) { req.resume(); reject(err) } else resolve(value)
    }
    const data = chunk => {
      size += chunk.length
      if (size > MAX_BODY) finish(Object.assign(new Error('too large'), {status:413}))
      else chunks.push(chunk)
    }
    const end = () => {
      try { finish(null, JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(Buffer.concat(chunks)))) }
      catch { finish(Object.assign(new Error('invalid JSON'), {status:400})) }
    }
    const aborted = () => finish(Object.assign(new Error('aborted'), {status:400}))
    req.on('data', data); req.once('end', end); req.once('aborted', aborted); req.once('error', aborted)
  })
}

export function registerMcp(ctx, host, _web) {
  const registry = ctx.get('webServer')
  if (!registry || typeof registry.register !== 'function') throw new Error('MCP requires a local web host')
  let active = true
  const unregister = registry.register({kind:'prefix', path:'/mcp', handler:async(req, res) => {
    try {
      // Recheck independently of web routing; no session or tool access before authorization.
      let rejection = 503
      try {
        const connection = ctx.get('connection')
        if (connection && typeof connection.requestRejection === 'function') rejection = connection.requestRejection(req)
      } catch { rejection = 403 }
      if (rejection !== undefined) { error(res, Number.isInteger(rejection) ? rejection : 403, null, -32000, 'Authentication required'); return }
      if (!active) { error(res, 503, null, -32000, 'MCP unavailable'); return }
      const url = new URL(req.url, 'http://127.0.0.1')
      const match = /^\/mcp\/([A-Za-z0-9_-]{1,160})$/.exec(url.pathname)
      const alias = match?.[1]
      if (!alias || (!host.live.has(alias) && !host.provisioning?.has(alias))) {
        error(res, 404, null, -32000, 'Session unavailable'); return
      }
      if (req.method !== 'POST') {
        res.setHeader('Allow','POST')
        error(res, 405, null, -32000, 'Only JSON POST is supported; SSE streams are not available'); return
      }
      if (Number(req.headers['content-length'] ?? 0) > MAX_BODY) {
        req.resume(); error(res, 413, null, -32600, 'Request exceeds size limit'); return
      }
      const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
      if (contentType !== 'application/json') { req.resume(); error(res, 415, null, -32600, 'Content-Type must be application/json'); return }
      const protocol = req.headers['mcp-protocol-version']
      if (protocol !== undefined && !VERSIONS.includes(protocol)) {
        req.resume(); error(res, 400, null, -32600, 'Unsupported MCP protocol version'); return
      }
      let request
      try { request = await readBody(req) }
      catch (err) { error(res, err.status ?? 400, null, -32700, err.status === 413 ? 'Request exceeds size limit' : 'Invalid JSON request'); return }
      if (!object(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
          (request.params !== undefined && !object(request.params))) {
        error(res, 400, null, -32600, 'Invalid request; batch requests are unsupported'); return
      }
      const hasId = Object.hasOwn(request,'id')
      if (!hasId) {
        // Notifications cannot execute tools. Stateless operation needs no session mutation.
        if (request.method === 'notifications/initialized' || request.method === 'notifications/cancelled') {
          res.writeHead(202, {'Cache-Control':'no-store'}); res.end(); return
        }
        error(res, 400, null, -32600, 'This method requires a request id'); return
      }
      if (!validId(request.id)) { error(res, 400, null, -32600, 'Invalid request id'); return }
      const {id, method, params = {}} = request
      // Wait before consulting the replacement tool registry. Disconnect cancels
      // this wait; an executable request is never put in the observation queue.
      while(host.pluginTransition?.active){
        const abort=new AbortController(),cancel=()=>abort.abort()
        res.once('close',cancel)
        try{if(res.destroyed)abort.abort();await host.waitPluginReady(abort.signal)}
        finally{res.off('close',cancel)}
      }
      if(!active||host.closed||res.destroyed)throw Error('MCP unavailable')
      const reply = result => json(res, 200, {jsonrpc:'2.0', id, result})
      if (method === 'initialize') {
        const protocolVersion = VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS.at(-1)
        reply({protocolVersion, capabilities:{tools:{listChanged:false}}, serverInfo:{name:'codex-wechat', version:'0.6.0'}})
      } else if (method === 'ping') reply({})
      else if (method === 'tools/list') {
        const tools = [...host.tools.values()].map(tool => ({name:tool.name,
          description:typeof tool.description === 'string' ? tool.description : '',
          inputSchema:object(tool.parameters) ? tool.parameters : {type:'object',properties:{}}}))
        reply({tools})
      } else if (method === 'tools/call') {
        if (typeof params.name !== 'string' || !host.tools.has(params.name) ||
            (params.arguments !== undefined && !object(params.arguments))) {
          error(res, 200, id, -32602, 'Unknown tool or invalid arguments'); return
        }
        if (!host.live.get(alias)?.active) {
          reply({content:[{type:'text',text:'Tool unavailable outside an active session turn'}],isError:true}); return
        }
        try {
          // callTool validates turn ownership and executes inside the alias's initiator scope.
          const result = await host.callTool(alias, params.name, params.arguments ?? {})
          const text = String(result)
          if (Buffer.byteLength(text) > MAX_RESULT) throw new Error('Result too large')
          reply({content:[{type:'text',text}],isError:false})
        } catch {
          reply({content:[{type:'text',text:'Tool execution failed or was refused'}],isError:true})
        }
      } else error(res, 200, id, -32601, 'Method not supported')
    } catch {
      if (!res.headersSent) error(res, 500, null, -32603, 'MCP request failed')
      else if (!res.writableEnded) res.end()
    }
  }})
  return () => { active = false; unregister?.() }
}
