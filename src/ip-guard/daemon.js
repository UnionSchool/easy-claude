// 跨平台无头出口 IP 守门服务（支持 Linux / Ubuntu / NAS Docker / Windows / macOS）。
import net from 'node:net';
import { promises as fs, constants } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, basename } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Guard, normalizeIP, createExitIPProbe } from './guard.js';
import { createGateway } from './gateway.js';
import { controlPath, DEFAULT_PROXY_PORT, proxyEnvironment, readGuardStatus } from './launcher.js';
import { L } from '../language.js';

export const DEFAULT_INTERVAL_SEC = 60;
export const MIN_INTERVAL_SEC = 10;
export const MAX_INTERVAL_SEC = 300;
const MIN_CHECK_INTERVAL_MS = 3000;

const isPipe = value => typeof value === 'string' && value.startsWith('\\\\.\\pipe\\');
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const sha256 = data => createHash('sha256').update(data).digest('hex');

export function defaultGuardConfigPath(env = process.env, platform = process.platform) {
  if (env.EASY_CLAUDE_GUARD_CONFIG) return env.EASY_CLAUDE_GUARD_CONFIG;
  if (platform === 'win32') return join(env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'easy-claude', 'guard.json');
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'easy-claude', 'guard.json');
}

export function defaultCliProxyPaths(env = process.env, platform = process.platform) {
  const configDir = dirname(defaultGuardConfigPath(env, platform));
  return {
    cli: join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'),
    state: join(configDir, 'cli-proxy-state.json'),
  };
}

export function parseIPList(raw) {
  const list = Array.isArray(raw) ? raw : String(raw || '').split(/[\s,;]+/);
  const seen = new Set();
  const ips = [];
  for (const item of list) {
    const text = String(item || '').trim();
    if (!text) continue;
    const ip = normalizeIP(text);
    if (net.isIP(ip) !== 4) throw new Error(L('仅支持 IPv4 白名单；当前版本关闭 IPv6 转发。', 'Only IPv4 allowlist entries are supported; IPv6 forwarding is disabled.'));
    if (!seen.has(ip)) { seen.add(ip); ips.push(ip); }
  }
  if (!ips.length || ips.length > 20) {
    throw new Error(L('请提供 1 到 20 个有效的 IPv4 白名单地址。', 'Provide between 1 and 20 valid IPv4 addresses.'));
  }
  return ips;
}

export function validateInterval(value, fallback = DEFAULT_INTERVAL_SEC) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isInteger(num) || num < MIN_INTERVAL_SEC || num > MAX_INTERVAL_SEC) {
    throw new Error(L(`复查间隔应为 ${MIN_INTERVAL_SEC} 至 ${MAX_INTERVAL_SEC} 秒。`, `Recheck interval must be between ${MIN_INTERVAL_SEC} and ${MAX_INTERVAL_SEC} seconds.`));
  }
  return num;
}

export function validatePort(value, fallback = DEFAULT_PROXY_PORT, { allowZero = false } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  const min = allowZero ? 0 : 1;
  if (!Number.isInteger(num) || num < min || num > 65535) {
    throw new Error(L('代理端口必须是 1 到 65535 的整数。', 'Proxy port must be an integer between 1 and 65535.'));
  }
  return num;
}

export function parseGuardArgs(args) {
  let sub = 'start';
  let rest = args;
  if (args.length > 0 && ['start', 'status', 'init', 'proxy', '--help', '-h'].includes(args[0])) {
    sub = args[0];
    rest = args.slice(1);
  }
  const opts = { ips: [], interval: undefined, port: undefined, config: undefined, json: false, quiet: false, positional: [] };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--help' || arg === '-h') { sub = '--help'; break; }
    else if (arg === '--json') opts.json = true;
    else if (arg === '--quiet' || arg === '-q') opts.quiet = true;
    else if (arg === '--ips' || arg === '--ip') {
      if (i + 1 >= rest.length) throw new Error(L(`${arg} 缺少参数。`, `${arg} requires a value.`));
      opts.ips.push(rest[++i]);
    } else if (arg.startsWith('--ips=') || arg.startsWith('--ip=')) {
      opts.ips.push(arg.slice(arg.indexOf('=') + 1));
    } else if (arg === '--interval') {
      if (i + 1 >= rest.length) throw new Error(L('--interval 缺少参数。', '--interval requires a value.'));
      opts.interval = rest[++i];
    } else if (arg.startsWith('--interval=')) {
      opts.interval = arg.slice('--interval='.length);
    } else if (arg === '--port') {
      if (i + 1 >= rest.length) throw new Error(L('--port 缺少参数。', '--port requires a value.'));
      opts.port = rest[++i];
    } else if (arg.startsWith('--port=')) {
      opts.port = arg.slice('--port='.length);
    } else if (arg === '--config') {
      if (i + 1 >= rest.length) throw new Error(L('--config 缺少参数。', '--config requires a value.'));
      opts.config = rest[++i];
    } else if (arg.startsWith('--config=')) {
      opts.config = arg.slice('--config='.length);
    } else if (arg.startsWith('-')) {
      throw new Error(L(`未知选项：${arg}`, `Unknown option: ${arg}`));
    } else {
      opts.positional.push(arg);
    }
  }
  return { sub, opts };
}

async function readJsonFile(path) {
  try {
    const stat = await fs.lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) {
      throw new Error(L('配置文件类型或大小不安全。', 'Configuration file type or size is unsafe.'));
    }
    return { stat, data: await fs.readFile(path) };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function atomicWrite(path, content, { platform = process.platform } = {}) {
  const dir = dirname(path);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = `${path}.easy-${randomBytes(8).toString('hex')}`;
  try {
    await fs.writeFile(temp, content, { flag: 'wx', mode: 0o600 });
    await fs.rename(temp, path);
    if (platform !== 'win32') await fs.chmod(path, 0o600).catch(() => {});
  } finally {
    await fs.unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

export async function loadGuardConfig({ opts = {}, env = process.env, platform = process.platform } = {}) {
  const configPath = opts.config || defaultGuardConfigPath(env, platform);
  let saved = {};
  const loaded = await readJsonFile(configPath);
  if (loaded) {
    let parsed;
    try { parsed = JSON.parse(loaded.data.toString('utf8')); }
    catch { throw new Error(L(`守门配置 JSON 无效：${configPath}`, `Invalid guard config JSON: ${configPath}`)); }
    if (!isObject(parsed)) throw new Error(L(`守门配置格式无效：${configPath}`, `Invalid guard config structure: ${configPath}`));
    saved = parsed;
  }
  const rawIps = opts.ips?.length ? opts.ips.join(',') : (env.EASY_CLAUDE_ALLOWED_IPS || saved.ips);
  const ips = parseIPList(rawIps);
  const interval = validateInterval(opts.interval ?? env.EASY_CLAUDE_GUARD_INTERVAL ?? saved.interval, DEFAULT_INTERVAL_SEC);
  const port = validatePort(opts.port ?? env.EASY_CLAUDE_GUARD_PORT ?? saved.port, DEFAULT_PROXY_PORT);
  return { ips, interval, port, configPath };
}

export async function saveGuardConfig({ ips, interval = DEFAULT_INTERVAL_SEC, port = DEFAULT_PROXY_PORT, configPath, env = process.env, platform = process.platform }) {
  const cleanIps = parseIPList(ips);
  const cleanInterval = validateInterval(interval, DEFAULT_INTERVAL_SEC);
  const cleanPort = validatePort(port, DEFAULT_PROXY_PORT);
  const target = configPath || defaultGuardConfigPath(env, platform);
  const payload = JSON.stringify({ ips: cleanIps, interval: cleanInterval, port: cleanPort }, null, 2) + '\n';
  await atomicWrite(target, payload, { platform });
  return { ips: cleanIps, interval: cleanInterval, port: cleanPort, configPath: target };
}

async function prepareControlEndpoint(path, platform) {
  const probeActive = () => new Promise((resolve, reject) => {
    const socket = net.connect(path);
    socket.setTimeout(1000, () => { socket.destroy(); reject(new Error(L('已有保护服务没有响应。', 'Existing protection service is unresponsive.'))); });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', error => ['ECONNREFUSED', 'ENOENT'].includes(error.code) ? resolve(false) : reject(error));
  });
  if (isPipe(path) || platform === 'win32') {
    if (await probeActive()) throw new Error(L('已有保护服务正在运行。', 'A protection service is already running.'));
    return;
  }
  await fs.mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const dir = await fs.lstat(dirname(path));
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (!dir.isDirectory() || (uid !== null && dir.uid !== uid) || (dir.mode & 0o077)) {
    throw new Error(L('保护通信目录权限不安全。', 'Protection control directory permissions are unsafe.'));
  }
  try {
    const file = await fs.lstat(path);
    if (!file.isSocket() || (uid !== null && file.uid !== uid)) {
      throw new Error(L('保护通信路径不安全。', 'Protection control socket path is unsafe.'));
    }
    if (await probeActive()) throw new Error(L('已有保护服务正在运行。', 'A protection service is already running.'));
    await fs.unlink(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function startHeadlessGuard({
  ips,
  interval = DEFAULT_INTERVAL_SEC,
  proxyPort = DEFAULT_PROXY_PORT,
  path = controlPath(),
  probe = createExitIPProbe(),
  now = () => performance.now(),
  platform = process.platform,
  onStatus = () => {},
} = {}) {
  const allowed = parseIPList(ips);
  const intervalSec = validateInterval(interval, DEFAULT_INTERVAL_SEC);
  const cleanPort = validatePort(proxyPort, DEFAULT_PROXY_PORT, { allowZero: true });
  const intervalMs = intervalSec * 1000;
  const guard = new Guard({ allowed, probe, ttl: intervalMs + 10000, timeout: 13000, cooldown: 600000, now });
  guard.enable();

  const gateway = createGateway(guard);
  await new Promise((resolve, reject) => {
    gateway.server.once('error', reject);
    gateway.server.listen(cleanPort, '127.0.0.1', resolve);
  });
  const port = gateway.server.address().port;

  let checkedAt = null;
  let lastCheck = -Infinity;
  let stopped = false;
  let verification = 0;

  const status = () => {
    const ready = guard.usable();
    return {
      service: 'easy-claude-ip-guard',
      mode: 'headless',
      port,
      enabled: guard.enabled,
      ready,
      state: guard.state,
      reason: guard.reason || '',
      ip: guard.lastIP || null,
      allowed,
      interval: intervalSec,
      checkedAt,
    };
  };

  const notify = () => { if (!stopped) onStatus(status()); };
  guard.on('blocked', notify);

  const verify = async (keepLease = false) => {
    if (!guard.enabled || stopped || guard.controller || now() < guard.retryAt) return false;
    if (now() - lastCheck < MIN_CHECK_INTERVAL_MS) return false;
    const attempt = ++verification;
    lastCheck = now();
    const ok = await guard.verify({ keepLease });
    if (attempt === verification) checkedAt = new Date().toISOString();
    notify();
    return ok;
  };

  const control = net.createServer(socket => {
    socket.on('error', () => {});
    socket.end(JSON.stringify(status()) + '\n');
  });

  try {
    await prepareControlEndpoint(path, platform);
    await new Promise((resolve, reject) => {
      control.once('error', reject);
      control.listen(path, resolve);
    });
    if (!isPipe(path) && platform !== 'win32') await fs.chmod(path, 0o600);
  } catch (error) {
    guard.revoke();
    await gateway.close();
    control.close();
    throw error;
  }

  const timer = setInterval(() => {
    const wasAllowed = guard.state === 'allowed';
    guard.usable();
    if (wasAllowed && guard.state !== 'allowed') notify();
    if (guard.enabled && now() >= guard.retryAt && now() - lastCheck >= intervalMs) {
      void verify(true);
    }
  }, 500);
  timer.unref?.();

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    verification++;
    clearInterval(timer);
    guard.revoke('控制程序已退出');
    await gateway.close();
    await new Promise(resolve => control.close(resolve));
    if (!isPipe(path) && platform !== 'win32') {
      await fs.unlink(path).catch(() => {});
    }
  };

  await verify(false);
  return { guard, port, path, status, stop, verify };
}

// ---- 跨平台 CLI 代理配置（只改 ~/.claude/settings.json 的 env，不动系统全局代理） ----

function timeStamp() {
  const d = new Date(), two = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
}

function parseSettingsJson(data) {
  let value;
  try { value = JSON.parse(data.toString('utf8')); }
  catch { throw new Error(L('Claude settings.json 格式无效，请先修复原文件。', 'Invalid Claude settings.json; please fix it first.')); }
  if (!isObject(value) || (value.env !== undefined && !isObject(value.env))) {
    throw new Error(L('Claude settings.json 结构无效，未修改原文件。', 'Invalid Claude settings.json structure; file left unchanged.'));
  }
  return value;
}

export async function cliProxyStatus({ port = DEFAULT_PROXY_PORT, paths, env = process.env, platform = process.platform } = {}) {
  const targetPaths = paths || defaultCliProxyPaths(env, platform);
  const wanted = proxyEnvironment(validatePort(port), {});
  const keys = Object.keys(wanted);
  const cliFile = await readJsonFile(targetPaths.cli);
  const cliEnv = cliFile ? parseSettingsJson(cliFile.data).env || {} : {};
  const stateFile = await readJsonFile(targetPaths.state);
  return {
    cli: targetPaths.cli,
    active: keys.some(k => cliEnv[k] === wanted[k] && !k.toLowerCase().includes('no_proxy')),
    configured: keys.every(k => cliEnv[k] === wanted[k]),
    hasBackup: stateFile !== null,
    port: validatePort(port),
  };
}

export async function changeCliProxy(action, { port = DEFAULT_PROXY_PORT, paths, env = process.env, platform = process.platform } = {}) {
  if (!['on', 'off'].includes(action)) throw new Error(L('未知代理操作，请使用 on 或 off。', 'Unknown proxy action; use on or off.'));
  const cleanPort = validatePort(port);
  const wanted = proxyEnvironment(cleanPort, {});
  const keys = Object.keys(wanted);
  const targetPaths = paths || defaultCliProxyPaths(env, platform);
  const cliFile = await readJsonFile(targetPaths.cli);
  const current = cliFile ? parseSettingsJson(cliFile.data) : {};
  const stateFile = await readJsonFile(targetPaths.state);
  let saved = null;
  if (stateFile) {
    try { saved = JSON.parse(stateFile.data.toString('utf8')); }
    catch { throw new Error(L('代理备份记录损坏，未修改原文件。', 'Proxy backup record is corrupted; file left unchanged.')); }
    if (!isObject(saved) || saved.version !== 1 || saved.cli !== targetPaths.cli) {
      throw new Error(L('代理备份记录与当前配置目录不匹配。', 'Proxy backup record does not match current config directory.'));
    }
  }

  const next = { ...current, env: { ...(current.env || {}) } };
  if (action === 'on') {
    const before = await cliProxyStatus({ port: cleanPort, paths: targetPaths, env, platform });
    if (before.configured) return before;
    if (!saved) {
      await fs.mkdir(dirname(targetPaths.cli), { recursive: true, mode: 0o700 });
      let cliBackup = null;
      let cliHash = null;
      if (cliFile) {
        cliBackup = join(dirname(targetPaths.cli), `settings.bak-${timeStamp()}.json`);
        await fs.copyFile(targetPaths.cli, cliBackup, constants.COPYFILE_EXCL);
        if (platform !== 'win32') await fs.chmod(cliBackup, 0o600).catch(() => {});
        cliHash = sha256(cliFile.data);
      }
      saved = { version: 1, cli: targetPaths.cli, cliBackup, cliHash, port: cleanPort };
      await atomicWrite(targetPaths.state, JSON.stringify(saved, null, 2) + '\n', { platform });
    }
    Object.assign(next.env, wanted);
    await atomicWrite(targetPaths.cli, JSON.stringify(next, null, 2) + '\n', { platform });
    return cliProxyStatus({ port: cleanPort, paths: targetPaths, env, platform });
  }

  // action === 'off'
  let originalEnv = {};
  if (saved?.cliBackup) {
    const backup = await readJsonFile(saved.cliBackup);
    if (!backup || sha256(backup.data) !== saved.cliHash) {
      throw new Error(L('原始 CLI 备份缺失或已变化，未猜测原配置。', 'Original CLI backup is missing or changed; refused to guess original settings.'));
    }
    originalEnv = parseSettingsJson(backup.data).env || {};
  }
  const activeWanted = proxyEnvironment(saved?.port || cleanPort, {});
  for (const key of keys) {
    if (next.env[key] !== activeWanted[key]) continue;
    if (Object.hasOwn(originalEnv, key)) next.env[key] = originalEnv[key];
    else delete next.env[key];
  }
  if (!Object.keys(next.env).length && !Object.hasOwn(current, 'env')) delete next.env;
  if (!Object.keys(next.env || {}).length && Object.keys(next).length === 1 && Object.hasOwn(next, 'env') && saved && !saved.cliBackup) {
    await fs.unlink(targetPaths.cli).catch(error => { if (error.code !== 'ENOENT') throw error; });
  } else if (cliFile) {
    if (next.env && !Object.keys(next.env).length) delete next.env;
    await atomicWrite(targetPaths.cli, JSON.stringify(next, null, 2) + '\n', { platform });
  }
  if (stateFile) await fs.unlink(targetPaths.state).catch(error => { if (error.code !== 'ENOENT') throw error; });
  return cliProxyStatus({ port: cleanPort, paths: targetPaths, env, platform });
}

export function formatGuardStatus(st) {
  const stateLabel = st.ready
    ? L('已放行', 'ALLOWED')
    : st.state === 'checking'
      ? L('检测中', 'CHECKING')
      : L('已阻断', 'BLOCKED');
  const lines = [
    `easy-claude guard: ${stateLabel}`,
    L(`代理地址：http://127.0.0.1:${st.port}`, `Proxy: http://127.0.0.1:${st.port}`),
    L(`当前出口 IP：${st.ip || '未知'}`, `Current exit IP: ${st.ip || 'unknown'}`),
  ];
  if (Array.isArray(st.allowed) && st.allowed.length) {
    lines.push(L(`白名单：${st.allowed.join(', ')}`, `Allowlist: ${st.allowed.join(', ')}`));
  }
  if (st.reason) lines.push(L(`原因：${st.reason}`, `Reason: ${st.reason}`));
  if (st.checkedAt) lines.push(L(`上次检测：${st.checkedAt}`, `Last checked: ${st.checkedAt}`));
  return lines.join('\n');
}

export function guardHelpText() {
  return L(
    [
      '用法：',
      '  easy-claude guard [--ips 1.2.3.4,5.6.7.8] [--interval 60] [--port 18197] [--config 路径]',
      '  easy-claude guard init --ips 1.2.3.4 [--interval 60] [--port 18197]',
      '  easy-claude guard status [--json]',
      '  easy-claude guard proxy <on|off|status> [--port 18197]',
      '',
      '说明：',
      '  跨平台无头出口 IP 守门（支持 Linux / Ubuntu / NAS 容器 / Windows / macOS）。',
      '  开启 guard proxy on 后，直接运行 claude 也会自动走本机守门代理，无需额外包装脚本。',
      '  白名单来源优先级：命令行 --ips > 环境变量 EASY_CLAUDE_ALLOWED_IPS > 配置文件 guard.json。',
    ].join('\n'),
    [
      'Usage:',
      '  easy-claude guard [--ips 1.2.3.4,5.6.7.8] [--interval 60] [--port 18197] [--config path]',
      '  easy-claude guard init --ips 1.2.3.4 [--interval 60] [--port 18197]',
      '  easy-claude guard status [--json]',
      '  easy-claude guard proxy <on|off|status> [--port 18197]',
      '',
      'Description:',
      '  Cross-platform headless exit-IP guard (Linux / Ubuntu / Docker / Windows / macOS).',
      '  After running "guard proxy on", plain "claude" routes through the local guard proxy automatically.',
      '  Allowlist priority: --ips > EASY_CLAUDE_ALLOWED_IPS > guard.json.',
    ].join('\n')
  );
}

export async function runGuardCli(args, { env = process.env, platform = process.platform } = {}) {
  const { sub, opts } = parseGuardArgs(args);
  if (sub === '--help' || sub === '-h') {
    console.log(guardHelpText());
    return 0;
  }
  if (sub === 'init') {
    const rawIps = opts.ips.length ? opts.ips.join(',') : env.EASY_CLAUDE_ALLOWED_IPS;
    const saved = await saveGuardConfig({
      ips: rawIps,
      interval: opts.interval ?? DEFAULT_INTERVAL_SEC,
      port: opts.port ?? DEFAULT_PROXY_PORT,
      configPath: opts.config,
      env,
      platform,
    });
    console.log(L(
      `已写入守门配置：${saved.configPath}\n白名单：${saved.ips.join(', ')}\n复查间隔：${saved.interval} 秒，代理端口：${saved.port}`,
      `Guard config saved: ${saved.configPath}\nAllowlist: ${saved.ips.join(', ')}\nInterval: ${saved.interval}s, Port: ${saved.port}`
    ));
    return 0;
  }
  if (sub === 'status') {
    let st;
    try {
      st = await readGuardStatus({ path: controlPath(env, platform), requireReady: false });
    } catch {
      const offline = { service: 'easy-claude-ip-guard', enabled: false, ready: false, state: 'offline', reason: L('守门服务未运行', 'Guard daemon is not running') };
      if (opts.json) console.log(JSON.stringify(offline));
      else console.log(L('easy-claude guard: 未运行', 'easy-claude guard: OFFLINE'));
      return 1;
    }
    if (opts.json) console.log(JSON.stringify(st));
    else console.log(formatGuardStatus(st));
    return st.ready ? 0 : 1;
  }
  if (sub === 'proxy') {
    const action = opts.positional[0] || 'status';
    const port = validatePort(opts.port ?? env.EASY_CLAUDE_GUARD_PORT, DEFAULT_PROXY_PORT);
    if (action === 'status') {
      const st = await cliProxyStatus({ port, env, platform });
      if (opts.json) console.log(JSON.stringify(st));
      else console.log(L(
        `Claude CLI 代理：${st.configured ? '已开启' : st.active ? '部分开启' : '未开启'}（${st.cli}）`,
        `Claude CLI proxy: ${st.configured ? 'ENABLED' : st.active ? 'PARTIAL' : 'DISABLED'} (${st.cli})`
      ));
      return st.configured ? 0 : 1;
    }
    const st = await changeCliProxy(action, { port, env, platform });
    if (opts.json) console.log(JSON.stringify(st));
    else console.log(action === 'on'
      ? L(`已开启 Claude CLI 守门代理（http://127.0.0.1:${st.port}），直接运行 claude 即可受保护。`, `Enabled Claude CLI guard proxy (http://127.0.0.1:${st.port}). Plain "claude" is now protected.`)
      : L('已关闭 Claude CLI 守门代理并恢复原配置。', 'Disabled Claude CLI guard proxy and restored original settings.'));
    return 0;
  }

  // sub === 'start'
  const cfg = await loadGuardConfig({ opts, env, platform });
  let lastSummary = '';
  const service = await startHeadlessGuard({
    ips: cfg.ips,
    interval: cfg.interval,
    proxyPort: cfg.port,
    path: controlPath(env, platform),
    platform,
    onStatus: st => {
      if (opts.quiet) return;
      const line = `${st.ready ? 'ALLOWED' : 'BLOCKED'} ip=${st.ip || '-'} port=${st.port}${st.reason ? ` reason=${st.reason}` : ''}`;
      if (line !== lastSummary) {
        lastSummary = line;
        console.log(`[easy-claude guard] ${line}`);
      }
    },
  });
  if (!opts.quiet) {
    console.log(L(
      `[easy-claude guard] 已启动监听 http://127.0.0.1:${service.port}（白名单：${cfg.ips.join(', ')}，每 ${cfg.interval} 秒复查）`,
      `[easy-claude guard] Listening on http://127.0.0.1:${service.port} (allowlist: ${cfg.ips.join(', ')}, interval: ${cfg.interval}s)`
    ));
  }
  await new Promise(resolve => {
    const shutdown = () => { void service.stop().finally(resolve); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
  return 0;
}
