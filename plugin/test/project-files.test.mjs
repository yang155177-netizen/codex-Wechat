import test from 'node:test'
import assert from 'node:assert/strict'
import { link, lstat, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { findProjectFiles } from '../host/project-files.mjs'

async function fixture(t) {
  const base = await mkdtemp(path.join(os.tmpdir(), 'project-files-'))
  t.after(() => rm(base, {recursive:true, force:true, maxRetries:3}))
  const project = path.join(base, '项目 documents')
  await mkdir(project)
  const options = {
    project, stateDir:path.join(project,'state'), mediaDir:path.join(project,'received'),
    privateRoots:[path.join(project,'private')], maxBytes:32, kind:'ppt',
  }
  async function make(name, time=1, body='test') {
    const file = path.join(project, name)
    await mkdir(path.dirname(file),{recursive:true})
    await writeFile(file,body)
    await utimes(file, 1700000000 + time, 1700000000 + time)
    return file
  }
  return {base, project, make, find:overrides=>findProjectFiles({...options,...overrides})}
}

test('presentation search orders the latest five by mtime and deterministic relative path', async t=>{
  const {find, make}=await fixture(t)
  for (let i=0;i<5;i++) await make('folder/汇报'+i+'.pptx',i)
  await make('z汇 报.PPT',9)
  const first=await make('a汇 报.PPTX',9)
  await make('其它.pptx',10)
  await make('汇报.pptm',12)
  await make('汇报.pdf',14)
  const {files,truncated}=await find({keyword:' 汇 报 '})
  assert.equal(truncated,false)
  assert.deepEqual(files.map(f=>path.basename(f.path)),['a汇 报.PPTX','z汇 报.PPT','汇报4.pptx','汇报3.pptx','汇报2.pptx'])
  assert.deepEqual(files[0],{path:first,relative:'a汇 报.PPTX',size:4,mtimeMs:(await lstat(first)).mtimeMs})
  assert.equal(files[2].relative,path.join('folder','汇报4.pptx'))
})

test('exact name preserves spaces and returns duplicates for explicit user selection',async t=>{
  const {find,make}=await fixture(t)
  await make('A/Note 1.md',1)
  await make('B/Note 1.md',2)
  await make('Note1.md',3)
  await make('Note 1.md.txt',4)
  const {files}=await find({kind:'text',exactName:'Note 1.md'})
  assert.deepEqual(files.map(f=>f.relative),[path.join('B','Note 1.md'),path.join('A','Note 1.md')])
  assert.equal((await find({kind:undefined,exactName:'Note1.md'})).files.length,1)
  assert.equal((await find({kind:'text',keyword:'n OTe'})).files.length,4)
  assert.equal((await find({kind:'text',keyword:'unknown'})).files.length,0)
})

test('document kinds use a closed extension list',async t=>{
  const {find,make}=await fixture(t)
  for (const ext of ['ppt','PPTX','pdf','doc','docx','xls','xlsx','txt','md','xlsm','docm','txt.exe','html','zip']) {
    await make('demo.'+ext)
  }
  for (const [kind,count] of Object.entries({ppt:2,pdf:1,doc:2,sheet:2,text:2})) {
    assert.equal((await find({kind})).files.length,count)
  }
  for (const request of [{kind:'*'},{kind:'constructor'},{exactName:'../test.pptx'},{exactName:'a.pptx:stream.pptx'},
    {kind:'ppt',exactName:'demo.doc'},{keyword:'..\\secret'},{maxBytes:NaN}]) {
    await assert.rejects(find(request))
  }
})

test('finder excludes temporary, misleading, private, linked and oversized files',async t=>{
  const {find,make,base,project}=await fixture(t)
  for (const name of ['.cache/x.pptx','~$slides.pptx','state/x.pptx','received/x.pptx','private/x.pptx',
    '.codex/a.pptx','AppData/key.pptx','credentials/auth.ppt','node_modules/out.pptx',
    'codex-wechat-plugin/qr.pptx','e\u202Egnp.pptx','c\u2028b.pptx','id_rsa.pptx','secret.key.pptx',
    'draft.tmp.pptx','temp.bak.ppt','.env.pptx']) await make(name)
  await make('large.pptx',1,'x'.repeat(33))
  await make('ok.pptx')
  const linked=await make('not-safe.pptx')
  await link(linked,path.join(project,'alias.pptx'))
  const outside=path.join(base,'outside')
  await mkdir(outside)
  await writeFile(path.join(outside,'external.pptx'),'test')
  await symlink(outside,path.join(project,'external'),'junction')
  if(process.platform!=='win32') await symlink(path.join(outside,'external.pptx'),path.join(project,'more.pptx'))
  const result=await find({})
  assert.deepEqual(result.files.map(f=>f.relative),['ok.pptx'])
  assert.equal(result.truncated,false)
})

test('project search excludes private directories reached through configured aliases',async t=>{
  const {find,make,project,base}=await fixture(t)
  await make('actual/private.pptx')
  const alias=path.join(base,'private-link')
  await symlink(path.join(project,'actual'),alias,'junction')
  const result=await find({privateRoots:[alias]})
  assert.deepEqual(result.files,[])
})

test('finder refuses unsafe roots and reports depth-limited scans',async t=>{
  const {find,base,project,make}=await fixture(t)
  await make('1/2/3/4/5/6/7/8/allowed.pptx')
  await make('1/2/3/4/5/6/7/8/9/deeper.pptx')
  await make('private/secret.pptx')
  const alias=path.join(base,'alias')
  await symlink(project,alias,'junction')
  for (const root of [path.parse(project).root,'relative','\\\\example\\share','//example/share',
    '\\\\?\\C:\\temp',alias,path.join(alias,'1'),path.join(project,'private')]) {
    await assert.rejects(find({project:root}))
  }
  const {files,truncated}=await find({})
  assert.equal(truncated,true)
  assert.deepEqual(files.map(f=>path.basename(f.path)),['allowed.pptx'])
})

test('five levels of ordinary research folders are fully scanned',async t=>{
  const {find,make}=await fixture(t)
  await make('a/b/c/d/e/汇报.pptx',5)
  await make('上周汇报.pptx',1)
  const r=await find({keyword:'汇报'})
  assert.equal(r.truncated,false)
  assert.equal(path.basename(r.files[0].path),'汇报.pptx')
})
