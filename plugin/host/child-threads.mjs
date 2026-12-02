/** Pure ownership ledger for native app-server descendants; no filesystem or network access.
 * Proof is a completed spawnAgent item emitted in a verified parent turn, never a
 * model-written tool result, thread name, sendInput call, or guessed parent ID.
 * Call observe for every notification, registerRoot when its native turn is known,
 * and await stopRoot on cancellation OR completion. interrupt must call the owned
 * RPC's turn/interrupt with the exact target supplied here.
 */
const valid = id => typeof id === 'string' && id.length > 0 && id.length <= 256
const key = (threadId, turnId) => JSON.stringify([threadId, turnId])

export class ChildThreads {
  constructor({interrupt, maxThreads=512, maxRetired=512, maxPending=128, maxWaiters=256}={}) {
    if(typeof interrupt!=='function')throw new TypeError('An interrupt callback is required')
    for(const value of [maxThreads,maxRetired,maxPending,maxWaiters])if(!Number.isInteger(value)||value<1)throw new TypeError('Invalid child thread bound')
    this.interrupt=interrupt;this.maxThreads=maxThreads;this.maxPending=maxPending;this.maxWaiters=maxWaiters
    this.maxRetired=maxRetired;this.forgottenRoots=new Map();this.forgottenChildren=new Map();this.stopFailure=null
    this.roots=new Map();this.generations=new Map();this.children=new Map()
    this.pendingTurns=new Map();this.pendingSpawns=new Map();this.waiters=new Set()
  }

  registerRoot(threadId,turnId,owner) {
    if(this.stopFailure)throw new Error('A child interruption failed; close the owned backend')
    if(!valid(threadId)||!valid(turnId)||owner==null)throw new TypeError('Invalid root turn')
    if(this.children.has(threadId)||this.forgottenChildren.has(threadId))throw new Error('A descendant cannot become another owner root')
    const previous=this.roots.get(threadId)
    if(previous?.active) {
      if(previous.turnId===turnId&&previous.owner===owner)return
      throw new Error('Root already has an active turn')
    }
    if(this.generations.has(key(threadId,turnId))||this.forgottenRoots.has(key(threadId,turnId)))throw new Error('Cannot reactivate a retired root turn')
    this._reserve()
    const root={threadId,turnId,owner,active:true}
    this.roots.set(threadId,root);this.generations.set(key(threadId,turnId),root)
    this.pendingTurns.delete(threadId)
    this._changed()
  }

  _reserve() {
    const active=[...this.generations.values()].filter(root=>root.active).length+
      [...this.children.values()].filter(child=>child.root.active).length
    if(active>=this.maxThreads)throw new Error('Active child ownership ledger limit exceeded')
  }

  _remember(map,id) {
    map.delete(id);map.set(id,true)
    while(map.size>this.maxRetired)map.delete(map.keys().next().value)
  }

  _gc() {
    let retired=[...this.generations.values()].filter(root=>!root.active).length+
      [...this.children.values()].filter(child=>!child.root.active).length
    for(const [id,root] of this.generations) {
      if(retired<=this.maxRetired)break
      if(root.active)continue
      const descendants=[...this.children.values()].filter(child=>child.root===root)
      // Keep a group while an interrupt is in flight or has failed. A first
      // interruption failure makes registerRoot fail closed until backend restart.
      if(descendants.some(child=>[...child.interrupts.values()].some(stop=>stop.pending||stop.failed)))continue
      this.generations.delete(id);this._remember(this.forgottenRoots,id);retired--
      if(this.roots.get(root.threadId)===root)this.roots.delete(root.threadId)
      const retiredIds=new Set(descendants.map(child=>child.threadId))
      for(const child of descendants) {
        this.children.delete(child.threadId);this.pendingTurns.delete(child.threadId)
        this._remember(this.forgottenChildren,child.threadId);retired--
      }
      for(const [proofId,proof] of this.pendingSpawns)
        if((proof.threadId===root.threadId&&proof.turnId===root.turnId)||retiredIds.has(proof.threadId))this.pendingSpawns.delete(proofId)
    }
    this._changed()
  }

  _parent(threadId,turnId) {
    const root=this.generations.get(key(threadId,turnId))
    if(root)return {root,threadId}
    const child=this.children.get(threadId)
    return child?.observedTurns.has(turnId)?{root:child.root,threadId}:null
  }

  _applySpawn(proof) {
    const parent=this._parent(proof.threadId,proof.turnId)
    if(!parent) {
      // An old root turn is not an out-of-order child proof. Dropping it cannot
      // authorize anything, and avoids filling the pending queue during replay.
      return this.forgottenRoots.has(key(proof.threadId,proof.turnId))||
        this.forgottenChildren.has(proof.threadId)||this.roots.has(proof.threadId)
    }
    for(const threadId of proof.children) {
      // An already registered root/descendant can never be stolen by another bot.
      if(this.roots.has(threadId)||this.forgottenChildren.has(threadId)||threadId===parent.threadId)continue
      const previous=this.children.get(threadId)
      if(previous){
        // Only source-verified reattachment may move a child to a newer turn of
        // the same parent and owner. Old turn IDs never regain approval authority.
        if(!proof.sourceVerified||previous.root.active||!parent.root.active||previous.parentThreadId!==parent.threadId||previous.root.threadId!==parent.root.threadId||previous.root.owner!==parent.root.owner||[...previous.interrupts.values()].some(stop=>stop.pending||stop.failed))continue
      }
      this._reserve()
      const child={threadId,parentThreadId:parent.threadId,root:parent.root,turnId:null,
        observedTurns:new Set(previous?.observedTurns??[]),retiredTurns:new Set(previous?.observedTurns??[]),interrupts:new Map()}
      this.children.set(threadId,child)
      const pending=this.pendingTurns.get(threadId)
      if(pending){this.pendingTurns.delete(threadId);this._turn(child,pending.turnId,pending.completed)}
    }
    return true
  }

  // Called only after the shared transport has verified the native child's source.
  // Ordinary app-server notifications must never invoke this entry point directly.
  async verifyChild({threadId,turnId,childThreadId}={}) {
    if(!valid(threadId)||!valid(turnId)||!valid(childThreadId))return
    const parent=this._parent(threadId,turnId)
    if(!parent?.root.active||!this.resolve(threadId,turnId))return
    this._applySpawn({threadId,turnId,children:[childThreadId],sourceVerified:true})
    this._changed()
    await this._stopInactive()
    this._gc()
  }

  _turn(child,turnId,completed) {
    if(!child.observedTurns.has(turnId)&&child.observedTurns.size>=128)throw new Error('Child turn history limit exceeded')
    child.observedTurns.add(turnId)
    if(completed){child.retiredTurns.add(turnId);if(child.turnId===turnId)child.turnId=null}
    else if(!child.retiredTurns.has(turnId))child.turnId=turnId
  }

  async observe({method,params:p={}}={}) {
    if(method==='turn/started'||method==='turn/completed') {
      const threadId=p.threadId,turnId=p.turn?.id
      if(!valid(threadId)||!valid(turnId))return
      const child=this.children.get(threadId)
      if(child)this._turn(child,turnId,method==='turn/completed')
      else if(!this.roots.has(threadId)&&!this.forgottenChildren.has(threadId)) {
        if(!this.pendingTurns.has(threadId)&&this.pendingTurns.size>=this.maxPending)throw new Error('Unverified child observation limit exceeded')
        const previous=this.pendingTurns.get(threadId)
        // A completed observation cannot be reopened by a reordered start.
        if(!(previous?.turnId===turnId&&previous.completed))
          this.pendingTurns.set(threadId,{turnId,completed:method==='turn/completed'})
      }
    } else if(method==='item/completed') {
      const item=p.item
      if(item?.type!=='collabAgentToolCall'||item.tool!=='spawnAgent'||item.status!=='completed'||
        !valid(p.threadId)||!valid(p.turnId)||item.senderThreadId!==p.threadId||
        !Array.isArray(item.receiverThreadIds)||!item.receiverThreadIds.length||
        item.receiverThreadIds.length>64||!item.receiverThreadIds.every(valid))return
      const proof={threadId:p.threadId,turnId:p.turnId,children:[...new Set(item.receiverThreadIds)]}
      if(!this._applySpawn(proof)) {
        const proofKey=JSON.stringify(proof)
        if(!this.pendingSpawns.has(proofKey)&&this.pendingSpawns.size>=this.maxPending)throw new Error('Unverified spawn observation limit exceeded')
        this.pendingSpawns.set(proofKey,proof)
      }
    } else return
    let changed
    do {
      changed=false
      for(const [id,proof] of this.pendingSpawns)if(this._applySpawn(proof)){this.pendingSpawns.delete(id);changed=true}
    } while(changed)
    this._changed()
    await this._stopInactive()
    this._gc()
  }

  resolve(threadId,turnId) {
    if(this.stopFailure||!valid(threadId)||!valid(turnId))return null
    const root=this.roots.get(threadId)
    if(root)return root.active&&root.turnId===turnId?{
      owner:root.owner,rootThreadId:root.threadId,rootTurnId:root.turnId,threadId,turnId,parentThreadId:null}:null
    const child=this.children.get(threadId)
    if(!child?.root.active||child.turnId!==turnId)return null
    return {owner:child.root.owner,rootThreadId:child.root.threadId,rootTurnId:child.root.turnId,
      threadId,turnId,parentThreadId:child.parentThreadId}
  }

  waitForOwner({threadId,turnId}={}, {timeoutMs=2000,signal}={}) {
    if(!valid(threadId)||!valid(turnId)||!Number.isFinite(timeoutMs)||timeoutMs<=0||timeoutMs>2000)
      return Promise.reject(new Error('Invalid child ownership wait'))
    if(signal?.aborted)return Promise.reject(new Error('Child ownership wait aborted'))
    const resolved=this.resolve(threadId,turnId)
    if(resolved)return Promise.resolve(resolved)
    if(this._stopped(threadId))return Promise.reject(new Error('Owning root turn stopped'))
    if(this.waiters.size>=this.maxWaiters)return Promise.reject(new Error('Pending child ownership wait limit exceeded'))
    return new Promise((resolve,reject)=>{
      const entry={threadId,turnId,finish:null}
      const abort=()=>entry.finish(new Error('Child ownership wait aborted'))
      const timer=setTimeout(()=>entry.finish(new Error('Child ownership not verified')),timeoutMs)
      entry.finish=(error,value)=>{
        if(!this.waiters.delete(entry))return
        clearTimeout(timer);signal?.removeEventListener('abort',abort)
        if(error)reject(error);else resolve(value)
      }
      this.waiters.add(entry);signal?.addEventListener('abort',abort,{once:true})
    })
  }

  _stopped(threadId) {
    if(this.stopFailure||this.forgottenChildren.has(threadId))return true
    const root=this.roots.get(threadId)??this.children.get(threadId)?.root
    return root&&!root.active
  }

  _changed() {
    for(const waiter of [...this.waiters]) {
      const resolved=this.resolve(waiter.threadId,waiter.turnId)
      if(resolved)waiter.finish(null,resolved)
      else if(this._stopped(waiter.threadId))waiter.finish(new Error('Owning root turn stopped'))
    }
  }

  async stopRoot(threadId,turnId) {
    const root=this.generations.get(key(threadId,turnId))
    if(!root&&this.forgottenRoots.has(key(threadId,turnId)))return
    if(!root)throw new Error('Unknown root turn')
    root.active=false
    this._changed()
    await this._stopInactive()
    this._gc()
  }

  completeRoot(threadId,turnId) { return this.stopRoot(threadId,turnId) }

  async _stopInactive() {
    const stops=[]
    for(const child of this.children.values()) {
      if(child.root.active||!child.turnId)continue
      const turnId=child.turnId
      if(!child.interrupts.has(turnId)) {
        const stop={pending:true,failed:false,promise:null}
        stop.promise=Promise.resolve().then(()=>this.interrupt({threadId:child.threadId,turnId}))
          .catch(error=>{stop.failed=true;this.stopFailure=error;this._changed();throw error})
          .finally(()=>{stop.pending=false})
        child.interrupts.set(turnId,stop)
      }
      const stop=child.interrupts.get(turnId)
      if(stop.pending)stops.push(stop.promise)
    }
    // Surface failures to the host; never report successful cancellation silently.
    await Promise.all(stops)
  }
}
