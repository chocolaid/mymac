#!/usr/bin/env node
'use strict';

// mymac CLI – control Mac & Windows agents directly from iSH, macOS, Linux, or Windows terminals.
// No VPS or Telegram required.

const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const readline = require('readline');

const BAKED_URL = '__MYMAC_DEFAULT_URL__';
const BAKED_TOKEN = '__MYMAC_DEFAULT_TOKEN__';

const PLACEHOLDER_URL = '__MYMAC_DEFAULT_' + 'URL__';
const PLACEHOLDER_TOKEN = '__MYMAC_DEFAULT_' + 'TOKEN__';
const RC_PATH = path.join(os.homedir(), '.mymacrc');

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
};

function loadRc() {
  try {
    return JSON.parse(fs.readFileSync(RC_PATH, 'utf8'));
  } catch {
    return {};
  }
}

function saveRc(cfg) {
  fs.writeFileSync(RC_PATH, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(RC_PATH, 0o600); } catch {}
}

function getAuth(cliUrl, cliToken) {
  const rc = loadRc();
  const bakedUrl = BAKED_URL !== PLACEHOLDER_URL ? BAKED_URL : '';
  const bakedToken = BAKED_TOKEN !== PLACEHOLDER_TOKEN ? BAKED_TOKEN : '';
  const url = (cliUrl || process.env.MYMAC_URL || rc.url || bakedUrl || '').replace(/\/$/, '');
  const token = cliToken || process.env.MYMAC_TOKEN || rc.token || bakedToken || '';
  return { url, token };
}

function requestJson(baseUrl, token, method, reqPath, bodyObj) {
  return new Promise((resolve, reject) => {
    const full = new URL(baseUrl + reqPath);
    const mod = full.protocol === 'https:' ? https : http;
    const body = bodyObj !== undefined ? JSON.stringify(bodyObj) : null;
    const headers = {
      'x-admin-token': token,
      Accept: 'application/json',
    };
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const req = mod.request(
      full,
      { method, headers, timeout: 20000 },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          let parsed = null;
          try { parsed = data ? JSON.parse(data) : {}; } catch { parsed = { raw: data }; }
          if (res.statusCode >= 400) {
            const msg = parsed?.error || `HTTP ${res.statusCode}`;
            reject(new Error(msg));
            return;
          }
          resolve(parsed);
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('Request timed out'));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function formatAge(iso) {
  const sec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (sec < 60) return `${sec}s ago`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return `${Math.floor(sec / 86400)}d ago`;
}

function statusDot(iso) {
  const age = Date.now() - new Date(iso).getTime();
  if (age < 90_000) return `${C.green}●${C.reset}`;
  if (age < 300_000) return `${C.yellow}●${C.reset}`;
  return `${C.red}●${C.reset}`;
}

async function cmdDevices(auth) {
  const data = await requestJson(auth.url, auth.token, 'GET', '/api/devices');
  const devices = data.devices || [];
  if (!devices.length) {
    console.log(`${C.dim}No devices registered yet.${C.reset}`);
    return;
  }
  console.log(`${C.bold}Registered devices (${devices.length}):${C.reset}`);
  for (const d of devices) {
    const osTag = d.os === 'windows' ? `${C.cyan}win${C.reset}` : `${C.yellow}mac${C.reset}`;
    console.log(
      `  ${statusDot(d.lastSeen)} ${C.bold}${d.hostname}${C.reset}  [${osTag}/${d.arch} v${d.agentVersion || '?'}]  ` +
      `${C.dim}id:${d.deviceId.slice(0, 8)}  seen:${formatAge(d.lastSeen)}${C.reset}`
    );
  }
}

async function cmdForget(auth, query) {
  if (!query) {
    console.log('Usage: forget <hostname|id>');
    return;
  }
  const clean = query.replace(/^@/, '').toLowerCase();
  const data = await requestJson(auth.url, auth.token, 'GET', '/api/devices');
  const dev = (data.devices || []).find(
    (d) => d.deviceId.toLowerCase().startsWith(clean) || d.hostname.toLowerCase().startsWith(clean)
  );
  if (!dev) {
    console.log(`${C.red}Device "${query}" not found.${C.reset}`);
    return;
  }
  await requestJson(auth.url, auth.token, 'POST', '/api/devices/remove', { deviceId: dev.deviceId });
  console.log(`${C.green}Removed ${dev.hostname}${C.reset}`);
}

async function cmdConfig(auth) {
  const cfg = await requestJson(auth.url, auth.token, 'GET', '/api/config');
  console.log(`${C.bold}Server config${C.reset} (v${cfg.version ?? '?'})`);
  console.log(`  serverUrl:   ${cfg.serverUrl || '(not set)'}`);
  console.log(`  agentSecret: ${cfg.agentSecret ? cfg.agentSecret.slice(0, 8) + '…' : '(not set)'}`);
  console.log(`  updatedAt:   ${cfg.updatedAt || 'never'}`);
}

async function cmdRelease(auth) {
  const rel = await requestJson(auth.url, auth.token, 'GET', '/api/release');
  if (!rel.version) {
    console.log(`${C.dim}No release published yet.${C.reset}`);
    return;
  }
  console.log(`${C.bold}Release v${rel.version}${C.reset} (${rel.publishedAt || 'unknown'})`);
  if (rel.arm64Url) console.log(`  mac arm64:  ${rel.arm64Url}`);
  if (rel.amd64Url) console.log(`  mac amd64:  ${rel.amd64Url}`);
  if (rel.winAmd64Url) console.log(`  win amd64:  ${rel.winAmd64Url}`);
  if (rel.winArm64Url) console.log(`  win arm64:  ${rel.winArm64Url}`);
}

async function runRemote(auth, text, activeTarget) {
  const res = await requestJson(auth.url, auth.token, 'POST', '/api/cli/enqueue', {
    text,
    target: activeTarget && activeTarget !== 'all' ? activeTarget : null,
  });

  if (res.skipped && res.skipped.length) {
    for (const s of res.skipped) {
      console.log(`${C.dim}Skipped ${s.hostname} (${s.os}): unsupported${C.reset}`);
    }
  }

  const jobs = res.jobs || [];
  if (!jobs.length) {
    console.log(`${C.yellow}No matching devices accepted this command.${C.reset}`);
    return;
  }

  const labels = jobs.map((j) => `${j.hostname}(${j.os === 'windows' ? 'win' : 'mac'})`).join(', ');
  console.log(`${C.dim}Queued [${res.label}] -> ${labels}${C.reset}`);

  const pending = new Map(jobs.map((j) => [j.id, j]));
  const deadline = Date.now() + 90_000;

  while (pending.size > 0 && Date.now() < deadline) {
    await sleep(500);
    for (const [id, job] of Array.from(pending.entries())) {
      try {
        const poll = await requestJson(
          auth.url,
          auth.token,
          'GET',
          `/api/cli/result?id=${encodeURIComponent(id)}`
        );
        if (!poll.done) continue;
        pending.delete(id);

        const codeColor = poll.exitCode === 0 ? C.green : C.red;
        if (poll.type === 'screenshot' && poll.exitCode === 0 && (poll.output || '').trim()) {
          const buf = Buffer.from(poll.output.replace(/\s/g, ''), 'base64');
          const safeHost = (poll.hostname || job.hostname || 'device').replace(/[^a-zA-Z0-9._-]/g, '_');
          const fileName = `capture-${safeHost}-${Date.now()}.jpg`;
          fs.writeFileSync(fileName, buf);
          console.log(
            `\n${C.bold}[${poll.hostname}]${C.reset} ${C.green}saved ${fileName}${C.reset} (${buf.length} bytes)`
          );
        } else {
          console.log(
            `\n${C.bold}[${poll.hostname}]${C.reset} ${codeColor}exit ${poll.exitCode}${C.reset}`
          );
          console.log(poll.output ? poll.output.trimEnd() : `${C.dim}(no output)${C.reset}`);
        }
      } catch (err) {
        console.log(`${C.red}[${job.hostname}] poll error: ${err.message}${C.reset}`);
        pending.delete(id);
      }
    }
  }

  for (const job of pending.values()) {
    console.log(`${C.yellow}[${job.hostname}] timed out waiting for result (90s)${C.reset}`);
  }
}

function printHelp() {
  console.log(`${C.bold}mymac terminal CLI${C.reset} (works over HTTPS — no VPS required)`);
  console.log(`
${C.cyan}Local & admin:${C.reset}
  login <url> <token>       Save server URL & ADMIN_TOKEN to ~/.mymacrc
  devices | ls              List all Mac & Windows agents
  use <@host|windows|mac|all> Switch default target in REPL
  forget <host|id>          Remove a registered device
  config                    Show current server config
  setserver <url>           Update agent serverUrl
  setsecret <secret>        Rotate agentSecret
  release                   Show latest published agent release
  clear                     Clear pending command queues
  webhook [https-url]       Register Telegram webhook (optional)
  exit | quit               Exit interactive shell

${C.cyan}Remote commands (prefix with @host, @windows, or @mac anytime):${C.reset}
  <any shell command>       Runs bash (Mac) or PowerShell (Windows) directly
  sysinfo | hardware | uptime | procs | disk | battery | wifi | wifipasswords
  screenshot | webcam       Captures & saves capture-<host>-<ts>.jpg locally
  windows | activewindow | focuswin <q> | minwin <q> | maxwin <q> | closewin <q>
  cmd <args>                Run via cmd.exe (Windows)
  asuser <args>             Run inside active desktop session (Windows)
  services [q] | svcstart/svcstop/svcrestart <name> | events [log] [n]
  regget <path> [name] | regset <path> <name> <type> <val> | regdel <path> [name]
  lanscan [subnet] | portcheck <ip> [ports] | wol <mac> | winget <args>
  clip | volume [0-100] | mute | unmute | notify <t>|<m> | say <text> | lock
`);
}

async function handleLine(auth, line, state) {
  const trimmed = line.trim();
  if (!trimmed) return true;

  const parts = trimmed.split(/\s+/);
  const first = parts[0].replace(/^\//, '').toLowerCase();
  const rest = trimmed.slice(parts[0].length).trim();

  if (first === 'exit' || first === 'quit') return false;
  if (first === 'help' || first === '?') { printHelp(); return true; }
  if (first === 'use') {
    const t = (parts[1] || 'all').replace(/^@/, '');
    state.target = t || 'all';
    console.log(`${C.cyan}Target set to: ${state.target}${C.reset}`);
    return true;
  }
  if (first === 'devices' || first === 'ls') { await cmdDevices(auth); return true; }
  if (first === 'forget') { await cmdForget(auth, rest); return true; }
  if (first === 'config') { await cmdConfig(auth); return true; }
  if (first === 'release') { await cmdRelease(auth); return true; }
  if (first === 'clear') {
    await requestJson(auth.url, auth.token, 'POST', '/api/cli/clear', {});
    console.log(`${C.green}All queues cleared.${C.reset}`);
    return true;
  }
  if (first === 'setserver') {
    if (!rest) { console.log('Usage: setserver <url>'); return true; }
    await requestJson(auth.url, auth.token, 'POST', '/api/config', { serverUrl: rest.replace(/\/$/, '') });
    console.log(`${C.green}serverUrl updated.${C.reset}`);
    return true;
  }
  if (first === 'setsecret') {
    if (!rest) { console.log('Usage: setsecret <secret>'); return true; }
    await requestJson(auth.url, auth.token, 'POST', '/api/config', { agentSecret: rest });
    console.log(`${C.green}agentSecret updated.${C.reset}`);
    return true;
  }
  if (first === 'webhook') {
    const qs = rest ? `?url=${encodeURIComponent(rest)}` : '';
    const r = await requestJson(auth.url, auth.token, 'GET', `/api/telegram/setup${qs}`);
    console.log(JSON.stringify(r, null, 2));
    return true;
  }

  await runRemote(auth, trimmed, state.target);
  return true;
}

async function main() {
  const args = process.argv.slice(2);
  let cliUrl = '';
  let cliToken = '';
  const restArgs = [];

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--url' && args[i + 1]) { cliUrl = args[++i]; continue; }
    if (args[i] === '--token' && args[i + 1]) { cliToken = args[++i]; continue; }
    if (args[i] === '-h' || args[i] === '--help') { printHelp(); return; }
    restArgs.push(args[i]);
  }

  if (restArgs[0] === 'login') {
    const url = (restArgs[1] || '').replace(/\/$/, '');
    const token = restArgs[2] || '';
    if (!url || !token) {
      console.error('Usage: mymac login <https-server-url> <ADMIN_TOKEN>');
      process.exit(1);
    }
    await requestJson(url, token, 'GET', '/api/devices');
    saveRc({ url, token });
    console.log(`${C.green}Logged in and saved credentials to ${RC_PATH}${C.reset}`);
    return;
  }

  const auth = getAuth(cliUrl, cliToken);
  if (!auth.url || !auth.token) {
    console.error(`${C.red}Not configured.${C.reset} Run: mymac login <server-url> <ADMIN_TOKEN>`);
    process.exit(1);
  }

  const state = { target: 'all' };

  // One-shot command mode
  if (restArgs.length > 0) {
    try {
      await handleLine(auth, restArgs.join(' '), state);
    } catch (err) {
      console.error(`${C.red}Error:${C.reset} ${err.message}`);
      process.exit(1);
    }
    return;
  }

  // Interactive REPL
  console.log(`${C.bold}mymac CLI${C.reset} connected to ${C.cyan}${auth.url}${C.reset}`);
  await cmdDevices(auth).catch((e) => console.log(`${C.yellow}Warning: ${e.message}${C.reset}`));
  console.log(`${C.dim}Type "help" for commands, "use @host" to scope target, or any shell command.${C.reset}\n`);

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: `mymac (${state.target})> `,
  });

  rl.prompt();
  rl.on('line', async (line) => {
    try {
      const keepGoing = await handleLine(auth, line, state);
      if (!keepGoing) {
        rl.close();
        return;
      }
    } catch (err) {
      console.log(`${C.red}Error:${C.reset} ${err.message}`);
    }
    rl.setPrompt(`mymac (${state.target})> `);
    rl.prompt();
  });

  rl.on('close', () => process.exit(0));
}

main().catch((err) => {
  console.error(`${C.red}Fatal:${C.reset} ${err.message}`);
  process.exit(1);
});
