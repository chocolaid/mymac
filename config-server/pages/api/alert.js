// pages/api/alert.js
// POST /api/alert – agent pushes async alert notification
import { verifyAgentSecret } from '../../lib/queue';
import { sendMessage } from '../../lib/telegram';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });

  const authorized = await verifyAgentSecret(req);
  if (!authorized) return res.status(401).json({ error: 'unauthorized' });

  const { hostname, message } = req.body ?? {};
  if (!message) return res.status(400).json({ error: 'message required' });

  const chatId = process.env.ALLOWED_CHAT_ID;
  if (chatId) {
    await sendMessage(chatId, `🔔 *Alert from ${hostname ?? 'Device'}*\n${message}`).catch(() => {});
  }

  return res.status(200).json({ ok: true });
}
