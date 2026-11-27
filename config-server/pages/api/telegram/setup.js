// pages/api/telegram/setup.js
// GET|POST /api/telegram/setup?token=<ADMIN_TOKEN>[&url=...] – register Telegram webhook
import { verifyAdminToken } from '../../../lib/queue';
import { getToken, setWebhook, getWebhookInfo } from '../../../lib/telegram';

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
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'method not allowed' });
  }

  if (!verifyAdminToken(req)) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  if (!getToken()) {
    return res.status(400).json({
      error: 'TELEGRAM_TOKEN env var is not set on this server.',
      tip: 'Telegram is optional — you can use the terminal CLI (/api/cli) without Telegram.',
    });
  }

  const origin = inferOrigin(req);
  const webhookUrl = String(req.query?.url || req.body?.url || `${origin}/api/telegram`).trim();
  if (!webhookUrl.startsWith('https://')) {
    return res.status(400).json({
      error: 'Telegram webhooks require an HTTPS URL.',
      webhookUrl,
    });
  }

  const secretToken = process.env.TELEGRAM_WEBHOOK_SECRET || undefined;
  const setRes = await setWebhook(webhookUrl, secretToken);
  const infoRes = await getWebhookInfo();

  return res.status(setRes?.ok ? 200 : 502).json({
    ok: Boolean(setRes?.ok),
    webhookUrl,
    secretConfigured: Boolean(secretToken),
    telegram: setRes,
    info: infoRes?.result || null,
  });
}
