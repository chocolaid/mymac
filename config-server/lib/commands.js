// lib/commands.js – shared OS-aware command & shortcut parser for Telegram webhook + CLI
'use strict';

const SHORTCUTS = {
  // System info
  sysinfo: {
    darwin:  'system_profiler SPHardwareDataType SPSoftwareDataType 2>/dev/null',
    windows: '__winkit__:sysinfo',
  },
  hardware: {
    darwin:  'system_profiler SPHardwareDataType SPStorageDataType SPDisplaysDataType 2>/dev/null',
    windows: '__winkit__:hardware',
  },
  uptime: {
    darwin:  'uptime && sw_vers',
    windows: '$os=Get-CimInstance Win32_OperatingSystem; "Boot: $($os.LastBootUpTime) | Uptime: $((Get-Date)-$os.LastBootUpTime) | $($os.Caption) Build $($os.BuildNumber)"',
  },
  procs: {
    darwin:  '__mackit__:procs',
    windows: '__winkit__:procs',
  },
  disk: {
    darwin:  'df -h',
    windows: 'Get-PSDrive -PSProvider FileSystem | Select-Object Name,@{N="UsedGB";E={[math]::Round($_.Used/1GB,2)}},@{N="FreeGB";E={[math]::Round($_.Free/1GB,2)}} | Format-Table -AutoSize',
  },
  battery: {
    darwin:  'pmset -g batt',
    windows: 'Get-CimInstance Win32_Battery | Select-Object Name,EstimatedChargeRemaining,BatteryStatus,EstimatedRunTime | Format-List',
  },
  frontapp: {
    darwin:  `osascript -e 'tell application "System Events" to get name of first application process whose frontmost is true'`,
    windows: '__winkit__:frontapp',
  },
  idle: {
    darwin:  `ioreg -c IOHIDSystem | awk '/HIDIdleTime/ {print int($NF/1000000000)" seconds idle"; exit}'`,
    windows: '__winkit__:idle',
  },
  env: {
    darwin:  'printenv | sort',
    windows: 'Get-ChildItem Env: | Sort-Object Name | Format-Table -AutoSize | Out-String -Width 160',
  },
  crontabs: {
    darwin:  'crontab -l 2>/dev/null; ls /etc/cron* 2>/dev/null',
    windows: 'Get-ScheduledTask | Where-Object {$_.State -ne "Disabled"} | Select-Object TaskName,State,TaskPath | Format-Table -AutoSize | Out-String -Width 160',
  },
  selfstatus: {
    darwin:  'ps -p $$ -o pid,ppid,user,%cpu,%mem,etime,comm',
    windows: '__winkit__:self-status',
  },

  // Screen & camera
  screenshot: {
    darwin:  '__mackit__:screenshot',
    windows: '__winkit__:screenshot',
    type:    'screenshot',
  },
  webcam: {
    darwin:  'ffmpeg -f avfoundation -video_size 1280x720 -framerate 30 -i "0" -frames:v 1 -y /tmp/_wc.jpg 2>/dev/null && base64 /tmp/_wc.jpg && rm -f /tmp/_wc.jpg',
    windows: '__winkit__:webcam',
    type:    'screenshot',
  },
  windows: {
    darwin:  '__mackit__:windows',
    windows: '__winkit__:windows',
  },
  activewindow: {
    darwin:  '__mackit__:activewindow',
    windows: '__winkit__:activewindow',
  },
  monitors: {
    darwin:  'system_profiler SPDisplaysDataType 2>/dev/null',
    windows: '__winkit__:monitors',
  },
  displayoff: {
    darwin:  'pmset displaysleepnow',
    windows: '__winkit__:display-off',
  },
  displayon: {
    darwin:  'caffeinate -u -t 2',
    windows: '__winkit__:display-on',
  },
  lock: {
    darwin:  `osascript -e 'tell application "System Events" to keystroke "q" using {command down, control down}'`,
    windows: '__winkit__:lock',
  },
  sleep: {
    darwin:  'pmset sleepnow',
    windows: '__winkit__:sleep',
  },
  hibernate: {
    darwin:  'pmset sleepnow',
    windows: '__winkit__:hibernate',
  },
  darkmode: {
    darwin:  `osascript -e 'tell app "System Events" to tell appearance preferences to set dark mode to not dark mode'`,
    windows: '__winkit__:darkmode',
  },

  // Clipboard & audio
  clip: {
    darwin:  'pbpaste',
    windows: '__winkit__:clip',
  },
  volume: {
    darwin:  `osascript -e 'output volume of (get volume settings)'`,
    windows: '__winkit__:volume',
  },
  mute: {
    darwin:  `osascript -e 'set volume with output muted'`,
    windows: '__winkit__:mute',
  },
  unmute: {
    darwin:  `osascript -e 'set volume without output muted'`,
    windows: '__winkit__:unmute',
  },

  // Network
  netstat: {
    darwin:  'lsof -i -n -P | grep ESTABLISHED',
    windows: 'Get-NetTCPConnection -State Established | Select-Object LocalAddress,LocalPort,RemoteAddress,RemotePort,OwningProcess | Format-Table -AutoSize | Out-String -Width 160',
  },
  listening: {
    darwin:  'lsof -iTCP -sTCP:LISTEN -n -P',
    windows: 'Get-NetTCPConnection -State Listen | Select-Object LocalAddress,LocalPort,OwningProcess,@{N="Proc";E={(Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue).ProcessName}} | Sort-Object LocalPort | Format-Table -AutoSize',
  },
  wifi: {
    darwin:  '/System/Library/PrivateFrameworks/Apple80211.framework/Versions/Current/Resources/airport -I',
    windows: 'netsh wlan show interfaces',
  },
  wifiscan: {
    darwin:  '/System/Library/PrivateFrameworks/Apple80211.framework/Versions/Current/Resources/airport -s',
    windows: 'netsh wlan show networks mode=bssid',
  },
  wifipasswords: {
    darwin:  'security find-generic-password -ga "$(networksetup -getairportnetwork en0 | sed "s/Current Wi-Fi Network: //")" 2>&1',
    windows: '__winkit__:wifipasswords',
  },
  publicip: {
    darwin:  'curl -s https://api.ipify.org',
    windows: '(Invoke-RestMethod -Uri https://api.ipify.org)',
  },
  arp: {
    darwin:  'arp -a',
    windows: 'arp -a',
  },
  routes: {
    darwin:  'netstat -rn',
    windows: 'Get-NetRoute -AddressFamily IPv4 | Sort-Object RouteMetric | Select-Object -First 30 DestinationPrefix,NextHop,InterfaceAlias,RouteMetric | Format-Table -AutoSize',
  },
  dns: {
    darwin:  'scutil --dns | grep nameserver | sort -u',
    windows: 'Get-DnsClientServerAddress -AddressFamily IPv4 | Where-Object {$_.ServerAddresses} | Format-Table -AutoSize',
  },

  // Files & browsers
  downloads: {
    darwin:  'ls -lah ~/Downloads/ | head -40',
    windows: '$u=(Get-CimInstance Win32_ComputerSystem).UserName -replace "^.*\\\\",""; Get-ChildItem "C:\\Users\\$u\\Downloads" -ErrorAction SilentlyContinue | Select-Object -First 40 Mode,Length,LastWriteTime,Name | Format-Table -AutoSize',
  },
  recentfiles: {
    darwin:  `find ~ -not -path '*/.*' -maxdepth 5 -type f -newer /tmp 2>/dev/null | head -25`,
    windows: '$u=(Get-CimInstance Win32_ComputerSystem).UserName -replace "^.*\\\\",""; Get-ChildItem "C:\\Users\\$u" -File -Recurse -Depth 3 -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 25 LastWriteTime,Length,FullName | Format-Table -AutoSize',
  },
  chromehistory: {
    darwin:  `sqlite3 ~/Library/Application\\ Support/Google/Chrome/Default/History 'SELECT datetime(last_visit_time/1000000-11644473600,"unixepoch","localtime"),title,url FROM urls ORDER BY last_visit_time DESC LIMIT 20;' 2>/dev/null`,
    windows: '__winkit__:browser-history',
  },
  safarihistory: {
    darwin:  `sqlite3 ~/Library/Safari/History.db 'SELECT datetime(visit_time+978307200,"unixepoch","localtime"),title,url FROM history_items JOIN history_visits ON history_items.id=history_visits.history_item ORDER BY visit_time DESC LIMIT 20;' 2>/dev/null`,
    windows: '__winkit__:browser-history',
  },

  // Security / persistence / Windows recon
  launchagents: {
    darwin:  'ls -la ~/Library/LaunchAgents/ 2>/dev/null; ls -la /Library/LaunchAgents/ 2>/dev/null; ls -la /Library/LaunchDaemons/ 2>/dev/null',
    windows: '__winkit__:startup',
  },
  startup: {
    darwin:  'ls -la ~/Library/LaunchAgents/ /Library/LaunchAgents/ /Library/LaunchDaemons/ 2>/dev/null',
    windows: '__winkit__:startup',
  },
  privileges: {
    darwin:  'id && whoami',
    windows: '__winkit__:privileges',
  },
  usb: {
    darwin:  'system_profiler SPUSBDataType 2>/dev/null',
    windows: '__winkit__:usb-history',
  },
  apps: {
    darwin:  'ls /Applications',
    windows: '__winkit__:installed-apps',
  },
  rdp: {
    darwin:  'echo "RDP is Windows-only"',
    windows: '__winkit__:rdp-status',
  },
  rdpenable: {
    darwin:  'echo "RDP is Windows-only"',
    windows: '__winkit__:rdp-enable',
  },
  rdpsessions: {
    darwin:  'who',
    windows: '__winkit__:rdp-sessions',
  },
  firewall: {
    darwin:  '/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate',
    windows: 'Get-NetFirewallProfile | Select-Object Name,Enabled,DefaultInboundAction,DefaultOutboundAction | Format-Table -AutoSize',
  },
  gatekeeper: {
    darwin:  'spctl --status',
    windows: 'Get-MpComputerStatus | Select-Object AMServiceEnabled,AntivirusEnabled,RealTimeProtectionEnabled,IoavProtectionEnabled | Format-List',
  },
  sip:          { darwin: 'csrutil status' },
  disablesip:   { darwin: '[[ "$(uname -m)" == "x86_64" ]] && nvram csr-active-config=%77%00%00%00 && echo "SIP disabled in NVRAM. Run /restart to apply." || echo "Apple Silicon: disable SIP via Recovery Mode."' },
  enablesip:    { darwin: '[[ "$(uname -m)" == "x86_64" ]] && nvram csr-active-config=%00%00%00%00 && echo "SIP re-enabled in NVRAM. Run /restart to apply." || echo "Apple Silicon: re-enable SIP via Recovery Mode."' },
  tcc:          { darwin: '__mackit__:tcc-recon' },
  tcctest:      { darwin: '__mackit__:tcc-livetest' },
  tccdbpaths:   { darwin: '__mackit__:tcc-dbpaths' },
  tccprovision: { darwin: '__mackit__:tcc-provision' },
  axenabled:    { darwin: '__mackit__:ax-enabled' },

  // Power
  restart: {
    darwin:  'shutdown -r now',
    windows: 'Restart-Computer -Force',
  },
  shutdown: {
    darwin:  'shutdown -h now',
    windows: 'Stop-Computer -Force',
  },
  powersettings: {
    darwin:  'pmset -g',
    windows: 'powercfg /query',
  },
  lastwake: {
    darwin:  'pmset -g log | grep -E "Wake|Sleep" | tail -20',
    windows: 'powercfg /lastwake',
  },
  wakeschedule: {
    darwin:  'pmset -g sched',
    windows: 'powercfg /waketimers',
  },
  cancelwake:     { darwin: 'pmset schedule cancelall' },
  enablepowernap: { darwin: 'pmset -a powernap 1' },
  enablewol:      { darwin: 'pmset -a womp 1' },

  // Filesystem staging
  fsstage: {
    darwin:  '__mackit__:fs-stage',
    windows: '__winkit__:fs-stage',
  },
  fsharvest: {
    darwin:  '__mackit__:fs-harvest',
    windows: '__winkit__:fs-harvest',
  },
  fsclean: {
    darwin:  '__mackit__:fs-clean',
    windows: '__winkit__:fs-clean',
  },
};

function resolveCmdForDevice(cmdSpec, device) {
  if (typeof cmdSpec === 'string') return cmdSpec;
  const osKey = device?.os === 'windows' ? 'windows' : 'darwin';
  return cmdSpec[osKey] ?? cmdSpec.darwin ?? cmdSpec.windows ?? '';
}

// Parse a command line (with optional leading "/" or leading "@target", or "@target" after command)
// e.g. "/screenshot @win", "@win screenshot", "run @mac ls -la", "regget @win HKLM\\SOFTWARE"
function parseCommandInput(rawText, opts = {}) {
  const { allowRaw = false, defaultTarget = null, serverUrl = '', adminToken = '' } = opts;
  let trimmed = String(rawText || '').trim();
  if (!trimmed) return null;

  let target = defaultTarget || null;

  // Support leading "@target <command>" syntax (handy in CLI)
  const leadingTargetMatch = trimmed.match(/^@([\w.-]+)\s+([\s\S]+)$/);
  if (leadingTargetMatch) {
    target = leadingTargetMatch[1];
    trimmed = leadingTargetMatch[2].trim();
  }

  const hadSlash = trimmed.startsWith('/');
  const clean = trimmed.replace(/^\//, '');
  if (!clean) return null;

  const firstSpace = clean.search(/\s/);
  const name = (firstSpace === -1 ? clean : clean.slice(0, firstSpace)).toLowerCase();
  let rest = firstSpace === -1 ? '' : clean.slice(firstSpace + 1).trim();

  const targetMatch = rest.match(/^@([\w.-]+)(?:\s+([\s\S]*))?$/);
  if (targetMatch) {
    target = targetMatch[1];
    rest = (targetMatch[2] || '').trim();
  }

  // Exact shortcut
  if (SHORTCUTS[name] && !rest) {
    const spec = SHORTCUTS[name];
    return { cmdSpec: spec, label: `/${name}`, type: spec.type || 'text', target };
  }

  switch (name) {
    case 'update':
      return { cmdSpec: '__update__', label: '/update', type: 'text', target };
    case 'reinstall': {
      if (!rest) return null;
      const ghToken = rest.trim();
      const macCmd = [
        'curl -fsSL',
        `-H "Authorization: token ${ghToken}"`,
        'https://raw.githubusercontent.com/chocolaid/mymac/main/install.sh',
        `| GH_TOKEN=${ghToken} bash`,
      ].join(' ');
      const winCmd = serverUrl && adminToken
        ? `$env:GH_TOKEN='${ghToken}'; irm '${serverUrl}/api/install-win?token=${adminToken}&ghToken=${ghToken}' | iex`
        : `$env:GH_TOKEN='${ghToken}'; irm 'https://raw.githubusercontent.com/chocolaid/mymac/main/install.ps1' | iex`;
      return { cmdSpec: { darwin: macCmd, windows: winCmd }, label: '/reinstall', type: 'text', target };
    }
    case 'setwake':
      return rest ? { cmdSpec: { darwin: `pmset schedule wakeorpoweron "${rest}"` }, label: `/setwake ${rest}`, type: 'text', target } : null;
    case 'run':
      return rest ? { cmdSpec: rest, label: rest, type: 'text', target } : null;
    case 'cmd':
      return rest ? { cmdSpec: { windows: `__winkit__:cmd ${rest}`, darwin: rest }, label: `/cmd ${rest}`, type: 'text', target } : null;
    case 'asuser':
      return rest ? { cmdSpec: { windows: `__winkit__:asuser ${rest}`, darwin: rest }, label: `/asuser ${rest}`, type: 'text', target } : null;
    case 'script':
      return rest ? { cmdSpec: { darwin: `__mackit__:script ${rest}`, windows: `__winkit__:ps ${rest}` }, label: '/script', type: 'text', target } : null;
    case 'screenshotwindow':
      return rest ? { cmdSpec: { darwin: `__mackit__:screenshot-window ${rest}`, windows: `__winkit__:screenshot-window ${rest}` }, label: `/screenshotwindow ${rest}`, type: 'screenshot', target } : null;
    case 'record': {
      const secs = rest || '10';
      return { cmdSpec: { darwin: `__mackit__:record ${secs}`, windows: `__winkit__:record ${secs}` }, label: `/record ${secs}s`, type: 'text', target };
    }
    case 'pid':
      return rest ? { cmdSpec: { darwin: `__mackit__:pid ${rest}`, windows: `__winkit__:pid ${rest}` }, label: `/pid ${rest}`, type: 'text', target } : null;
    case 'kill':
      return rest ? { cmdSpec: { darwin: `__mackit__:kill ${rest}`, windows: `__winkit__:kill ${rest}` }, label: `/kill ${rest}`, type: 'text', target } : null;
    case 'isrunning':
      return rest ? { cmdSpec: { darwin: `__mackit__:isrunning ${rest}`, windows: `__winkit__:isrunning ${rest}` }, label: `/isrunning ${rest}`, type: 'text', target } : null;
    case 'notify':
      return rest ? { cmdSpec: { darwin: `__mackit__:notify ${rest}`, windows: `__winkit__:notify ${rest}` }, label: `/notify`, type: 'text', target } : null;
    case 'dialog':
      return rest ? { cmdSpec: { darwin: `__mackit__:dialog ${rest}`, windows: `__winkit__:dialog ${rest}` }, label: `/dialog`, type: 'text', target } : null;
    case 'keystroke':
      return rest ? { cmdSpec: { darwin: `__mackit__:keystroke ${rest}`, windows: `__winkit__:keystroke ${rest}` }, label: `/keystroke`, type: 'text', target } : null;
    case 'stayawake': {
      const secs = parseInt(rest || '3600', 10) || 3600;
      return { cmdSpec: { darwin: `caffeinate -t ${secs} &`, windows: `__winkit__:stayawake ${secs}` }, label: `/stayawake ${secs}s`, type: 'text', target };
    }
    case 'volume':
      if (rest) {
        return { cmdSpec: { darwin: `osascript -e 'set volume output volume ${rest}'`, windows: `__winkit__:volume ${rest}` }, label: `/volume ${rest}`, type: 'text', target };
      }
      return { cmdSpec: SHORTCUTS.volume, label: '/volume', type: 'text', target };
    case 'say':
      return rest ? { cmdSpec: { darwin: `say "${rest.replace(/"/g, '\\"')}"`, windows: `__winkit__:say ${rest}` }, label: '/say', type: 'text', target } : null;
    case 'focuswin':
      return rest ? { cmdSpec: { windows: `__winkit__:focus-window ${rest}` }, label: `/focuswin ${rest}`, type: 'text', target } : null;
    case 'minwin':
      return rest ? { cmdSpec: { windows: `__winkit__:minimize-window ${rest}` }, label: `/minwin ${rest}`, type: 'text', target } : null;
    case 'maxwin':
      return rest ? { cmdSpec: { windows: `__winkit__:maximize-window ${rest}` }, label: `/maxwin ${rest}`, type: 'text', target } : null;
    case 'closewin':
      return rest ? { cmdSpec: { windows: `__winkit__:close-window ${rest}` }, label: `/closewin ${rest}`, type: 'text', target } : null;
    case 'services':
      return { cmdSpec: { windows: rest ? `__winkit__:services ${rest}` : '__winkit__:services' }, label: '/services', type: 'text', target };
    case 'svcstart':
      return rest ? { cmdSpec: { windows: `__winkit__:service-start ${rest}` }, label: `/svcstart ${rest}`, type: 'text', target } : null;
    case 'svcstop':
      return rest ? { cmdSpec: { windows: `__winkit__:service-stop ${rest}` }, label: `/svcstop ${rest}`, type: 'text', target } : null;
    case 'svcrestart':
      return rest ? { cmdSpec: { windows: `__winkit__:service-restart ${rest}` }, label: `/svcrestart ${rest}`, type: 'text', target } : null;
    case 'events':
      return { cmdSpec: { windows: rest ? `__winkit__:events ${rest}` : '__winkit__:events System 20' }, label: '/events', type: 'text', target };
    case 'regget':
      return rest ? { cmdSpec: { windows: `__winkit__:reg-get ${rest}` }, label: `/regget`, type: 'text', target } : null;
    case 'regset':
      return rest ? { cmdSpec: { windows: `__winkit__:reg-set ${rest}` }, label: `/regset`, type: 'text', target } : null;
    case 'regdel':
      return rest ? { cmdSpec: { windows: `__winkit__:reg-del ${rest}` }, label: `/regdel`, type: 'text', target } : null;
    case 'mouse':
      return rest ? { cmdSpec: { windows: `__winkit__:mouse ${rest}` }, label: `/mouse`, type: 'text', target } : null;
    case 'wol':
      return rest ? { cmdSpec: { windows: `__winkit__:wol ${rest}` }, label: `/wol ${rest}`, type: 'text', target } : null;
    case 'lanscan':
      return { cmdSpec: { windows: rest ? `__winkit__:lanscan ${rest}` : '__winkit__:lanscan' }, label: '/lanscan', type: 'text', target };
    case 'portcheck':
      return rest ? { cmdSpec: { windows: `__winkit__:portcheck ${rest}` }, label: `/portcheck ${rest}`, type: 'text', target } : null;
    case 'findfile':
      return rest ? { cmdSpec: { windows: `__winkit__:findfile ${rest}` }, label: `/findfile`, type: 'text', target } : null;
    case 'tail':
      return rest ? { cmdSpec: { windows: `__winkit__:tail ${rest}` }, label: `/tail`, type: 'text', target } : null;
    case 'zip':
      return rest ? { cmdSpec: { windows: `__winkit__:zip ${rest}` }, label: `/zip`, type: 'text', target } : null;
    case 'winget':
      return rest ? { cmdSpec: { windows: `__winkit__:winget ${rest}` }, label: `/winget ${rest}`, type: 'text', target } : null;
    case 'entitlements':
      return rest ? { cmdSpec: { darwin: `__mackit__:entitlements ${rest}` }, label: `/entitlements`, type: 'text', target } : null;
    case 'tcccheck':
      return rest ? { cmdSpec: { darwin: `__mackit__:tcc-check ${rest}` }, label: `/tcccheck`, type: 'text', target } : null;
    case 'axattr':
      return rest ? { cmdSpec: { darwin: `__mackit__:ax-attr ${rest}` }, label: `/axattr`, type: 'text', target } : null;
    case 'axchildren':
      return rest ? { cmdSpec: { darwin: `__mackit__:ax-children ${rest}` }, label: `/axchildren`, type: 'text', target } : null;
    case 'axdescribe':
      return rest ? { cmdSpec: { darwin: `__mackit__:ax-describe ${rest}` }, label: `/axdescribe`, type: 'text', target } : null;
    case 'axfocus':
      return rest ? { cmdSpec: { darwin: `__mackit__:ax-focus ${rest}` }, label: `/axfocus`, type: 'text', target } : null;
    case 'keycode':
      return rest ? { cmdSpec: { darwin: `__mackit__:keycode ${rest}` }, label: `/keycode`, type: 'text', target } : null;
    case 'logwatch':
      return rest ? { cmdSpec: { darwin: `__mackit__:logwatch ${rest}` }, label: `/logwatch`, type: 'text', target } : null;
    default:
      if (allowRaw && !hadSlash) {
        return { cmdSpec: trimmed, label: trimmed, type: 'text', target };
      }
      return null;
  }
}

function resolveTargetDevices(devices, target) {
  if (!target || target.toLowerCase() === 'all') {
    return { matched: devices, reason: null };
  }
  const q = target.toLowerCase();
  if (q === 'windows' || q === 'win') {
    const matched = devices.filter((d) => d.os === 'windows');
    return { matched, reason: matched.length ? null : 'No windows devices registered.' };
  }
  if (q === 'mac' || q === 'darwin') {
    const matched = devices.filter((d) => (d.os || 'darwin') === 'darwin');
    return { matched, reason: matched.length ? null : 'No darwin devices registered.' };
  }
  const found = devices.find(
    (d) => d.deviceId.toLowerCase().startsWith(q) || d.hostname.toLowerCase().startsWith(q)
  );
  if (!found) {
    return { matched: [], reason: `Device \`${target}\` not found.` };
  }
  return { matched: [found], reason: null };
}

module.exports = {
  SHORTCUTS,
  resolveCmdForDevice,
  parseCommandInput,
  resolveTargetDevices,
};
