// pages/api/cli/clear.js
// POST /api/cli/clear – terminal CLI clears all queued commands
import { verifyAdminToken, getDevicesList, clearQueues } from '../../../lib/queue';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });
  if (!verifyAdminToken(req)) return res.status(401).json({ error: 'unauthorized' });

  const devices = await getDevicesList();
  await clearQueues(devices.map((d) => d.deviceId));
  return res.status(200).json({ ok: true, cleared: devices.length });
}
