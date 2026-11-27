// pages/api/cli/result.js
// GET /api/cli/result?id=<jobId> – terminal CLI polls for command output
import { verifyAdminToken, popResult } from '../../../lib/queue';

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'method not allowed' });
  if (!verifyAdminToken(req)) return res.status(401).json({ error: 'unauthorized' });

  const { id } = req.query ?? {};
  if (!id) return res.status(400).json({ error: 'id required' });

  const result = await popResult(String(id));
  if (!result) return res.status(200).json({ done: false });

  return res.status(200).json({ done: true, ...result });
}
