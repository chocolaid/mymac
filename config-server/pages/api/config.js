// pages/api/config.js
// GET  – agents/CLI fetch current server config
// POST – bot/CLI updates the server config
import crypto from 'crypto';
import { ecGet, ecSet } from '../../lib/db';

const ADMIN_TOKEN = process.env.ADMIN_TOKEN;

function inferOrigin(req) {
  if (process.env.CONFIG_SERVER_URL) {
    return process.env.CONFIG_SERVER_URL.replace(/\/$/, '');
  }
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (!host) return '';
  const proto = req.headers['x-forwarded-proto'] || (host.startsWith('localhost') || host.startsWith('127.') ? 'http' : 'https');
  return `${proto}://${host}`;
}

export default async function handler(req, res) {
  const token = req.headers['x-admin-token'];
  if (!token || token !== ADMIN_TOKEN) return res.status(401).json({ error: 'unauthorized' });

  if (req.method === 'GET') {
    let cfg = await ecGet('config');
    let dirty = false;
    if (!cfg) {
      cfg = {
        serverUrl: inferOrigin(req),
        agentSecret: process.env.AGENT_SECRET || crypto.randomBytes(32).toString('hex'),
        updatedAt: new Date().toISOString(),
        version: 1,
      };
      dirty = true;
    } else {
      if (!cfg.serverUrl) {
        const origin = inferOrigin(req);
        if (origin) {
          cfg.serverUrl = origin;
          dirty = true;
        }
      }
      if (!cfg.agentSecret) {
        cfg.agentSecret = process.env.AGENT_SECRET || crypto.randomBytes(32).toString('hex');
        dirty = true;
      }
    }
    if (dirty) await ecSet({ config: cfg });
    return res.status(200).json(cfg);
  }

  if (req.method === 'POST') {
    const { serverUrl, agentSecret } = req.body ?? {};
    const current = (await ecGet('config')) ?? { version: 0 };
    const updated = {
      ...current,
      ...(serverUrl   !== undefined && { serverUrl }),
      ...(agentSecret !== undefined && { agentSecret }),
      updatedAt: new Date().toISOString(),
      version: (current.version ?? 0) + 1,
    };
    await ecSet({ config: updated });
    return res.status(200).json({ ok: true, config: updated });
  }

  return res.status(405).json({ error: 'method not allowed' });
}