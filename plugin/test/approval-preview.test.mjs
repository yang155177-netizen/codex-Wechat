import test from 'node:test';
import assert from 'node:assert/strict';
import { formatApprovalPreview, selectApprovalDecision } from '../host/approval-preview.mjs';

const commandMethod = 'item/commandExecution/requestApproval';
const fileMethod = 'item/fileChange/requestApproval';

test('command preview retains exact full command and reason without transport metadata', () => {
  const command = "fake-tool --token 'explicit-review-literal'\n" + 'x'.repeat(8000) + '  ';
  const preview = formatApprovalPreview(commandMethod, { command, cwd: 'C:\\fake', reason: '运行本项目测试',
    threadId: 'private-thread', turnId: 'private-turn', itemId: 'private-item', authorization: 'unrelated-secret', token: 'hidden-token' });
  assert.ok(preview.includes(command)); assert.ok(preview.includes('C:\\fake')); assert.match(preview, /运行本项目测试/);
  assert.doesNotMatch(preview, /private-thread|private-turn|private-item|unrelated-secret|hidden-token|threadId/);
  assert.equal(preview.split(command).length, 2);
});

test('command preview can use the correlated item but refuses missing or inconsistent evidence', () => {
  assert.match(formatApprovalPreview(commandMethod, {}, { command: 'fake test', cwd: '/fake' }), /fake test/);
  assert.throws(() => formatApprovalPreview(commandMethod, { cwd: '/fake' }), /命令/);
  assert.throws(() => formatApprovalPreview(commandMethod, { command: 'fake test' }), /目录/);
  assert.throws(() => formatApprovalPreview(commandMethod, { command: 'one', cwd: '/fake' }, { command: 'two', cwd: '/fake' }), /不一致/);
});

test('file preview shows all paths, operation types, rename target and untruncated diff', () => {
  const diff = '@@ -1 +1 @@\n-old\n+new ``` literal\n' + '+x\n'.repeat(4000);
  const preview = formatApprovalPreview(fileMethod, { reason: '更新示例', itemId: 'opaque', auth: 'secret' }, { changes: [
    { path: '/fake/a.txt', kind: { type: 'add' }, diff: '+a\n' },
    { path: '/fake/b.txt', kind: { type: 'update', move_path: '/fake/c.txt' }, diff },
    { path: '/fake/old.txt', kind: { type: 'delete' }, diff: '-old\n' },
  ] });
  for (const value of ['/fake/a.txt', '/fake/b.txt', '/fake/c.txt', '/fake/old.txt', '新增', '修改', '删除', diff]) assert.ok(preview.includes(value));
  assert.doesNotMatch(preview, /opaque|secret|itemId/);
});

test('missing file changes and unknown request kinds fail closed', () => {
  for (const item of [undefined, { changes: [] }, { changes: [{ path: '/fake/x', kind: { type: 'update' } }] },
    { changes: [{ path: '/fake/x', kind: { type: 'unknown' }, diff: 'x' }] }]) assert.throws(() => formatApprovalPreview(fileMethod, {}, item));
  assert.throws(() => formatApprovalPreview('unknown', {}));
  assert.throws(() => formatApprovalPreview(fileMethod, { grantRoot: '/fake' }, { changes: [{ path: '/fake/x', kind: { type: 'add' }, diff: '+x' }] }), /会话/);
});

test('additional execution permissions are visible and no lasting policy is approved', () => {
  const text = formatApprovalPreview(commandMethod, { command: 'fake', cwd: '/fake',
    networkApprovalContext: { host: 'example.invalid', protocol: 'https', authorization: 'hidden' },
    additionalPermissions: { network: { enabled: true }, fileSystem: { read: ['/fake/input'], write: ['/fake/output'] } },
    proposedExecpolicyAmendment: ['never-display-as-granted'],
  });
  for (const value of ['example.invalid', 'https', '/fake/input', '/fake/output', '联网']) assert.ok(text.includes(value));
  assert.doesNotMatch(text, /hidden|never-display-as-granted/);
});

test('decision mapping respects explicit capabilities and protocol defaults', () => {
  assert.equal(selectApprovalDecision('allowed-once'), 'accept');
  assert.equal(selectApprovalDecision('allowed-once', null), 'accept');
  assert.equal(selectApprovalDecision('allowed-once', ['accept', 'cancel']), 'accept');
  for (const capabilities of [[], ['acceptForSession'], [{ acceptWithExecpolicyAmendment: {} }], ['decline'], 'accept']) {
    assert.equal(selectApprovalDecision('allowed-once', capabilities), 'cancel');
  }
  assert.equal(selectApprovalDecision('rejected', ['decline']), 'decline');
  assert.equal(selectApprovalDecision('rejected', ['accept', 'cancel']), 'cancel');
  assert.equal(selectApprovalDecision('rejected'), 'decline');
  for (const answer of ['allow', 'acceptForSession', 'ok', undefined, { decision: 'accept' }]) assert.equal(selectApprovalDecision(answer, ['accept']), 'cancel');
  assert.equal(selectApprovalDecision('cancelled', ['accept', 'decline']), 'cancel');
});

test('structured filesystem permissions retain their full scope and reject unknown variants', () => {
  const params = { command: 'fake', cwd: '/fake', additionalPermissions: { fileSystem: { globScanMaxDepth: 4, entries: [
    { access: 'read', path: { type: 'path', path: '/fake/read' } },
    { access: 'write', path: { type: 'glob_pattern', pattern: '/fake/**/*.txt' } },
    { access: 'deny', path: { type: 'special', value: { kind: 'project_roots', subpath: 'private' } } },
    { access: 'read', path: { type: 'special', value: { kind: 'unknown', path: '/fake/special' } } },
  ] } } };
  const preview = formatApprovalPreview(commandMethod, params);
  for (const text of ['/fake/read', '/fake/**/*.txt', '禁止访问', '所有项目目录 / private', '/fake/special', '最大深度：4']) assert.ok(preview.includes(text));
  for (const entry of [
    { access: 'constructor', path: { type: 'path', path: '/fake' } },
    { access: 'read', path: { type: 'special', value: { kind: '__proto__' } } },
    { access: 'read', path: { type: 'future-new-scope' } },
  ]) assert.throws(() => formatApprovalPreview(commandMethod, { ...params, additionalPermissions: { fileSystem: { entries: [entry] } } }));
});

test('empty-file changes are valid and nested fences cannot hide review text', () => {
  const preview = formatApprovalPreview(fileMethod, {}, { changes: [{ path: '/fake/empty', kind: { type: 'add' }, diff: '' }] });
  assert.match(preview, /新增：\/fake\/empty/);
  const command = 'fake\n```\n``````\nlast command';
  const text = formatApprovalPreview(commandMethod, { command, cwd: '/fake' });
  assert.ok(text.includes(command));
  assert.ok(text.endsWith('\n```````'));
  assert.throws(() => formatApprovalPreview(fileMethod, {}, { changes: [{ path: '/fake/x', kind: { type: 'constructor' }, diff: 'x' }] }));
});
