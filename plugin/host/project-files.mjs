import path from 'node:path'
import { lstat, opendir, realpath } from 'node:fs/promises'
import { performance } from 'node:perf_hooks'

const extensions = new Map([
  ['ppt', ['.ppt', '.pptx']], ['pdf', ['.pdf']], ['doc', ['.doc', '.docx']],
  ['sheet', ['.xls', '.xlsx']], ['text', ['.txt', '.md']],
])
const privateNames = new Set([
  'node_modules','codex-wechat-desktop','codex-wechat-plugin','codex-wechat-app',
  'system volume information','credentials','auth.json','credentials.json','config.toml','_netrc',
])
const win = process.platform === 'win32'
const fold = s => win ? s.toLowerCase() : s
const compact = s => s.toLowerCase().replace(/\s+/gu,'')
const unsafe = s => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\/:*?"<>|\x60]/u.test(s)
const invalid = () => new Error('请检查项目目录、文件类型和文件名。')
const MAX_DEPTH = 8, MAX_ENTRIES = 5000, MAX_MS = 3000

function excluded(name) {
  const n = name.normalize('NFKC').toLowerCase()
  return !n || unsafe(n) || /^[.~$ ]|[. ]$/u.test(n) || privateNames.has(n) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|id_rsa|id_ed25519|credentials|auth\.json)(?:\.|$)/u.test(n) ||
    /\.(?:tmp|temp|bak|part|crdownload|pem|key|pfx|p12|keystore)(?:\.|$)/u.test(n)
}

function below(parent, target) {
  const rel = path.relative(parent,target)
  return !rel || (rel !== '..' && !rel.startsWith('..'+path.sep) && !path.isAbsolute(rel))
}

async function projectRoot(project, blocked) {
  // Reject device/UNC syntax before asking the filesystem to resolve anything.
  if (typeof project !== 'string' || !path.isAbsolute(project) || /^[\\/]{2}/.test(project) ||
      (win && !/^[a-z]:[\\/]/i.test(project)) || project.split(/[\\/]/).includes('..')) throw invalid()
  const root = path.resolve(project)
  const volume = path.parse(root).root
  if (root === volume || path.basename(root).toLowerCase()==='appdata' ||
      root.slice(volume.length).split(path.sep).some(excluded) ||
      blocked.some(dir=>below(dir,root))) throw invalid()
  let cursor = volume
  for (const name of root.slice(volume.length).split(path.sep)) {
    cursor = path.join(cursor,name)
    const info = await lstat(cursor)
    if (info.isSymbolicLink() || !info.isDirectory()) throw invalid()
  }
  if (fold(await realpath(root)) !== fold(root)) throw invalid()
  return root
}

// Discovery is metadata only. The caller must revalidate and snapshot the
// chosen file with inspectOutboundFile before offering a send confirmation.
export async function findProjectFiles({
  project, mediaDir, stateDir, privateRoots=[], maxBytes=50*1024*1024, kind, keyword='', exactName,
}) {
  const exact = exactName !== undefined
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || typeof keyword !== 'string' || unsafe(keyword) ||
      (exact && (typeof exactName !== 'string' || excluded(exactName)))) throw invalid()
  const suffix = exact && path.extname(exactName).toLowerCase()
  const types = exact && kind === undefined
    ? [...extensions.values()].find(group=>group.includes(suffix)) : extensions.get(kind)
  if (!types || (exact && !types.includes(suffix))) throw invalid()
  const needle = compact(keyword)
  // Block configured roots and their canonical locations. Never probe a UNC
  // path supplied as configuration or resolve a path derived from the query.
  const configured = [mediaDir,stateDir,...privateRoots].filter(Boolean).map(dir=>path.resolve(dir))
  const local = configured.filter(dir=>!win || /^[a-z]:[\\/]/i.test(dir))
  const canonical = await Promise.all(local.map(dir=>realpath(dir).catch(()=>dir)))
  const blocked = [...new Set([...configured,...canonical])]
  const root = await projectRoot(project,blocked).catch(()=>{ throw invalid() })
  const folders = [{dir:root,depth:0}], files = []
  const deadline = performance.now()+MAX_MS
  let visited = 0, truncated = false
  const expired = () => performance.now() >= deadline
  scan: for (const {dir,depth} of folders) {
    if (expired()) { truncated=true; break }
    try {
      const info = await lstat(dir)
      if (!info.isDirectory() || info.isSymbolicLink() || fold(await realpath(dir)) !== fold(dir)) continue
      for await (const entry of await opendir(dir)) {
        if (++visited > MAX_ENTRIES || expired()) { truncated=true; break scan }
        const name = entry.name
        if (entry.isSymbolicLink() || name.toLowerCase()==='appdata' || excluded(name)) continue
        const file = path.join(dir,name)
        if (blocked.some(parent=>below(parent,file))) continue
        if (entry.isDirectory()) {
          if (depth >= MAX_DEPTH) truncated=true
          else folders.push({dir:file,depth:depth+1})
          continue
        }
        if (!entry.isFile() || !types.includes(path.extname(name).toLowerCase())) continue
        if (exact ? fold(name) !== fold(exactName) : !compact(name).includes(needle)) continue
        const stat = await lstat(file)
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes || fold(await realpath(file)) !== fold(file)) continue
        files.push({path:file,relative:path.relative(root,file),size:stat.size,mtimeMs:stat.mtimeMs})
      }
    } catch {
      // A missing/inaccessible entry can prevent the rest of its directory
      // from being enumerated. Do not claim that these are the latest files.
      truncated=true
    }
  }
  files.sort((a,b)=>b.mtimeMs-a.mtimeMs || (a.relative<b.relative?-1:a.relative>b.relative?1:0))
  return {files:files.slice(0,5),truncated}
}
