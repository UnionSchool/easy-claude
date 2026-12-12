import net from 'node:net';
import { spawn } from 'node:child_process';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { L } from '../language.js';

export const DEFAULT_PROXY_PORT = 18197;
export const DEFAULT_PROXY_URL = `http://127.0.0.1:${DEFAULT_PROXY_PORT}`;
export const LEGACY_NO_PROXY = 'localhost,127.0.0.1,::1,.local';
export const DEFAULT_NO_PROXY = `${LEGACY_NO_PROXY},10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10`;
export const SUPPORTED_PLATFORMS = new Set(['darwin', 'linux', 'win32']);

export function controlPath(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    if (env.EASY_CLAUDE_GUARD_PIPE) return env.EASY_CLAUDE_GUARD_PIPE;
    const rawUser = env.USERNAME || (() => { try { return userInfo().username; } catch { return 'user'; } })();
    const safeUser = String(rawUser || 'user').replace(/[^a-zA-Z0-9._-]/g, '_');
    return `\\\\.\\pipe\\easy-claude-guard-${safeUser}`;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  return join(env.EASY_CLAUDE_GUARD_DIR || join(tmpdir(), `easy-claude-guard-${uid}`), 'control.sock');
}

export function proxyEnvironment(port, env = process.env) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid proxy port');
  const proxy = `http://127.0.0.1:${port}`;
  return { ...env, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy,
    ALL_PROXY: proxy, all_proxy: proxy, NO_PROXY: DEFAULT_NO_PROXY, no_proxy: DEFAULT_NO_PROXY };
}

export function readGuardStatus({ path = controlPath(), timeout = 2000, requireReady = true } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(path); let data = '';
    const timer = setTimeout(() => socket.destroy(new Error('Protection service timeout')), timeout);
    socket.on('data', chunk => {
      data += chunk;
      if (data.length > 8192) { socket.destroy(new Error('Invalid protection status')); return; }
      if (!data.includes('\n')) return;
      try {
        const status = JSON.parse(data.slice(0, data.indexOf('\n')));
        if (status.service !== 'easy-claude-ip-guard') throw new Error('Protection service unavailable');
        if (requireReady && (!status.enabled || !status.ready)) throw new Error('Protection service unavailable');
        if (Number.isInteger(status.port)) proxyEnvironment(status.port);
        socket.destroy(); resolve(status);
      } catch (error) { socket.destroy(); reject(error); }
    });
    socket.on('error', reject);
    socket.on('close', () => { clearTimeout(timer); if (!data.includes('\n')) reject(new Error('Protection service disconnected')); });
  });
}

export function resolveClaudeCommand(env = process.env, platform = process.platform) {
  if (env.EASY_CLAUDE_BIN && String(env.EASY_CLAUDE_BIN).trim()) return String(env.EASY_CLAUDE_BIN).trim();
  return platform === 'win32' ? 'claude.cmd' : 'claude';
}

export async function runProtectedCode(args, { readStatus = readGuardStatus, start = spawn, env = process.env, platform = process.platform } = {}) {
  if (!SUPPORTED_PLATFORMS.has(platform)) throw new Error(L(`暂不支持当前平台：${platform}。`, `Unsupported platform: ${platform}.`));
  let status;
  try { status = await readStatus(); }
  catch {
    const hint = platform === 'darwin'
      ? L('请先在 easy-claude 面板开启保护或运行 easy-claude guard，并等待 IP 验证通过。', 'Enable protection in easy-claude or run easy-claude guard, then wait for IP verification.')
      : L('请先运行 easy-claude guard 并等待 IP 验证通过。', 'Run easy-claude guard first and wait for IP verification.');
    throw new Error(hint);
  }
  const command = resolveClaudeCommand(env, platform);
  const options = { env: proxyEnvironment(status.port, env), stdio: 'inherit' };
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(command)) options.shell = true;
  return new Promise((resolve, reject) => {
    const child = start(command, args, options);
    child.on('error', () => reject(new Error(L('受保护启动失败，没有回退直连。', 'Protected launch failed; direct access was not used.'))));
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}
