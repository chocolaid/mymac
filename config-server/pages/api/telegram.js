// pages/api/telegram.js
// POST /api/telegram – Serverless Telegram Bot webhook (replaces persistent VPS bot)
import crypto from 'crypto';
import { ecGet, ecSet } from '../../lib/db';
import {
  getDevicesList,
  resolveDevice,
  enqueueCommand,
  getQueueCount,
  clearQueues,
} from '../../lib/queue';
import { sendMessage } from '../../lib/telegram';
import {
  parseCommandInput,
  resolveCmdForDevice,
  resolveTargetDevices,
} from '../../lib/commands';

function inferOrigin(req) {
  if (process.env.CONFIG_SERVER_URL) {
    return process.env.CONFIG_SERVER_URL.replace(/\/$/, '');
  }
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (!host) return '';
  const proto =
    req.headers['x-forwarded-proto'] ||
    (host.startsWith('localhost') || host.startsWith('127.') ? 'http' : 'https');
  return `${proto}://${host}`;
}

function onlineStatus(device) {
  const age = Date.now() - new Date(device.lastSeen).getTime();
  return age < 90_000 ? '🟢' : age < 300_000 ? '🟡' : '🔴';
}

function osBadge(device) {
  return device.os === 'windows' ? '🪟' : '🍎';
}

function helpMessage() {
  return (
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
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });

  // Verify Telegram webhook secret token if configured
  const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (webhookSecret) {
    const provided = req.headers['x-telegram-bot-api-secret-token'];
    if (!provided || provided !== webhookSecret) {
      return res.status(401).json({ error: 'unauthorized' });
    }
  }

  const msg = req.body?.message || req.body?.edited_message;
  if (!msg || !msg.text || !msg.chat?.id) {
    return res.status(200).json({ ok: true });
  }

  const chatId = String(msg.chat.id);
  const allowedChatId = String(process.env.ALLOWED_CHAT_ID || '');
  if (!allowedChatId || chatId !== allowedChatId) {
    // Return 200 silently so Telegram does not keep retrying unauthorized chats
    return res.status(200).json({ ok: true });
  }

  const text = String(msg.text).trim();
  if (!text.startsWith('/')) {
    return res.status(200).json({ ok: true });
  }

  // Strip @BotUsername suffix from Telegram commands e.g. /devices@MyBot
  const normalizedText = text.replace(/^(\/[a-zA-Z0-9_]+)@[a-zA-Z0-9_]+/, '$1');
  const firstSpace = normalizedText.search(/\s/);
  const baseCmd = (firstSpace === -1 ? normalizedText : normalizedText.slice(0, firstSpace)).toLowerCase();
  const rest = firstSpace === -1 ? '' : normalizedText.slice(firstSpace + 1).trim();

  try {
    if (baseCmd === '/start') {
      await sendMessage(
        chatId,
        `*mymac admin (serverless)*\n\nControl all your Mac & Windows machines directly via webhook.\n\n` +
          `• \`/devices\` – list all devices\n` +
          `• \`/run <cmd>\` – broadcast command\n` +
          `• \`/run @<hostname> <cmd>\` – target one device\n` +
          `• \`/screenshot\` \`/webcam\` \`/clip\` – recon\n` +
          `• \`/config\` – view server config\n` +
          `• \`/help\` – full command list`
      );
      return res.status(200).json({ ok: true });
    }

    if (baseCmd === '/help') {
      await sendMessage(chatId, helpMessage());
      return res.status(200).json({ ok: true });
    }

    if (baseCmd === '/devices') {
      const devices = await getDevicesList();
      if (!devices.length) {
        await sendMessage(chatId, 'No devices registered yet.');
        return res.status(200).json({ ok: true });
      }
      const lines = await Promise.all(
        devices.map(async (d) => {
          const q = await getQueueCount(d.deviceId);
          const last = new Date(d.lastSeen).toLocaleString();
          const osName = d.os || 'darwin';
          return (
            `${onlineStatus(d)} ${osBadge(d)} *${d.hostname}* (${osName}/${d.arch} v${d.agentVersion ?? '?'})\n` +
            `  ID: \`${d.deviceId.slice(0, 8)}\`  Queue: ${q}  Last seen: ${last}`
          );
        })
      );
      await sendMessage(chatId, `*Registered Devices (${devices.length}):*\n\n${lines.join('\n\n')}`);
      return res.status(200).json({ ok: true });
    }

    if (baseCmd === '/forget') {
      const q = rest.replace(/^@/, '').trim();
      if (!q) {
        await sendMessage(chatId, 'Usage: `/forget @hostname`');
        return res.status(200).json({ ok: true });
      }
      const device = await resolveDevice(q);
      if (!device) {
        await sendMessage(chatId, `Device \`${q}\` not found.`);
        return res.status(200).json({ ok: true });
      }
      const store = (await ecGet('devices')) ?? {};
      delete store[device.deviceId];
      await ecSet({ devices: store, [`queue_${device.deviceId}`]: [] });
      await sendMessage(chatId, `✅ Removed: *${device.hostname}*`);
      return res.status(200).json({ ok: true });
    }

    if (baseCmd === '/config') {
      const cfg = (await ecGet('config')) ?? {
        serverUrl: inferOrigin(req),
        agentSecret: process.env.AGENT_SECRET || '',
      };
      await sendMessage(
        chatId,
        `*Server config* (v${cfg.version ?? '?'})\n` +
          `URL: \`${cfg.serverUrl || '(auto)'}\`\n` +
          `Secret: \`${cfg.agentSecret ? cfg.agentSecret.slice(0, 8) + '…' : '(not set)'}\`\n` +
          `Updated: ${cfg.updatedAt ?? 'never'}\n\n` +
          `Use /setserver and /setsecret to change.`
      );
      return res.status(200).json({ ok: true });
    }

    if (baseCmd === '/setserver') {
      const url = rest.trim().replace(/\/$/, '');
      if (!url) {
        await sendMessage(chatId, 'Usage: `/setserver https://your-app.example.com`');
        return res.status(200).json({ ok: true });
      }
      const current = (await ecGet('config')) ?? { version: 0 };
      await ecSet({
        config: {
          ...current,
          serverUrl: url,
          updatedAt: new Date().toISOString(),
          version: (current.version ?? 0) + 1,
        },
      });
      await sendMessage(chatId, `✅ Server URL updated:\n\`${url}\``);
      return res.status(200).json({ ok: true });
    }

    if (baseCmd === '/setsecret') {
      const secret = rest.trim() || crypto.randomBytes(32).toString('hex');
      const current = (await ecGet('config')) ?? { version: 0 };
      await ecSet({
        config: {
          ...current,
          agentSecret: secret,
          updatedAt: new Date().toISOString(),
          version: (current.version ?? 0) + 1,
        },
      });
      await sendMessage(chatId, `✅ Agent secret updated. Agents pick it up on their next config poll.`);
      return res.status(200).json({ ok: true });
    }

    if (baseCmd === '/release') {
      const rel = (await ecGet('release')) ?? {};
      if (!rel.version) {
        await sendMessage(chatId, 'No release published yet. Use /setrelease.');
        return res.status(200).json({ ok: true });
      }
      await sendMessage(
        chatId,
        `*Current release:* \`${rel.version}\`\n` +
          `🍎 arm64: \`${rel.arm64Url || '(not set)'}\`\n` +
          `🍎 amd64: \`${rel.amd64Url || '(not set)'}\`\n` +
          `🪟 win-amd64: \`${rel.winAmd64Url || '(not set)'}\`\n` +
          `🪟 win-arm64: \`${rel.winArm64Url || '(not set)'}\`\n` +
          `Published: ${rel.publishedAt ?? 'unknown'}`
      );
      return res.status(200).json({ ok: true });
    }

    if (baseCmd === '/setrelease') {
      const parts = rest.split(/\s+/).filter(Boolean);
      const [version, arm64Url, amd64Url, arm64Sha256, amd64Sha256] = parts;
      if (!version || !arm64Url) {
        await sendMessage(
          chatId,
          'Usage: `/setrelease <version> <arm64-url> [amd64-url] [arm64-sha256] [amd64-sha256]`'
        );
        return res.status(200).json({ ok: true });
      }
      await ecSet({
        release: {
          version,
          arm64Url,
          amd64Url: amd64Url ?? '',
          arm64Sha256: arm64Sha256 ?? '',
          amd64Sha256: amd64Sha256 ?? '',
          winAmd64Url: '',
          winArm64Url: '',
          winAmd64Sha256: '',
          winArm64Sha256: '',
          publishedAt: new Date().toISOString(),
        },
      });
      await sendMessage(chatId, `✅ Release published: \`${version}\`. Run /update to trigger agents now.`);
      return res.status(200).json({ ok: true });
    }

    if (baseCmd === '/status') {
      const devices = await getDevicesList();
      const lines = await Promise.all(
        devices.map(
          async (d) =>
            `${onlineStatus(d)} ${osBadge(d)} *${d.hostname}*: ${await getQueueCount(d.deviceId)} pending`
        )
      );
      await sendMessage(chatId, `*Queue status*\n${lines.join('\n') || 'No devices'}`);
      return res.status(200).json({ ok: true });
    }

    if (baseCmd === '/clear') {
      const devices = await getDevicesList();
      await clearQueues(devices.map((d) => d.deviceId));
      await sendMessage(chatId, '✅ All queues cleared.');
      return res.status(200).json({ ok: true });
    }

    // Standard shortcut or parameterized agent command
    const parsed = parseCommandInput(normalizedText, {
      allowRaw: false,
      serverUrl: inferOrigin(req),
      adminToken: process.env.ADMIN_TOKEN || '',
    });

    if (!parsed) {
      await sendMessage(chatId, `Unknown command \`${baseCmd}\`. Send /help for all commands.`);
      return res.status(200).json({ ok: true });
    }

    const devices = await getDevicesList();
    if (!devices.length) {
      await sendMessage(chatId, 'No devices registered yet.');
      return res.status(200).json({ ok: true });
    }

    const { matched, reason } = resolveTargetDevices(devices, parsed.target);
    if (!matched.length) {
      await sendMessage(chatId, reason || 'No matching devices found.');
      return res.status(200).json({ ok: true });
    }

    const runnable = matched
      .map((d) => ({ device: d, cmd: resolveCmdForDevice(parsed.cmdSpec, d) }))
      .filter((x) => Boolean(x.cmd));

    if (!runnable.length) {
      await sendMessage(chatId, `No matching devices support \`${parsed.label}\`.`);
      return res.status(200).json({ ok: true });
    }

    for (const { device, cmd } of runnable) {
      await enqueueCommand({
        deviceId: device.deviceId,
        hostname: device.hostname,
        os: device.os || 'darwin',
        cmd,
        label: parsed.label,
        type: parsed.type,
        chatId,
      });
    }

    if (runnable.length > 1) {
      await sendMessage(
        chatId,
        `📡 Queued \`${parsed.label}\` on *${runnable.length}* device(s)...`
      );
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    await sendMessage(chatId, `Error: ${err.message}`).catch(() => {});
    return res.status(200).json({ ok: true });
  }
}
