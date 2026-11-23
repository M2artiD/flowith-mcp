import { spawn } from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const bunCandidate = path.join(process.env.APPDATA || '', 'npm', 'node_modules', 'bun', 'bin', 'bun.exe');
const bun = process.env.BUN_EXECUTABLE || (process.platform === 'win32' && existsSync(bunCandidate) ? bunCandidate : 'bun');
const child = spawn(bun, ['mcp-server.mjs'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
const rl = readline.createInterface({ input: child.stdout });
let nextId = 1;
const pending = new Map();
rl.on('line', line => {
  try {
    const msg = JSON.parse(line);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  } catch { /* ignore non-protocol stdout */ }
});
function request(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout: ${method}`)); }, 10_000);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}
try {
  const init = await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'flowith-mcp-smoke-test', version: '1.0.0' } });
  if (init.error) throw new Error(JSON.stringify(init.error));
  if (init.result?.capabilities?.prompts) throw new Error('Unexpected MCP prompts capability is exposed.');
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const listed = await request('tools/list');
  const names = (listed.result?.tools || []).map(t => t.name);
  if (names.length !== 18) throw new Error(`Expected 18 tools, got ${names.length}: ${names.join(', ')}`);
  for (const name of ['flowith_generate_async','flowith_get_result','flowith_download_result','flowith_read_canvas','flowith_list_jobs','flowith_job_result']) {
    if(!names.includes(name))throw new Error(`Missing tool: ${name}`);
  }
  const jobs = await request('tools/call',{name:'flowith_list_jobs',arguments:{limit:1}});
  if(jobs.error || jobs.result?.isError || !jobs.result?.structuredContent?.data?.local_only)throw new Error('Local job receipt listing failed');
  const missingJob = await request('tools/call',{name:'flowith_job_result',arguments:{job_id:'00000000-0000-4000-8000-000000000000'}});
  if(!missingJob.result?.isError || missingJob.result?.structuredContent?.code!=='JOB_NOT_FOUND')throw new Error('Missing receipt response was not structured');
  const gen = listed.result.tools.find(t=>t.name==='flowith_generate_async');
  if(!gen.inputSchema.properties.canvas_id)throw new Error('Missing explicit generation canvas');
  const invalid = await request('tools/call',{name:'flowith_get_result',arguments:{node_id:'not-a-uuid'}});
  if(!invalid.error && !invalid.result?.isError)throw new Error('Malformed node ID was accepted');
  console.log(JSON.stringify({ initialize: init.result?.serverInfo, capabilities: init.result?.capabilities, promptsCapabilityExposed: Boolean(init.result?.capabilities?.prompts), toolCount: names.length, tools: names }, null, 2));
} finally {
  child.kill();
}
