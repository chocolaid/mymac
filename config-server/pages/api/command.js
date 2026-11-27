// pages/api/command.js
// GET /api/command?device=<deviceId> – agent polls for the next queued command
import { verifyAgentSecret, popCommand } from '../../lib/queue';

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'method not allowed' });

  const authorized = await verifyAgentSecret(req);
  if (!authorized) return res.status(401).json({ error: 'unauthorized' });

  const { device } = req.query ?? {};
  if (!device) return res.status(400).json({ error: 'device query param required' });

  const next = await popCommand(String(device));
  if (!next) return res.status(204).end();

  return res.status(200).json({ id: next.id, cmd: next.cmd });
}
