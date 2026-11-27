require('dotenv').config();
const { Telegraf } = require('telegraf');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { v4: uuidv4 } = require('uuid');

// ─── Config ───────────────────────────────────────────────────────────────────
const {
  TELEGRAM_TOKEN,    // From @BotFather
  ALLOWED_CHAT_ID,   // Your personal Telegram chat ID
  AGENT_SECRET,      // Shared secret with all Mac agents
  ADMIN_TOKEN,       // Shared secret with Vercel config server
  CONFIG_SERVER_URL, // e.g. https://mymac-config.vercel.app
  PORT = 3000,
} = process.env;

['TELEGRAM_TOKEN', 'ALLOWED_CHAT_ID', 'AGENT_SECRET', 'ADMIN_TOKEN', 'CONFIG_SERVER_URL']
  .forEach((name) => {
    if (!process.env[name]) { console.error(`Missing env var: ${name}`); process.exit(1); }
  });

// ─── State ────────────────────────────────────────────────────────────────────
// Per-device command queues:  deviceId → [{ id, cmd, chatId, requestedAt }]
const deviceQueues = {};
// Result store:  id → { output, exitCode, finishedAt }
const resultStore  = {};
// Known devices cache (refreshed from Vercel every 30 s or on demand)
let devicesCache   = [];
let devicesCacheAt = 0;

// ─── Helpers ──────────────────────────────────────────────────────────────────
function isAuthorized(ctx) {
  return String(ctx.chat.id) === String(ALLOWED_CHAT_ID);
}

function reply(chatId, text, extra = {}) {
  return bot.telegram.sendMessage(chatId, text, { parse_mode: 'Markdown', ...extra });
}

// ─── Vercel config-server helpers ─────────────────────────────────────────────
async function configReq(method, path, body) {
  const fetch = (...args) => import('node-fetch').then(({ default: f }) => f(...args));
  const res = await (await fetch)(`${CONFIG_SERVER_URL}${path}`, {
    method,
    headers: { 'x-admin-token': ADMIN_TOKEN, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return res.json();
}

async function getDevices(force = false) {
  if (!force && Date.now() - devicesCacheAt < 30_000 && devicesCache.length > 0) {
    return devicesCache;
  }
  const data = await configReq('GET', '/api/devices');
  devicesCache = data.devices ?? [];
  devicesCacheAt = Date.now();
  return devicesCache;
}

async function resolveDevice(query) {
  const devices = await getDevices(true);
  const q = query.toLowerCase();
  return devices.find(
    (d) => d.deviceId.toLowerCase().startsWith(q) || d.hostname.toLowerCase().startsWith(q)
  );
}

function onlineStatus(device) {
  const age = Date.now() - new Date(device.lastSeen).getTime();
  return age < 90_000 ? '🟢' : age < 300_000 ? '🟡' : '🔴';
}

function osBadge(device) {
  return device.os === 'windows' ? '🪟' : '🍎';
}

function resolveCmdForDevice(cmdSpec, device) {
  if (typeof cmdSpec === 'string') return cmdSpec;
  const osKey = device?.os === 'windows' ? 'windows' : 'darwin';
  return cmdSpec[osKey] ?? cmdSpec.darwin ?? cmdSpec.windows ?? '';
}

// ─── Telegram Bot (Telegraf) ──────────────────────────────────────────────────
const bot = new Telegraf(TELEGRAM_TOKEN);

// /start
bot.command('start', (ctx) => {
  if (!isAuthorized(ctx)) return;
  reply(ctx.chat.id,
    `*mymac admin*\n\nControl all your Macs remotely.\n\n` +
    `• \`/devices\` – list all Macs\n` +
    `• \`/run <cmd>\` – broadcast to all Macs\n` +
    `• \`/run @<hostname> <cmd>\` – specific Mac\n` +
    `• \`/screenshot\` \`/webcam\` \`/clip\` – recon\n` +
    `• \`/config\` – view server config\n` +
    `• \`/help\` – full command list`
  );
});

// /help
bot.command('help', (ctx) => {
  if (!isAuthorized(ctx)) return;
  reply(ctx.chat.id,
    `*Commands* _(target @host, @windows, or @mac)_\n\n` +
    `*Run shell:*\n` +
    `\`/run [@target] <cmd>\` – bash (Mac) / PowerShell (Win)\n` +
    `\`/cmd [@target] <cmd>\` – cmd.exe (Windows)\n` +
    `\`/asuser [@target] <cmd>\` – run in active desktop session\n\n` +
    `*System & hardware:*\n` +
    `\`/sysinfo\` \`/hardware\` \`/uptime\` \`/procs\` \`/disk\` \`/battery\`\n` +
    `\`/frontapp\` \`/idle\` \`/env\` \`/crontabs\` \`/selfstatus\`\n\n` +
    `*Screen, windows & camera:*\n` +
    `\`/screenshot\` \`/screenshotwindow [@host] <name>\`\n` +
    `\`/activewindow\` \`/windows\` \`/monitors\`\n` +
    `\`/focuswin\` \`/minwin\` \`/maxwin\` \`/closewin\`\n` +
    `\`/record [@host] [s]\` \`/webcam\` \`/displayoff\` \`/displayon\`\n` +
    `\`/lock\` \`/sleep\` \`/hibernate\` \`/darkmode\`\n\n` +
    `*Clipboard, audio & UI:*\n` +
    `\`/clip\` \`/volume [0-100]\` \`/mute\` \`/unmute\`\n` +
    `\`/notify [@host] <title> | <msg>\` \`/dialog [@host] <msg>\`\n` +
    `\`/say [@host] <text>\` \`/keystroke\` \`/mouse [@host] <x> <y> [act]\`\n\n` +
    `*Network & LAN:*\n` +
    `\`/netstat\` \`/listening\` \`/wifi\` \`/wifiscan\` \`/wifipasswords\`\n` +
    `\`/publicip\` \`/arp\` \`/routes\` \`/dns\`\n` +
    `\`/lanscan [@host] [subnet]\` \`/portcheck [@host] <ip> [ports]\`\n` +
    `\`/wol [@host] <mac>\`\n\n` +
    `*Windows power & recon:*\n` +
    `\`/services [@host] [q]\` \`/svcstart\` \`/svcstop\` \`/svcrestart\`\n` +
    `\`/startup\` \`/privileges\` \`/usb\` \`/apps\` \`/events [@host] [log] [n]\`\n` +
    `\`/rdp\` \`/rdpenable\` \`/rdpsessions\` \`/winget [@host] <args>\`\n` +
    `\`/regget [@host] <path> [name]\` \`/regset\` \`/regdel\`\n\n` +
    `*Files & browsers:*\n` +
    `\`/downloads\` \`/recentfiles\` \`/findfile [@host] <pat>\` \`/tail [@host] <path> [n]\`\n` +
    `\`/zip [@host] <path>\` \`/chromehistory\` \`/safarihistory\`\n` +
    `\`/fsstage\` \`/fsharvest\` \`/fsclean\`\n\n` +
    `*Devices & config:*\n` +
    `\`/devices\` \`/forget @host\` \`/status\` \`/clear\`\n` +
    `\`/config\` \`/setserver\` \`/setsecret\` \`/release\` \`/update\` \`/reinstall\``
  );
});

// /devices
bot.command('devices', async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const chatId = ctx.chat.id;
  try {
    const devices = await getDevices(true);
    if (!devices.length) return reply(chatId, 'No devices registered yet.');
    const lines = devices.map((d) => {
      const q = (deviceQueues[d.deviceId] ?? []).length;
      const last = new Date(d.lastSeen).toLocaleString();
      const osName = d.os || 'darwin';
      return (
        `${onlineStatus(d)} ${osBadge(d)} *${d.hostname}* (${osName}/${d.arch} v${d.agentVersion ?? '?'})\n` +
        `  ID: \`${d.deviceId.slice(0, 8)}\`  Queue: ${q}  Last seen: ${last}`
      );
    });
    reply(chatId, `*Registered Devices (${devices.length}):*\n\n${lines.join('\n\n')}`);
  } catch (e) {
    reply(chatId, `Error: ${e.message}`);
  }
});

// /forget @hostname
bot.hears(/^\/forget @?(\S+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const match = ctx.match;
  const device = await resolveDevice(match[1].trim());
  if (!device) return reply(ctx.chat.id, `Device \`${match[1]}\` not found.`);
  await configReq('POST', '/api/devices/remove', { deviceId: device.deviceId });
  delete deviceQueues[device.deviceId];
  await getDevices(true);
  reply(ctx.chat.id, `✅ Removed: *${device.hostname}*`);
});

// /config
bot.command('config', async (ctx) => {
  if (!isAuthorized(ctx)) return;
  try {
    const cfg = await configReq('GET', '/api/config');
    reply(ctx.chat.id,
      `*Server config* (v${cfg.version ?? '?'})\n` +
      `URL: \`${cfg.serverUrl || '(not set)'}\`\n` +
      `Secret: \`${cfg.agentSecret ? cfg.agentSecret.slice(0, 8) + '…' : '(not set)'}\`\n` +
      `Updated: ${cfg.updatedAt ?? 'never'}\n\n` +
      `Use /setserver and /setsecret to change.`
    );
  } catch (e) {
    reply(ctx.chat.id, `Error: ${e.message}`);
  }
});

// /setserver <url>
bot.hears(/^\/setserver (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const url = ctx.match[1].trim().replace(/\/$/, '');
  try {
    await configReq('POST', '/api/config', { serverUrl: url });
    reply(ctx.chat.id,
      `✅ Server URL updated:\n\`${url}\`\n\n` +
      `All agents will reconnect within ~5 min on their next config poll.`
    );
  } catch (e) {
    reply(ctx.chat.id, `Error: ${e.message}`);
  }
});

// /setrelease <version> <arm64-url> [amd64-url] [arm64-sha256] [amd64-sha256]
bot.hears(/^\/setrelease (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const parts = ctx.match[1].trim().split(/\s+/);
  const [version, arm64Url, amd64Url, arm64Sha256, amd64Sha256] = parts;
  if (!version || !arm64Url) {
    return reply(ctx.chat.id,
      'Usage: `/setrelease <version> <arm64-url> [amd64-url] [arm64-sha256] [amd64-sha256]`'
    );
  }
  try {
    await configReq('POST', '/api/release', {
      version,
      arm64Url,
      ...(amd64Url    ? { amd64Url }    : {}),
      ...(arm64Sha256 ? { arm64Sha256 } : {}),
      ...(amd64Sha256 ? { amd64Sha256 } : {}),
    });
    const shaNote = arm64Sha256 ? `\narm64 sha256: \`${arm64Sha256.slice(0, 12)}…\`` : ' _(no checksum — less secure)_';
    reply(ctx.chat.id,
      `✅ Release published: \`${version}\`\n` +
      `arm64: \`${arm64Url}\`${shaNote}\n\n` +
      `Agents will update within ~1 hour, or immediately via /update.`
    );
  } catch (e) {
    reply(ctx.chat.id, `Error: ${e.message}`);
  }
});

// /update [@hostname] – force immediate update check on one or all agents
bot.hears(/^\/update(?: @?([\w.-]+))?$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const target = ctx.match[1];
  const chatId = ctx.chat.id;
  const cmd = '__update__';
  if (target) {
    const device = await resolveDevice(target);
    if (!device) return reply(chatId, `Device \`${target}\` not found. See /devices.`);
    enqueue(chatId, device.deviceId, device.hostname, cmd);
    reply(chatId, `🔄 Update check triggered on *${device.hostname}*.`);
  } else {
    const devices = await getDevices();
    if (!devices.length) return reply(chatId, 'No devices registered yet.');
    for (const d of devices) enqueue(chatId, d.deviceId, d.hostname, cmd);
    reply(chatId, `🔄 Update check triggered on *${devices.length}* Mac(s).`);
  }
});

// /release – show current published release
bot.command('release', async (ctx) => {
  if (!isAuthorized(ctx)) return;
  try {
    const rel = await configReq('GET', '/api/release');
    if (!rel.version) return reply(ctx.chat.id, 'No release published yet. Use /setrelease.');
    reply(ctx.chat.id,
      `*Current release:* \`${rel.version}\`\n` +
      `🍎 arm64: \`${rel.arm64Url || '(not set)'}\`\n` +
      `🍎 amd64: \`${rel.amd64Url || '(not set)'}\`\n` +
      `🪟 win-amd64: \`${rel.winAmd64Url || '(not set)'}\`\n` +
      `🪟 win-arm64: \`${rel.winArm64Url || '(not set)'}\`\n` +
      `Published: ${rel.publishedAt ?? 'unknown'}`
    );
  } catch (e) {
    reply(ctx.chat.id, `Error: ${e.message}`);
  }
});

// /setsecret <secret>
bot.hears(/^\/setsecret (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const secret = ctx.match[1].trim();
  try {
    await configReq('POST', '/api/config', { agentSecret: secret });
    process.env.AGENT_SECRET = secret; // update in-memory immediately
    reply(ctx.chat.id,
      `✅ Agent secret updated in Firebase and applied immediately.\n\n` +
      `Agents will pick up the new secret within ~5 min on their next config poll.`
    );
  } catch (e) {
    reply(ctx.chat.id, `Error: ${e.message}`);
  }
});

// /status
bot.command('status', async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const devices = await getDevices();
  const lines = devices.map(
    (d) => `${onlineStatus(d)} ${osBadge(d)} *${d.hostname}*: ${(deviceQueues[d.deviceId] ?? []).length} pending`
  );
  reply(ctx.chat.id,
    `*Queue status*\n${lines.join('\n') || 'No devices'}\n\nResults buffered: ${Object.keys(resultStore).length}`
  );
});

// /clear
bot.command('clear', (ctx) => {
  if (!isAuthorized(ctx)) return;
  Object.keys(deviceQueues).forEach((k) => { deviceQueues[k] = []; });
  reply(ctx.chat.id, '✅ All queues cleared.');
});

// ── Built-in shortcut commands (OS-aware, broadcast or @target) ────────────────
const SHORTCUTS = {
  // System info
  '/sysinfo': {
    darwin:  'system_profiler SPHardwareDataType SPSoftwareDataType 2>/dev/null',
    windows: '__winkit__:sysinfo',
  },
  '/hardware': {
    darwin:  'system_profiler SPHardwareDataType SPStorageDataType SPDisplaysDataType 2>/dev/null',
    windows: '__winkit__:hardware',
  },
  '/uptime': {
    darwin:  'uptime && sw_vers',
    windows: '$os=Get-CimInstance Win32_OperatingSystem; "Boot: $($os.LastBootUpTime) | Uptime: $((Get-Date)-$os.LastBootUpTime) | $($os.Caption) Build $($os.BuildNumber)"',
  },
  '/procs': {
    darwin:  '__mackit__:procs',
    windows: '__winkit__:procs',
  },
  '/disk': {
    darwin:  'df -h',
    windows: 'Get-PSDrive -PSProvider FileSystem | Select-Object Name,@{N="UsedGB";E={[math]::Round($_.Used/1GB,2)}},@{N="FreeGB";E={[math]::Round($_.Free/1GB,2)}} | Format-Table -AutoSize',
  },
  '/battery': {
    darwin:  'pmset -g batt',
    windows: 'Get-CimInstance Win32_Battery | Select-Object Name,EstimatedChargeRemaining,BatteryStatus,EstimatedRunTime | Format-List',
  },
  '/frontapp': {
    darwin:  `osascript -e 'tell application "System Events" to get name of first application process whose frontmost is true'`,
    windows: '__winkit__:frontapp',
  },
  '/idle': {
    darwin:  `ioreg -c IOHIDSystem | awk '/HIDIdleTime/ {print int($NF/1000000000)" seconds idle"; exit}'`,
    windows: '__winkit__:idle',
  },
  '/env': {
    darwin:  'printenv | sort',
    windows: 'Get-ChildItem Env: | Sort-Object Name | Format-Table -AutoSize | Out-String -Width 160',
  },
  '/crontabs': {
    darwin:  'crontab -l 2>/dev/null; ls /etc/cron* 2>/dev/null',
    windows: 'Get-ScheduledTask | Where-Object {$_.State -ne "Disabled"} | Select-Object TaskName,State,TaskPath | Format-Table -AutoSize | Out-String -Width 160',
  },
  '/selfstatus': {
    darwin:  'ps -p $$ -o pid,ppid,user,%cpu,%mem,etime,comm',
    windows: '__winkit__:self-status',
  },

  // Screen & camera
  '/screenshot': {
    darwin:  '__mackit__:screenshot',
    windows: '__winkit__:screenshot',
    type:    'screenshot',
  },
  '/webcam': {
    darwin:  'ffmpeg -f avfoundation -video_size 1280x720 -framerate 30 -i "0" -frames:v 1 -y /tmp/_wc.jpg 2>/dev/null && base64 /tmp/_wc.jpg && rm -f /tmp/_wc.jpg',
    windows: '__winkit__:webcam',
    type:    'screenshot',
  },
  '/windows': {
    darwin:  '__mackit__:windows',
    windows: '__winkit__:windows',
  },
  '/activewindow': {
    darwin:  '__mackit__:activewindow',
    windows: '__winkit__:activewindow',
  },
  '/monitors': {
    darwin:  'system_profiler SPDisplaysDataType 2>/dev/null',
    windows: '__winkit__:monitors',
  },
  '/displayoff': {
    darwin:  'pmset displaysleepnow',
    windows: '__winkit__:display-off',
  },
  '/displayon': {
    darwin:  'caffeinate -u -t 2',
    windows: '__winkit__:display-on',
  },
  '/lock': {
    darwin:  `osascript -e 'tell application "System Events" to keystroke "q" using {command down, control down}'`,
    windows: '__winkit__:lock',
  },
  '/sleep': {
    darwin:  'pmset sleepnow',
    windows: '__winkit__:sleep',
  },
  '/hibernate': {
    darwin:  'pmset sleepnow',
    windows: '__winkit__:hibernate',
  },
  '/darkmode': {
    darwin:  `osascript -e 'tell app "System Events" to tell appearance preferences to set dark mode to not dark mode'`,
    windows: '__winkit__:darkmode',
  },

  // Clipboard
  '/clip': {
    darwin:  'pbpaste',
    windows: '__winkit__:clip',
  },

  // Audio
  '/volume': {
    darwin:  `osascript -e 'output volume of (get volume settings)'`,
    windows: '__winkit__:volume',
  },
  '/mute': {
    darwin:  `osascript -e 'set volume with output muted'`,
    windows: '__winkit__:mute',
  },
  '/unmute': {
    darwin:  `osascript -e 'set volume without output muted'`,
    windows: '__winkit__:unmute',
  },

  // Network
  '/netstat': {
    darwin:  'lsof -i -n -P | grep ESTABLISHED',
    windows: 'Get-NetTCPConnection -State Established | Select-Object LocalAddress,LocalPort,RemoteAddress,RemotePort,OwningProcess | Format-Table -AutoSize | Out-String -Width 160',
  },
  '/listening': {
    darwin:  'lsof -iTCP -sTCP:LISTEN -n -P',
    windows: 'Get-NetTCPConnection -State Listen | Select-Object LocalAddress,LocalPort,OwningProcess,@{N="Proc";E={(Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName}} | Sort-Object LocalPort | Format-Table -AutoSize',
  },
  '/wifi': {
    darwin:  '/System/Library/PrivateFrameworks/Apple80211.framework/Versions/Current/Resources/airport -I',
    windows: 'netsh wlan show interfaces',
  },
  '/wifiscan': {
    darwin:  '/System/Library/PrivateFrameworks/Apple80211.framework/Versions/Current/Resources/airport -s',
    windows: 'netsh wlan show networks mode=bssid',
  },
  '/wifipasswords': {
    darwin:  'security find-generic-password -ga "$(networksetup -getairportnetwork en0 | sed "s/Current Wi-Fi Network: //")" 2>&1',
    windows: '__winkit__:wifipasswords',
  },
  '/publicip': {
    darwin:  'curl -s https://api.ipify.org',
    windows: '(Invoke-RestMethod -Uri https://api.ipify.org)',
  },
  '/arp': {
    darwin:  'arp -a',
    windows: 'arp -a',
  },
  '/routes': {
    darwin:  'netstat -rn',
    windows: 'Get-NetRoute -AddressFamily IPv4 | Sort-Object RouteMetric | Select-Object -First 30 DestinationPrefix,NextHop,InterfaceAlias,RouteMetric | Format-Table -AutoSize',
  },
  '/dns': {
    darwin:  'scutil --dns | grep nameserver | sort -u',
    windows: 'Get-DnsClientServerAddress -AddressFamily IPv4 | Where-Object {$_.ServerAddresses} | Format-Table -AutoSize',
  },

  // Files & browsers
  '/downloads': {
    darwin:  'ls -lah ~/Downloads/ | head -40',
    windows: '$u=(Get-CimInstance Win32_ComputerSystem).UserName -replace "^.*\\\\",""; Get-ChildItem "C:\\Users\\$u\\Downloads" -ErrorAction SilentlyContinue | Select-Object -First 40 Mode,Length,LastWriteTime,Name | Format-Table -AutoSize',
  },
  '/recentfiles': {
    darwin:  `find ~ -not -path '*/.*' -maxdepth 5 -type f -newer /tmp 2>/dev/null | head -25`,
    windows: '$u=(Get-CimInstance Win32_ComputerSystem).UserName -replace "^.*\\\\",""; Get-ChildItem "C:\\Users\\$u" -File -Recurse -Depth 3 -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 25 LastWriteTime,Length,FullName | Format-Table -AutoSize',
  },
  '/chromehistory': {
    darwin:  `sqlite3 ~/Library/Application\\ Support/Google/Chrome/Default/History 'SELECT datetime(last_visit_time/1000000-11644473600,"unixepoch","localtime"),title,url FROM urls ORDER BY last_visit_time DESC LIMIT 20;' 2>/dev/null`,
    windows: '__winkit__:browser-history',
  },
  '/safarihistory': {
    darwin:  `sqlite3 ~/Library/Safari/History.db 'SELECT datetime(visit_time+978307200,"unixepoch","localtime"),title,url FROM history_items JOIN history_visits ON history_items.id=history_visits.history_item ORDER BY visit_time DESC LIMIT 20;' 2>/dev/null`,
    windows: '__winkit__:browser-history',
  },

  // Security / persistence / Windows recon
  '/launchagents': {
    darwin:  'ls -la ~/Library/LaunchAgents/ 2>/dev/null; ls -la /Library/LaunchAgents/ 2>/dev/null; ls -la /Library/LaunchDaemons/ 2>/dev/null',
    windows: '__winkit__:startup',
  },
  '/startup': {
    darwin:  'ls -la ~/Library/LaunchAgents/ /Library/LaunchAgents/ /Library/LaunchDaemons/ 2>/dev/null',
    windows: '__winkit__:startup',
  },
  '/privileges': {
    darwin:  'id && whoami',
    windows: '__winkit__:privileges',
  },
  '/usb': {
    darwin:  'system_profiler SPUSBDataType 2>/dev/null',
    windows: '__winkit__:usb-history',
  },
  '/apps': {
    darwin:  'ls /Applications',
    windows: '__winkit__:installed-apps',
  },
  '/rdp': {
    darwin:  'echo "RDP is Windows-only"',
    windows: '__winkit__:rdp-status',
  },
  '/rdpenable': {
    darwin:  'echo "RDP is Windows-only"',
    windows: '__winkit__:rdp-enable',
  },
  '/rdpsessions': {
    darwin:  'who',
    windows: '__winkit__:rdp-sessions',
  },
  '/firewall': {
    darwin:  '/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate',
    windows: 'Get-NetFirewallProfile | Select-Object Name,Enabled,DefaultInboundAction,DefaultOutboundAction | Format-Table -AutoSize',
  },
  '/gatekeeper': {
    darwin:  'spctl --status',
    windows: 'Get-MpComputerStatus | Select-Object AMServiceEnabled,AntivirusEnabled,RealTimeProtectionEnabled,IoavProtectionEnabled | Format-List',
  },
  '/sip':           { cmd: 'csrutil status' },
  '/disablesip':    { cmd: '[[ "$(uname -m)" == "x86_64" ]] && nvram csr-active-config=%77%00%00%00 && echo "\u2713 SIP disabled in NVRAM. Run /restart to apply." || echo "\u26a0\ufe0f Apple Silicon — SIP can only be disabled via Recovery Mode (hold power button)."' },
  '/enablesip':     { cmd: '[[ "$(uname -m)" == "x86_64" ]] && nvram csr-active-config=%00%00%00%00 && echo "\u2713 SIP re-enabled in NVRAM. Run /restart to apply." || echo "\u26a0\ufe0f Apple Silicon — SIP can only be re-enabled via Recovery Mode (hold power button)."' },
  '/tcc':           { cmd: '__mackit__:tcc-recon' },
  '/tcctest':       { cmd: '__mackit__:tcc-livetest' },
  '/tccdbpaths':    { cmd: '__mackit__:tcc-dbpaths' },
  '/tccprovision':  { cmd: '__mackit__:tcc-provision' },

  // Power
  '/restart': {
    darwin:  'shutdown -r now',
    windows: 'Restart-Computer -Force',
  },
  '/shutdown': {
    darwin:  'shutdown -h now',
    windows: 'Stop-Computer -Force',
  },

  // Sleep / wake persistence
  '/powersettings': {
    darwin:  'pmset -g',
    windows: 'powercfg /query',
  },
  '/lastwake': {
    darwin:  'pmset -g log | grep -E "Wake|Sleep" | tail -20',
    windows: 'powercfg /lastwake',
  },
  '/wakeschedule': {
    darwin:  'pmset -g sched',
    windows: 'powercfg /waketimers',
  },
  '/cancelwake':    { cmd: 'pmset schedule cancelall' },
  '/enablepowernap':{ cmd: 'pmset -a powernap 1' },
  '/enablewol':     { cmd: 'pmset -a womp 1' },

  // Accessibility (mackit)
  '/axenabled':     { cmd: '__mackit__:ax-enabled' },

  // Filesystem (mackit + winkit)
  '/fsstage': {
    darwin:  '__mackit__:fs-stage',
    windows: '__winkit__:fs-stage',
  },
  '/fsharvest': {
    darwin:  '__mackit__:fs-harvest',
    windows: '__winkit__:fs-harvest',
  },
  '/fsclean': {
    darwin:  '__mackit__:fs-clean',
    windows: '__winkit__:fs-clean',
  },
};

Object.entries(SHORTCUTS).forEach(([trigger, spec]) => {
  const cmdSpec = spec.cmd ? spec.cmd : spec;
  bot.hears(new RegExp(`^\\${trigger}(?: @([\\w.-]+))?$`), async (ctx) => {
    if (!isAuthorized(ctx)) return;
    const target = ctx.match[1];
    await dispatchTarget(ctx.chat.id, target, cmdSpec, trigger, spec.type);
  });
});

// /reinstall [@hostname] <gh-token>  – fresh reinstall of the agent daemon
bot.hears(/^\/reinstall(?: @?([\w.-]+))? (\S+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const target  = ctx.match[1];
  const ghToken = ctx.match[2].trim();
  const chatId  = ctx.chat.id;
  const macCmd = [
    `curl -fsSL`,
    `-H "Authorization: token ${ghToken}"`,
    `https://raw.githubusercontent.com/chocolaid/mymac/main/install.sh`,
    `| GH_TOKEN=${ghToken} bash`,
  ].join(' ');
  const winCmd = `$env:GH_TOKEN='${ghToken}'; irm '${CONFIG_SERVER_URL}/api/install-win?token=${ADMIN_TOKEN}&ghToken=${ghToken}' | iex`;
  await dispatchTarget(chatId, target, { darwin: macCmd, windows: winCmd }, '/reinstall');
});

// /setwake [@hostname] MM/DD/YY HH:MM:SS  – schedule a one-time wake
bot.hears(/^\/setwake(?: @?([\w.-]+))? (\d{2}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2})$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const target  = ctx.match[1];
  const dateStr = ctx.match[2].trim();
  const cmd     = `pmset schedule wakeorpoweron "${dateStr}"`;
  await dispatchTarget(ctx.chat.id, target, cmd, `/setwake ${dateStr}`);
});

// /stayawake [@hostname] <seconds>  – prevent sleep for N seconds
bot.hears(/^\/stayawake(?: @?([\w.-]+))?(?: (\d+))?$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const target = ctx.match[1];
  const secs   = parseInt(ctx.match[2] ?? '3600');
  await dispatchTarget(
    ctx.chat.id,
    target,
    { darwin: `caffeinate -t ${secs} &`, windows: `__winkit__:stayawake ${secs}` },
    `/stayawake ${secs}s`
  );
});

// /run [@hostname|@windows|@mac] <cmd>
bot.hears(/^\/run(?: @([\w.-]+))? ([\s\S]+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const target = ctx.match[1];
  const cmd    = ctx.match[2].trim();
  await dispatchTarget(ctx.chat.id, target, cmd, cmd);
});

// /cmd [@target] <cmd.exe command> (Windows cmd.exe)
bot.hears(/^\/cmd(?: @([\w.-]+))? ([\s\S]+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const target = ctx.match[1];
  const cmd    = ctx.match[2].trim();
  await dispatchTarget(ctx.chat.id, target, { windows: `__winkit__:cmd ${cmd}`, darwin: cmd }, `/cmd ${cmd}`);
});

// /asuser [@target] <powershell command> (runs in active desktop user session)
bot.hears(/^\/asuser(?: @([\w.-]+))? ([\s\S]+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const target = ctx.match[1];
  const cmd    = ctx.match[2].trim();
  await dispatchTarget(ctx.chat.id, target, { windows: `__winkit__:asuser ${cmd}`, darwin: cmd }, `/asuser ${cmd}`);
});

// ── Parameterized native commands (mackit + winkit) ───────────────────────────

// /screenshotwindow [@host] <name>
bot.hears(/^\/screenshotwindow(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const target = ctx.match[1];
  const name   = ctx.match[2].trim();
  await dispatchTarget(
    ctx.chat.id,
    target,
    { darwin: `__mackit__:screenshot-window ${name}`, windows: `__winkit__:screenshot-window ${name}` },
    `/screenshotwindow ${name}`,
    'screenshot'
  );
});

// /record [@host] [seconds]
bot.hears(/^\/record(?: @?([\w.-]+))?(?: (\d+))?$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const target = ctx.match[1];
  const secs   = ctx.match[2] ?? '10';
  await dispatchTarget(
    ctx.chat.id,
    target,
    { darwin: `__mackit__:record ${secs}`, windows: `__winkit__:record ${secs}` },
    `/record ${secs}s`
  );
});

// /pid [@host] <name>
bot.hears(/^\/pid(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const target = ctx.match[1];
  const name   = ctx.match[2].trim();
  await dispatchTarget(
    ctx.chat.id,
    target,
    { darwin: `__mackit__:pid ${name}`, windows: `__winkit__:pid ${name}` },
    `/pid ${name}`
  );
});

// /entitlements [@host] <pid|path>
bot.hears(/^\/entitlements(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const target = ctx.match[1];
  const arg    = ctx.match[2].trim();
  await dispatchTarget(ctx.chat.id, target, `__mackit__:entitlements ${arg}`, `/entitlements ${arg}`);
});

// /kill [@host] <pid|name>
bot.hears(/^\/kill(?: @?([\w.-]+))? (\S+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const target = ctx.match[1];
  const victim = ctx.match[2].trim();
  await dispatchTarget(
    ctx.chat.id,
    target,
    { darwin: `__mackit__:kill ${victim}`, windows: `__winkit__:kill ${victim}` },
    `/kill ${victim}`
  );
});

// /isrunning [@host] <name>
bot.hears(/^\/isrunning(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const target = ctx.match[1];
  const name   = ctx.match[2].trim();
  await dispatchTarget(
    ctx.chat.id,
    target,
    { darwin: `__mackit__:isrunning ${name}`, windows: `__winkit__:isrunning ${name}` },
    `/isrunning ${name}`
  );
});

// /tcccheck [@host] <service>
bot.hears(/^\/tcccheck(?: @?([\w.-]+))? (\S+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], `__mackit__:tcc-check ${ctx.match[2].trim()}`, `/tcccheck`);
});

// /axattr [@host] <app> <attr>
bot.hears(/^\/axattr(?: @?([\w.-]+))? (\S+) (\S+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], `__mackit__:ax-attr ${ctx.match[2].trim()} ${ctx.match[3].trim()}`, `/axattr`);
});

// /axchildren [@host] <app>
bot.hears(/^\/axchildren(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], `__mackit__:ax-children ${ctx.match[2].trim()}`, `/axchildren`);
});

// /axdescribe [@host] <path>
bot.hears(/^\/axdescribe(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], `__mackit__:ax-describe ${ctx.match[2].trim()}`, `/axdescribe`);
});

// /axfocus [@host] <app> <path>
bot.hears(/^\/axfocus(?: @?([\w.-]+))? (\S+) (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], `__mackit__:ax-focus ${ctx.match[2].trim()} ${ctx.match[3].trim()}`, `/axfocus`);
});

// /notify [@host] <title> | <msg>
bot.hears(/^\/notify(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const args = ctx.match[2].trim();
  await dispatchTarget(
    ctx.chat.id,
    ctx.match[1],
    { darwin: `__mackit__:notify ${args}`, windows: `__winkit__:notify ${args}` },
    `/notify ${args}`
  );
});

// /dialog [@host] <message>
bot.hears(/^\/dialog(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const msg = ctx.match[2].trim();
  await dispatchTarget(
    ctx.chat.id,
    ctx.match[1],
    { darwin: `__mackit__:dialog ${msg}`, windows: `__winkit__:dialog ${msg}` },
    `/dialog ${msg}`
  );
});

// /keystroke [@host] <key> [mods]
bot.hears(/^\/keystroke(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const args = ctx.match[2].trim();
  await dispatchTarget(
    ctx.chat.id,
    ctx.match[1],
    { darwin: `__mackit__:keystroke ${args}`, windows: `__winkit__:keystroke ${args}` },
    `/keystroke ${args}`
  );
});

// /keycode [@host] <code> [mods]
bot.hears(/^\/keycode(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], `__mackit__:keycode ${ctx.match[2].trim()}`, `/keycode`);
});

// /logwatch [@host] <process> <seconds>
bot.hears(/^\/logwatch(?: @?([\w.-]+))? (\S+) (\d+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], `__mackit__:logwatch ${ctx.match[2].trim()} ${ctx.match[3]}`, `/logwatch`);
});

// /script [@host] <applescript or powershell>
bot.hears(/^\/script(?: @?([\w.-]+))? ([\s\S]+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const code = ctx.match[2].trim();
  await dispatchTarget(
    ctx.chat.id,
    ctx.match[1],
    { darwin: `__mackit__:script ${code}`, windows: `__winkit__:ps ${code}` },
    `/script ...`
  );
});

// ── Overpowered Windows / Cross-platform commands ─────────────────────────────

bot.hears(/^\/focuswin(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:focus-window ${ctx.match[2].trim()}` }, `/focuswin`);
});

bot.hears(/^\/minwin(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:minimize-window ${ctx.match[2].trim()}` }, `/minwin`);
});

bot.hears(/^\/maxwin(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:maximize-window ${ctx.match[2].trim()}` }, `/maxwin`);
});

bot.hears(/^\/closewin(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:close-window ${ctx.match[2].trim()}` }, `/closewin`);
});

bot.hears(/^\/services(?: @?([\w.-]+))?(?: (.+))?$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const filter = (ctx.match[2] ?? '').trim();
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:services ${filter}`.trim() }, `/services`);
});

bot.hears(/^\/svcstart(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:service-start ${ctx.match[2].trim()}` }, `/svcstart`);
});

bot.hears(/^\/svcstop(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:service-stop ${ctx.match[2].trim()}` }, `/svcstop`);
});

bot.hears(/^\/svcrestart(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:service-restart ${ctx.match[2].trim()}` }, `/svcrestart`);
});

bot.hears(/^\/events(?: @?([\w.-]+))?(?: (\S+))?(?: (\d+))?$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const logName = ctx.match[2] ?? 'System';
  const count   = ctx.match[3] ?? '20';
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:events ${logName} ${count}` }, `/events`);
});

bot.hears(/^\/regget(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:reg-get ${ctx.match[2].trim()}` }, `/regget`);
});

bot.hears(/^\/regset(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:reg-set ${ctx.match[2].trim()}` }, `/regset`);
});

bot.hears(/^\/regdel(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:reg-del ${ctx.match[2].trim()}` }, `/regdel`);
});

bot.hears(/^\/volume(?: @?([\w.-]+))? (\d+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const lvl = ctx.match[2];
  await dispatchTarget(
    ctx.chat.id,
    ctx.match[1],
    { darwin: `osascript -e 'set volume output volume ${lvl}'`, windows: `__winkit__:volume ${lvl}` },
    `/volume ${lvl}`
  );
});

bot.hears(/^\/say(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const text = ctx.match[2].trim();
  await dispatchTarget(
    ctx.chat.id,
    ctx.match[1],
    { darwin: `say "${text.replace(/"/g, '\\"')}"`, windows: `__winkit__:say ${text}` },
    `/say`
  );
});

bot.hears(/^\/mouse(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:mouse ${ctx.match[2].trim()}` }, `/mouse`);
});

bot.hears(/^\/wol(?: @?([\w.-]+))? (\S+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:wol ${ctx.match[2].trim()}` }, `/wol`);
});

bot.hears(/^\/lanscan(?: @?([\w.-]+))?(?: (\S+))?$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  const sub = (ctx.match[2] ?? '').trim();
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:lanscan ${sub}`.trim() }, `/lanscan`);
});

bot.hears(/^\/portcheck(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:portcheck ${ctx.match[2].trim()}` }, `/portcheck`);
});

bot.hears(/^\/findfile(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:findfile ${ctx.match[2].trim()}` }, `/findfile`);
});

bot.hears(/^\/tail(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:tail ${ctx.match[2].trim()}` }, `/tail`);
});

bot.hears(/^\/zip(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:zip ${ctx.match[2].trim()}` }, `/zip`);
});

bot.hears(/^\/winget(?: @?([\w.-]+))? (.+)$/, async (ctx) => {
  if (!isAuthorized(ctx)) return;
  await dispatchTarget(ctx.chat.id, ctx.match[1], { windows: `__winkit__:winget ${ctx.match[2].trim()}` }, `/winget`);
});

// ─── Core: dispatchTarget + broadcast + enqueue ───────────────────────────────
async function dispatchTarget(chatId, target, cmdSpec, label, type) {
  if (target) {
    const q = target.toLowerCase();
    if (q === 'windows' || q === 'win' || q === 'mac' || q === 'darwin') {
      const wantOS = (q === 'windows' || q === 'win') ? 'windows' : 'darwin';
      const devices = (await getDevices(true)).filter((d) => (d.os || 'darwin') === wantOS);
      if (!devices.length) return reply(chatId, `No *${wantOS}* devices registered.`);
      return broadcastToDevices(chatId, devices, cmdSpec, label, type);
    }
    const device = await resolveDevice(target);
    if (!device) return reply(chatId, `Device \`${target}\` not found. See /devices.`);
    const cmd = resolveCmdForDevice(cmdSpec, device);
    if (!cmd) return reply(chatId, `Command \`${label}\` is not supported on *${device.hostname}* (${device.os || 'darwin'}).`);
    enqueue(chatId, device.deviceId, device.hostname, cmd, type);
    return;
  }
  await broadcast(chatId, cmdSpec, label, type);
}

async function broadcast(chatId, cmdSpec, label, type) {
  const devices = await getDevices();
  if (!devices.length) return reply(chatId, 'No devices registered yet.');
  await broadcastToDevices(chatId, devices, cmdSpec, label, type);
}

async function broadcastToDevices(chatId, devices, cmdSpec, label, type) {
  const targets = devices
    .map((d) => ({ device: d, cmd: resolveCmdForDevice(cmdSpec, d) }))
    .filter((x) => Boolean(x.cmd));
  if (!targets.length) {
    return reply(chatId, `No connected devices support \`${label}\`.`);
  }
  reply(chatId, `📡 Broadcasting to *${targets.length}* device(s):\n\`\`\`\n${label}\n\`\`\``);
  for (const { device, cmd } of targets) {
    enqueue(chatId, device.deviceId, device.hostname, cmd, type);
  }
}

function enqueue(chatId, deviceId, hostname, cmd, type) {
  const id = uuidv4();
  if (!deviceQueues[deviceId]) deviceQueues[deviceId] = [];
  deviceQueues[deviceId].push({ id, cmd, chatId, requestedAt: Date.now() });
  waitForResult(id, chatId, hostname, cmd, type);
}

function waitForResult(id, chatId, hostname, cmd, type, deadline = Date.now() + 90_000) {
  const tick = () => {
    if (resultStore[id]) {
      const { output, exitCode } = resultStore[id];
      delete resultStore[id];

      if (type === 'screenshot' && exitCode === 0 && output.trim().length > 0) {
        // Strip all whitespace (macOS base64 wraps at 76 chars) before decoding.
        const b64 = output.replace(/\s/g, '');
        const buf = Buffer.from(b64, 'base64');
        bot.telegram.sendPhoto(
          chatId,
          { source: buf },
          { caption: `📸 *${hostname}*`, parse_mode: 'Markdown' },
        ).catch((err) => {
          console.error(`[bot] sendPhoto failed for ${hostname}:`, err.message);
          reply(chatId, `📋 *${hostname}* — screenshot failed: ${err.message}`);
        });
        return;
      }

      const text = output.length > 3500
        ? output.slice(0, 3500) + '\n…(truncated)'
        : output || '(no output)';
      reply(chatId, `📋 *${hostname}* \\(exit ${exitCode}\\)\n\`\`\`\n${text}\n\`\`\``);
      return;
    }
    if (Date.now() > deadline) {
      reply(chatId, `⏰ *${hostname}* — no response for: \`${cmd.slice(0, 60)}\``);
      return;
    }
    setTimeout(tick, 1500);
  };
  setTimeout(tick, 1500);
}

// ─── Config sync (keeps AGENT_SECRET in sync with Firebase) ──────────────────
// After the Firebase migration the .env value and the Firebase value can drift.
// We fix this by fetching the canonical secret from the config server on startup
// and then refreshing it every 5 minutes so /setsecret changes propagate here
// automatically without needing a bot restart.
let _configSyncVersion = -1;

async function syncConfigFromServer() {
  try {
    const cfg = await configReq('GET', '/api/config');
    if (cfg.agentSecret && cfg.agentSecret !== process.env.AGENT_SECRET) {
      process.env.AGENT_SECRET = cfg.agentSecret;
      console.log(`[bot] AGENT_SECRET synced from config server (config v${cfg.version ?? '?'}).`);
    }
    _configSyncVersion = cfg.version ?? _configSyncVersion;
  } catch (e) {
    console.error('[bot] Failed to sync config from server:', e.message);
  }
}

// ─── Express REST API (Mac agents connect here) ───────────────────────────────
const app = express();
app.set('trust proxy', 1); // required when behind localtunnel / reverse proxy
app.use(helmet());
app.use(express.json({ limit: '20mb' }));
app.use('/api', rateLimit({ windowMs: 10_000, max: 60 }));

// Agent auth — reads process.env.AGENT_SECRET which is kept fresh by syncConfigFromServer()
app.use('/api', (req, res, next) => {
  if (req.headers['x-agent-secret'] !== process.env.AGENT_SECRET) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
});

// GET /api/command?device=<deviceId>
app.get('/api/command', (req, res) => {
  const { device } = req.query;
  if (!device) return res.status(400).json({ error: 'device query param required' });
  const queue = deviceQueues[device] ?? [];
  if (!queue.length) return res.status(204).end();
  res.json(queue.shift());
});

// POST /api/result  { id, deviceId, hostname, output, exitCode }
app.post('/api/result', (req, res) => {
  const { id, output, exitCode } = req.body;
  if (!id) return res.status(400).json({ error: 'id required' });
  resultStore[id] = { output: String(output ?? ''), exitCode: Number(exitCode ?? -1), finishedAt: Date.now() };
  res.json({ ok: true });
});

// POST /api/alert  { deviceId, hostname, message }
app.post('/api/alert', (req, res) => {
  const { hostname, message } = req.body ?? {};
  if (!message) return res.status(400).json({ error: 'message required' });
  bot.telegram.sendMessage(ALLOWED_CHAT_ID, `🔔 *Alert from ${hostname ?? 'Mac'}*\n${message}`, { parse_mode: 'Markdown' });
  res.json({ ok: true });
});

// GET /health
app.get('/health', (_req, res) => res.json({ ok: true, uptime: process.uptime() }));

// ─── Startup ──────────────────────────────────────────────────────────────────
(async () => {
  // Pull the canonical agentSecret from Firebase before accepting connections.
  // This fixes the post-Firebase-migration gap where the .env value lags behind.
  console.log('[bot] Syncing config from server before startup...');
  await syncConfigFromServer();

  if (!process.env.AGENT_SECRET) {
    console.error('[bot] AGENT_SECRET is still empty after sync — agents will not be able to authenticate. Set it with /setsecret.');
  }

  // Keep re-syncing every 5 min so /setsecret changes propagate without a restart.
  setInterval(syncConfigFromServer, 5 * 60 * 1000);

  app.listen(PORT, () => {
    console.log(`[bot] Listening on :${PORT}`);
    console.log(`[bot] Authorized chat: ${ALLOWED_CHAT_ID}`);
  });

  // Start Telegraf long-polling
  await bot.launch();
  console.log('[bot] Telegraf polling started.');

  // Graceful shutdown
  process.once('SIGINT',  () => bot.stop('SIGINT'));
  process.once('SIGTERM', () => bot.stop('SIGTERM'));
})();
