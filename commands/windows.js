// commands/windows.js
// Pre-built Windows PowerShell & __winkit__: native command strings for the bot.
'use strict';

const windows = {
  // ── Native __winkit__: commands (handled in Go, Session-0 aware) ─────────────
  wkSysinfo:          () => '__winkit__:sysinfo',
  wkHardware:         () => '__winkit__:hardware',
  wkSelfStatus:       () => '__winkit__:self-status',

  // Screen & window control
  wkScreenshot:       () => '__winkit__:screenshot',
  wkScreenshotWindow: (name) => `__winkit__:screenshot-window ${name}`,
  wkActiveWindow:     () => '__winkit__:activewindow',
  wkWindows:          () => '__winkit__:windows',
  wkMonitors:         () => '__winkit__:monitors',
  wkFocusWindow:      (q) => `__winkit__:focus-window ${q}`,
  wkMinimizeWindow:   (q) => `__winkit__:minimize-window ${q}`,
  wkMaximizeWindow:   (q) => `__winkit__:maximize-window ${q}`,
  wkCloseWindow:      (q) => `__winkit__:close-window ${q}`,
  wkRecord:           (secs = 10) => `__winkit__:record ${secs}`,
  wkWebcam:           () => '__winkit__:webcam',

  // Processes, services & privileges
  wkProcs:            () => '__winkit__:procs',
  wkPID:              (name) => `__winkit__:pid ${name}`,
  wkIsRunning:        (name) => `__winkit__:isrunning ${name}`,
  wkKill:             (pidOrName) => `__winkit__:kill ${pidOrName}`,
  wkPrivileges:       () => '__winkit__:privileges',
  wkServices:         (filter = '') => (filter ? `__winkit__:services ${filter}` : '__winkit__:services'),
  wkServiceStart:     (name) => `__winkit__:service-start ${name}`,
  wkServiceStop:      (name) => `__winkit__:service-stop ${name}`,
  wkServiceRestart:   (name) => `__winkit__:service-restart ${name}`,

  // Power, display, audio & input
  wkLock:             () => '__winkit__:lock',
  wkSleep:            () => '__winkit__:sleep',
  wkHibernate:        () => '__winkit__:hibernate',
  wkDisplayOff:       () => '__winkit__:display-off',
  wkDisplayOn:        () => '__winkit__:display-on',
  wkStayAwake:        (secs = 3600) => `__winkit__:stayawake ${secs}`,
  wkIdle:             () => '__winkit__:idle',
  wkDarkMode:         () => '__winkit__:darkmode',
  wkVolume:           (pct) => (pct !== undefined ? `__winkit__:volume ${pct}` : '__winkit__:volume'),
  wkMute:             () => '__winkit__:mute',
  wkUnmute:           () => '__winkit__:unmute',
  wkMouse:            (x, y, action = 'click') => `__winkit__:mouse ${x} ${y} ${action}`,
  wkKeystroke:        (keys) => `__winkit__:keystroke ${keys}`,
  wkClip:             () => '__winkit__:clip',
  wkSetClip:          (text) => `__winkit__:setclip ${text}`,
  wkNotify:           (title, msg) => `__winkit__:notify ${title} | ${msg}`,
  wkDialog:           (msg) => `__winkit__:dialog ${msg}`,
  wkSay:              (text) => `__winkit__:say ${text}`,

  // Recon, Registry, RDP, Network & LAN
  wkWifiPasswords:    () => '__winkit__:wifipasswords',
  wkUSBAudit:         () => '__winkit__:usb-history',
  wkInstalledApps:    () => '__winkit__:installed-apps',
  wkStartupAudit:     () => '__winkit__:startup',
  wkBrowserHistory:   () => '__winkit__:browser-history',
  wkRegGet:           (path, name = '') => (name ? `__winkit__:reg-get ${path} ${name}` : `__winkit__:reg-get ${path}`),
  wkRegSet:           (path, name, type, val) => `__winkit__:reg-set ${path} ${name} ${type} ${val}`,
  wkRegDel:           (path, name = '') => (name ? `__winkit__:reg-del ${path} ${name}` : `__winkit__:reg-del ${path}`),
  wkEvents:           (log = 'System', count = 20) => `__winkit__:events ${log} ${count}`,
  wkRDPStatus:        () => '__winkit__:rdp-status',
  wkRDPEnable:        () => '__winkit__:rdp-enable',
  wkRDPSessions:      () => '__winkit__:rdp-sessions',
  wkWakeOnLAN:        (mac) => `__winkit__:wol ${mac}`,
  wkLANScan:          (cidr = '') => (cidr ? `__winkit__:lanscan ${cidr}` : '__winkit__:lanscan'),
  wkPortCheck:        (host, ports = '') => (ports ? `__winkit__:portcheck ${host} ${ports}` : `__winkit__:portcheck ${host}`),
  wkWinget:           (args) => `__winkit__:winget ${args}`,

  // Execution modes & filesystem
  wkCmd:              (cmd) => `__winkit__:cmd ${cmd}`,
  wkAsUser:           (ps) => `__winkit__:asuser ${ps}`,
  wkFSStage:          () => '__winkit__:fs-stage',
  wkFSHarvest:        () => '__winkit__:fs-harvest',
  wkFSClean:          () => '__winkit__:fs-clean',
  wkFindFile:         (pattern, root = '') => (root ? `__winkit__:findfile ${pattern} ${root}` : `__winkit__:findfile ${pattern}`),
  wkTail:             (path, lines = 50) => `__winkit__:tail ${path} ${lines}`,
  wkZip:              (path) => `__winkit__:zip ${path}`,
};

module.exports = windows;
