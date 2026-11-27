// pages/api/cli/enqueue.js
// POST /api/cli/enqueue – terminal CLI submits a command or shortcut to matched devices
import { verifyAdminToken, getDevicesList, enqueueCommand } from '../../../lib/queue';
import {
  parseCommandInput,
  resolveCmdForDevice,
  resolveTargetDevices,
} from '../../../lib/commands';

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

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });
  if (!verifyAdminToken(req)) return res.status(401).json({ error: 'unauthorized' });

  const { text, target } = req.body ?? {};
  if (!text || !String(text).trim()) {
    return res.status(400).json({ error: 'text required' });
  }

  const parsed = parseCommandInput(text, {
    allowRaw: true,
    defaultTarget: target || null,
    serverUrl: inferOrigin(req),
    adminToken: process.env.ADMIN_TOKEN || '',
  });

  if (!parsed) {
    return res.status(400).json({ error: 'Invalid or unrecognized command syntax' });
  }

  const devices = await getDevicesList();
  if (!devices.length) {
    return res.status(404).json({ error: 'No devices registered yet' });
  }

  const { matched, reason } = resolveTargetDevices(devices, parsed.target);
  if (!matched.length) {
    return res.status(404).json({ error: reason || 'No matching devices found' });
  }

  const jobs = [];
  const skipped = [];

  for (const d of matched) {
    const cmd = resolveCmdForDevice(parsed.cmdSpec, d);
    if (!cmd) {
      skipped.push({ deviceId: d.deviceId, hostname: d.hostname, os: d.os || 'darwin' });
      continue;
    }
    const id = await enqueueCommand({
      deviceId: d.deviceId,
      hostname: d.hostname,
      os: d.os || 'darwin',
      cmd,
      label: parsed.label,
      type: parsed.type,
      chatId: null,
    });
    jobs.push({
      id,
      deviceId: d.deviceId,
      hostname: d.hostname,
      os: d.os || 'darwin',
      type: parsed.type,
      label: parsed.label,
    });
  }

  return res.status(200).json({
    ok: true,
    label: parsed.label,
    jobs,
    skipped,
  });
}
