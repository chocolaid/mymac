// pages/api/result.js
// POST /api/result – agent uploads command result (and triggers Telegram reply if queued via webhook)
import { verifyAgentSecret, saveResult, popResult } from '../../lib/queue';
import { sendMessage, sendPhoto } from '../../lib/telegram';

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '25mb',
    },
  },
};

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method not allowed' });

  const authorized = await verifyAgentSecret(req);
  if (!authorized) return res.status(401).json({ error: 'unauthorized' });

  const { id, deviceId, hostname, output, exitCode } = req.body ?? {};
  if (!id) return res.status(400).json({ error: 'id required' });

  const { record, pending } = await saveResult({ id, deviceId, hostname, output, exitCode });

  // Event-driven Telegram delivery (no VPS / setTimeout polling needed)
  if (pending?.chatId) {
    try {
      if (
        record.type === 'screenshot' &&
        record.exitCode === 0 &&
        record.output.trim().length > 0
      ) {
        const b64 = record.output.replace(/\s/g, '');
        const buf = Buffer.from(b64, 'base64');
        const tgRes = await sendPhoto(pending.chatId, buf, `📸 *${record.hostname}*`);
        if (tgRes && tgRes.ok === false) {
          await sendMessage(
            pending.chatId,
            `📋 *${record.hostname}* — screenshot send failed: ${tgRes.description || 'unknown error'}`
          );
        }
      } else {
        const text =
          record.output.length > 3500
            ? record.output.slice(0, 3500) + '\n…(truncated)'
            : record.output || '(no output)';
        await sendMessage(
          pending.chatId,
          `📋 *${record.hostname}* (exit ${record.exitCode})\n\`\`\`\n${text}\n\`\`\``
        );
      }
    } catch (err) {
      await sendMessage(
        pending.chatId,
        `📋 *${record.hostname}* — delivery error: ${err.message}`
      ).catch(() => {});
    } finally {
      // Telegram already received this result; no CLI consumer is waiting on it.
      await popResult(id).catch(() => {});
    }
  }

  return res.status(200).json({ ok: true });
}
