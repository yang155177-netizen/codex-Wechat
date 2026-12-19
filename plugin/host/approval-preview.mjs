// Keep reviewable operation content intact; never serialize the transport envelope.
const hasText = value => typeof value === 'string' && value.trim().length > 0;
const ownValue = (object, key) => Object.hasOwn(object, key) ? object[key] : undefined;

function requiredText(value, label) {
  if (!hasText(value)) throw new Error(`无法审批：缺少完整${label}。`);
  return value;
}

function correlatedText(params, item, key, label) {
  const supplied = params[key];
  const recorded = item?.[key];
  if (supplied != null && recorded != null && supplied !== recorded) {
    throw new Error(`无法审批：${label}预览与操作记录不一致。`);
  }
  return requiredText(supplied ?? recorded, label);
}

function block(text, language = '') {
  let longest = 2;
  for (const match of text.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  const fence = '`'.repeat(longest + 1);
  return `${fence}${language}\n${text}\n${fence}`;
}

function reasonLines(params) {
  if (params.reason == null) return [];
  return [`原因：${requiredText(params.reason, '操作原因')}`];
}

function permissionPath(value) {
  if (!value || typeof value !== 'object') throw new Error('无法审批：文件权限路径不完整。');
  if (value.type === 'path') return requiredText(value.path, '文件权限路径');
  if (value.type === 'glob_pattern') return `匹配 ${requiredText(value.pattern, '文件权限匹配规则')}`;
  if (value.type === 'special') {
    const special = value.value;
    const labels = { root: '整个文件系统', minimal: '基本系统路径', project_roots: '所有项目目录', tmpdir: '系统临时目录', slash_tmp: '/tmp' };
    const label = special?.kind === 'unknown' ? requiredText(special.path, '文件权限路径') : ownValue(labels, special?.kind);
    if (!label) throw new Error('无法审批：无法识别文件权限范围。');
    if (special.subpath != null) return `${label} / ${requiredText(special.subpath, '文件权限子路径')}`;
    return label;
  }
  throw new Error('无法审批：无法识别文件权限路径。');
}

function permissionLines(params) {
  const lines = [];
  const network = params.networkApprovalContext;
  if (network != null) {
    lines.push(`联网目标：${requiredText(network.protocol, '联网协议')}://${requiredText(network.host, '联网目标')}`);
  }
  const permissions = params.additionalPermissions;
  if (permissions == null) return lines;
  if (typeof permissions !== 'object' || Array.isArray(permissions)) throw new Error('无法审批：额外权限内容不完整。');
  if (permissions.network != null) {
    const enabled = permissions.network.enabled;
    if (enabled != null && typeof enabled !== 'boolean') throw new Error('无法审批：联网权限内容不完整。');
    if (enabled != null) lines.push(`额外联网权限：${enabled ? '允许联网' : '禁止联网'}`);
  }
  const fs = permissions.fileSystem;
  if (fs != null) {
    if (typeof fs !== 'object' || Array.isArray(fs)) throw new Error('无法审批：文件权限内容不完整。');
    for (const [key, label] of [['read', '读取'], ['write', '写入']]) {
      if (fs[key] == null) continue;
      if (!Array.isArray(fs[key])) throw new Error('无法审批：文件权限路径列表不完整。');
      for (const path of fs[key]) lines.push(`额外${label}权限：${requiredText(path, '文件权限路径')}`);
    }
    if (fs.entries != null) {
      if (!Array.isArray(fs.entries)) throw new Error('无法审批：文件权限列表不完整。');
      for (const entry of fs.entries) {
        const access = ownValue({ read: '读取', write: '写入', deny: '禁止访问' }, entry?.access);
        if (!access) throw new Error('无法审批：无法识别文件权限。');
        lines.push(`额外文件权限（${access}）：${permissionPath(entry.path)}`);
      }
    }
    if (fs.globScanMaxDepth != null) {
      if (!Number.isInteger(fs.globScanMaxDepth) || fs.globScanMaxDepth < 0) throw new Error('无法审批：路径匹配深度不完整。');
      lines.push(`路径匹配最大深度：${fs.globScanMaxDepth}`);
    }
  }
  return lines;
}

/** Format one native approval request. Throws when a complete preview is unavailable. */
export function formatApprovalPreview(method, params = {}, item) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new Error('无法审批：请求内容不完整。');
  if (method === 'item/commandExecution/requestApproval') {
    const command = correlatedText(params, item, 'command', '命令');
    const cwd = correlatedText(params, item, 'cwd', '工作目录');
    return ['请求执行命令（仅本次）', `工作目录：${cwd}`, ...reasonLines(params), ...permissionLines(params),
      '', '完整命令：', block(command)].join('\n');
  }
  if (method === 'item/fileChange/requestApproval') {
    // grantRoot is explicitly a session-wide permission, outside our one-time approval contract.
    if (params.grantRoot != null) throw new Error('无法审批：此请求包含整个会话的写入授权，请改为仅本次文件修改。');
    if (!Array.isArray(item?.changes) || item.changes.length === 0) throw new Error('无法审批：缺少完整文件修改预览。');
    const lines = ['请求修改文件（仅本次）', ...reasonLines(params)];
    if (params.cwd != null || item.cwd != null) lines.push(`工作目录：${correlatedText(params, item, 'cwd', '工作目录')}`);
    for (const change of item.changes) {
      const path = requiredText(change?.path, '文件路径');
      const operation = ownValue({ add: '新增', update: '修改', delete: '删除' }, change?.kind?.type);
      if (!operation || typeof change.diff !== 'string') throw new Error('无法审批：文件修改类型或完整差异缺失。');
      lines.push('', `${operation}：${path}`);
      if (change.kind.move_path != null) lines.push(`移动到：${requiredText(change.kind.move_path, '移动目标路径')}`);
      lines.push('完整差异：', block(change.diff, 'diff'));
    }
    return lines.join('\n');
  }
  throw new Error('无法审批：不支持此操作类型。');
}

/** Only explicit one-time consent can map to accept; never choose lasting policy grants. */
export function selectApprovalDecision(answer, availableDecisions) {
  const decisions = availableDecisions == null ? ['accept', 'decline', 'cancel'] : availableDecisions;
  if (!Array.isArray(decisions)) return 'cancel';
  if (answer === 'allowed-once' && decisions.includes('accept')) return 'accept';
  if (answer === 'rejected' && decisions.includes('decline')) return 'decline';
  return 'cancel';
}

// Only the known tool and exact schema get a destination label. Every field
// remains visible even before opening the original JSON. Treat captions as data.
export function describeNativeOperation(server, tool, args) {
  const simple = value => typeof value === 'string' && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)
  const entries = Object.entries(args)
  if (!simple(server) || !simple(tool) || entries.length > 24) return undefined
  const file = server === 'codex_wechat_desktop' && tool === 'wechat_send_file' &&
    hasText(args.path) && entries.every(([k,v]) => ['path','caption','toUserId'].includes(k) && simple(v))
  const action = !file ? '调用工具' : Object.hasOwn(args,'toUserId') ?
    '⚠ 发送文件到指定微信账号，请核对收件人' : '发送文件到当前微信会话'
  // WeChat scrolls fenced blocks sideways. Let plain filenames and paths wrap.
  // Keep free-form or Markdown-sensitive data in the literal block below.
  if (file && entries.length === 1 && /^[\p{L}\p{N} :_.()（）\\/-]+$/u.test(args.path)) {
    const name = args.path.split(/[\\/]/).at(-1)
    if (name) return [
      action + '（仅本次）', '文件 · ' + name, '路径 · ' + args.path,
      '服务 · ' + server, '工具 · ' + tool,
    ].join('\n')
  }
  const fields = file ? [
    ...(Object.hasOwn(args,'toUserId') ? ['收件人 (toUserId)　' + JSON.stringify(args.toUserId)] : []),
    '文件路径 (path)　' + args.path,
    ...(Object.hasOwn(args,'caption') ? ['附言 (caption)　' + JSON.stringify(args.caption)] : []),
  ] : entries.map(([k,v]) => JSON.stringify(k) + '　' + JSON.stringify(v))
  return action + '（仅本次）\n' + block([
    '服务　' + server, '工具　' + tool, ...(fields.length ? fields : ['无参数']),
  ].join('\n'))
}
