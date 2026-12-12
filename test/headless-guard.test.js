import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  controlPath,
  readGuardStatus,
  resolveClaudeCommand,
  runProtectedCode,
} from '../src/ip-guard/launcher.js';
import {
  changeCliProxy,
  cliProxyStatus,
  defaultGuardConfigPath,
  loadGuardConfig,
  parseGuardArgs,
  parseIPList,
  saveGuardConfig,
  startHeadlessGuard,
} from '../src/ip-guard/daemon.js';

const CLI_BIN = new URL('../bin/easy-claude.js', import.meta.url).pathname;

async function makeTempDir() {
  return fs.mkdtemp(join(tmpdir(), 'easy-claude-headless-'));
}

test('controlPath 与 resolveClaudeCommand 兼容 Linux、macOS 和 Windows', () => {
  assert.equal(controlPath({ EASY_CLAUDE_GUARD_DIR: '/tmp/g1' }, 'linux'), '/tmp/g1/control.sock');
  assert.equal(controlPath({ USERNAME: 'Bell User' }, 'win32'), '\\\\.\\pipe\\easy-claude-guard-Bell_User');
  assert.equal(controlPath({ EASY_CLAUDE_GUARD_PIPE: '\\\\.\\pipe\\custom' }, 'win32'), '\\\\.\\pipe\\custom');
  assert.equal(defaultGuardConfigPath({ XDG_CONFIG_HOME: '/home/u/.cfg' }, 'linux'), '/home/u/.cfg/easy-claude/guard.json');
  assert.equal(defaultGuardConfigPath({ APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }, 'win32'), 'C:\\Users\\u\\AppData\\Roaming/easy-claude/guard.json');
  assert.equal(resolveClaudeCommand({}, 'linux'), 'claude');
  assert.equal(resolveClaudeCommand({}, 'win32'), 'claude.cmd');
  assert.equal(resolveClaudeCommand({ EASY_CLAUDE_BIN: '/opt/bin/claude-real' }, 'linux'), '/opt/bin/claude-real');
});

test('runProtectedCode 支持 Linux 与 Windows，离线时拒绝启动不回退直连', async () => {
  for (const [platform, expectedCmd, expectShell] of [['linux', 'claude', undefined], ['win32', 'claude.cmd', true]]) {
    let invocation;
    const code = await runProtectedCode(['-p', 'hi'], {
      platform,
      env: { PATH: '/usr/bin' },
      readStatus: async () => ({ port: 18197 }),
      start: (...args) => {
        invocation = args;
        const child = new EventEmitter();
        process.nextTick(() => child.emit('exit', 0));
        return child;
      },
    });
    assert.equal(code, 0);
    assert.equal(invocation[0], expectedCmd);
    assert.deepEqual(invocation[1], ['-p', 'hi']);
    assert.equal(invocation[2].env.HTTPS_PROXY, 'http://127.0.0.1:18197');
    assert.equal(invocation[2].shell, expectShell);
  }
  await assert.rejects(runProtectedCode([], {
    platform: 'linux',
    readStatus: async () => { throw new Error('offline'); },
    start: () => { throw new Error('should not spawn'); },
  }), /easy-claude guard/);
});

test('parseIPList 与配置优先级（命令行 > 环境变量 > guard.json）', async t => {
  assert.deepEqual(parseIPList('203.0.113.1, 203.0.113.2;203.0.113.1'), ['203.0.113.1', '203.0.113.2']);
  assert.throws(() => parseIPList(''));
  assert.throws(() => parseIPList('2001:db8::1'));

  const dir = await makeTempDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const configPath = join(dir, 'guard.json');
  await saveGuardConfig({ ips: ['203.0.113.10'], interval: 30, port: 18199, configPath });

  const fromFile = await loadGuardConfig({ opts: { config: configPath }, env: {} });
  assert.deepEqual(fromFile.ips, ['203.0.113.10']);
  assert.equal(fromFile.interval, 30);
  assert.equal(fromFile.port, 18199);

  const fromEnv = await loadGuardConfig({
    opts: { config: configPath },
    env: { EASY_CLAUDE_ALLOWED_IPS: '198.51.100.5', EASY_CLAUDE_GUARD_INTERVAL: '45' },
  });
  assert.deepEqual(fromEnv.ips, ['198.51.100.5']);
  assert.equal(fromEnv.interval, 45);

  const { opts } = parseGuardArgs(['--ips', '192.0.2.9', '--interval', '20', '--port', '18200', '--config', configPath]);
  const fromCli = await loadGuardConfig({ opts, env: { EASY_CLAUDE_ALLOWED_IPS: '198.51.100.5' } });
  assert.deepEqual(fromCli.ips, ['192.0.2.9']);
  assert.equal(fromCli.interval, 20);
  assert.equal(fromCli.port, 18200);
});

test('startHeadlessGuard 放行、漂移阻断、防重复启动与退出清理', async t => {
  const dir = await makeTempDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sock = join(dir, 'guard', 'control.sock');

  let currentIp = '203.0.113.8';
  let clock = 10000;
  const daemon = await startHeadlessGuard({
    ips: ['203.0.113.8'],
    interval: 15,
    proxyPort: 0,
    path: sock,
    probe: async () => currentIp,
    now: () => clock,
  });
  t.after(() => daemon.stop());

  const st1 = await readGuardStatus({ path: sock });
  assert.equal(st1.ready, true);
  assert.equal(st1.ip, '203.0.113.8');
  assert.equal(st1.port, daemon.port);

  // 重复启动同一控制路径必须拒绝
  await assert.rejects(startHeadlessGuard({
    ips: ['203.0.113.8'],
    interval: 15,
    proxyPort: 0,
    path: sock,
    probe: async () => currentIp,
  }), /已有保护服务|already running/);

  // 出口 IP 漂移后立即阻断，readGuardStatus 默认拒返，requireReady=false 可见阻断状态
  currentIp = '198.51.100.99';
  clock += 5000;
  assert.equal(await daemon.verify(true), false);
  await assert.rejects(readGuardStatus({ path: sock }));
  const st2 = await readGuardStatus({ path: sock, requireReady: false });
  assert.equal(st2.ready, false);
  assert.equal(st2.state, 'blocked');
  assert.equal(st2.ip, '198.51.100.99');

  await daemon.stop();
  await assert.rejects(fs.lstat(sock));
});

test('changeCliProxy on/off 备份恢复 ~/.claude/settings.json 且保留无关字段', async t => {
  const dir = await makeTempDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const paths = {
    cli: join(dir, '.claude', 'settings.json'),
    state: join(dir, 'config', 'cli-proxy-state.json'),
  };
  await fs.mkdir(join(dir, '.claude'), { recursive: true });
  await fs.writeFile(paths.cli, JSON.stringify({ model: 'opus', env: { CUSTOM_KEY: 'keep', HTTPS_PROXY: 'http://old:8080' } }, null, 2));

  const onSt = await changeCliProxy('on', { port: 18197, paths });
  assert.equal(onSt.configured, true);
  const afterOn = JSON.parse(await fs.readFile(paths.cli, 'utf8'));
  assert.equal(afterOn.model, 'opus');
  assert.equal(afterOn.env.CUSTOM_KEY, 'keep');
  assert.equal(afterOn.env.HTTPS_PROXY, 'http://127.0.0.1:18197');

  const offSt = await changeCliProxy('off', { port: 18197, paths });
  assert.equal(offSt.configured, false);
  const afterOff = JSON.parse(await fs.readFile(paths.cli, 'utf8'));
  assert.equal(afterOff.model, 'opus');
  assert.equal(afterOff.env.CUSTOM_KEY, 'keep');
  assert.equal(afterOff.env.HTTPS_PROXY, 'http://old:8080');

  // 原来没有 settings.json 时，off 后清理空文件
  const dir2 = await makeTempDir();
  t.after(() => fs.rm(dir2, { recursive: true, force: true }));
  const paths2 = {
    cli: join(dir2, '.claude', 'settings.json'),
    state: join(dir2, 'config', 'cli-proxy-state.json'),
  };
  await changeCliProxy('on', { port: 18197, paths: paths2 });
  assert.equal((await cliProxyStatus({ port: 18197, paths: paths2 })).configured, true);
  await changeCliProxy('off', { port: 18197, paths: paths2 });
  await assert.rejects(fs.lstat(paths2.cli));
});

test('CLI guard --help / init / status 命令可正常执行', async t => {
  const dir = await makeTempDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    EASY_LANGUAGE: 'zh',
    EASY_CLAUDE_GUARD_CONFIG: join(dir, 'guard.json'),
    EASY_CLAUDE_GUARD_DIR: join(dir, 'run'),
  };
  const help = execFileSync(process.execPath, [CLI_BIN, 'guard', '--help'], { encoding: 'utf8', env });
  assert.match(help, /easy-claude guard/);

  const initOut = execFileSync(process.execPath, [CLI_BIN, 'guard', 'init', '--ips', '203.0.113.1,203.0.113.2', '--interval', '30'], { encoding: 'utf8', env });
  assert.match(initOut, /203\.0\.113\.1/);
  const saved = JSON.parse(await fs.readFile(join(dir, 'guard.json'), 'utf8'));
  assert.deepEqual(saved, { ips: ['203.0.113.1', '203.0.113.2'], interval: 30, port: 18197 });

  let statusCode = 0;
  let statusOut = '';
  try {
    statusOut = execFileSync(process.execPath, [CLI_BIN, 'guard', 'status', '--json'], { encoding: 'utf8', env });
  } catch (err) {
    statusCode = err.status;
    statusOut = err.stdout;
  }
  assert.equal(statusCode, 1);
  assert.equal(JSON.parse(statusOut).state, 'offline');
});
