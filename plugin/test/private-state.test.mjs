import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { protectStateDirectory } from '../host/private-state.mjs'

test('private state supports Chinese directory names on Windows', { skip: process.platform !== 'win32' }, () => {
  const parent = mkdtempSync(path.join(tmpdir(), 'codex-wechat-utf8-'))
  const directory = path.join(parent, '中文目录')
  try {
    protectStateDirectory(directory)
    assert.equal(readFileSync(path.join(directory, '.codex-wechat-state'), 'utf8'), 'codex-wechat-private-v1')
    // Restarting must accept the exact same Unicode directory and marker.
    assert.doesNotThrow(() => protectStateDirectory(directory))
  } finally {
    assert.ok(path.resolve(parent).startsWith(path.resolve(tmpdir()) + path.sep))
    rmSync(parent, { recursive: true, force: true })
  }
})
