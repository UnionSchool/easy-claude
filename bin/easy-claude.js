#!/usr/bin/env node
import { L } from '../src/language.js';
import { readFileSync } from 'node:fs';
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
import { readUsage, formatUsage } from '../src/usage.js';

const args = process.argv.slice(2);
if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
  console.log(L(
    '用法：easy-claude [usage|show|overlay|update|guard|protected]\n显示已登录 Claude 账号的剩余百分比和重置时间，或运行跨平台出口 IP 保护守门（guard / protected）。需要 Claude Code 订阅登录。',
    'Usage: easy-claude [usage|show|overlay|update|guard|protected]\nShow remaining usage and reset times, or run cross-platform exit-IP protection (guard / protected). Requires Claude Code subscription login.'
  ));
} else if (args.length === 1 && ['--version', '-v', '-V'].includes(args[0])) {
  console.log(version);
} else if (args.length === 1 && ['show', 'overlay'].includes(args[0])) {
  try { const { launchOverlay } = await import('../src/overlay.js'); await launchOverlay(); }
  catch (error) { console.error(`easy-claude: ${error.message}`); process.exitCode = 1; }
} else if (args.length === 1 && args[0] === 'update') {
  try { const { updateAndShow } = await import('../src/overlay-update.js'); await updateAndShow(); }
  catch (error) { console.error(`easy-claude: ${error.message}`); process.exitCode = 1; }
} else if (args[0] === 'guard') {
  try { const { runGuardCli } = await import('../src/ip-guard/daemon.js'); process.exitCode = await runGuardCli(args.slice(1)); }
  catch (error) { console.error(`easy-claude: ${error.message}`); process.exitCode = 1; }
} else if (args[0] === 'protected') {
  try { const { runProtectedCode } = await import('../src/ip-guard/launcher.js'); process.exitCode = await runProtectedCode(args.slice(1)); }
  catch (error) { console.error(`easy-claude: ${error.message}`); process.exitCode = 1; }
} else if (args.length === 0 || (args.length === 1 && args[0] === 'usage')) {
  try { console.log(formatUsage(await readUsage())); }
  catch (error) { console.error(`easy-claude: ${error.message}`); process.exitCode = 1; }
} else {
  console.error(L('未知参数。用法：easy-claude [usage|show|overlay|update|guard|protected]，或 easy-claude --help', 'Unknown argument. Usage: easy-claude [usage|show|overlay|update|guard|protected]; or easy-claude --help'));
  process.exitCode = 1;
}
