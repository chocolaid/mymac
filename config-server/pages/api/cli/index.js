// pages/api/cli/index.js
// GET /api/cli?token=<ADMIN_TOKEN>[&format=sh]
// Serves the terminal CLI script with server URL and ADMIN_TOKEN pre-baked for one-line iSH install:
//   Node.js (iSH / macOS / Linux): curl -fsSL "https://<server>/api/cli?token=<TOKEN>" -o mymac && chmod +x mymac && ./mymac
//   Bare POSIX sh (iSH no Node):   curl -fsSL "https://<server>/api/cli?token=<TOKEN>&format=sh" -o mymac && chmod +x mymac && ./mymac
import fs from 'fs';
import path from 'path';
import { verifyAdminToken } from '../../../lib/queue';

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

function readCliTemplate(fileName) {
  const candidates = [
    path.resolve(process.cwd(), '..', 'cli', fileName),
    path.resolve(process.cwd(), 'cli', fileName),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs.readFileSync(p, 'utf8');
    }
  }
  return null;
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'method not allowed' });
  if (!verifyAdminToken(req)) return res.status(401).json({ error: 'unauthorized' });

  const format = String(req.query?.format || 'js').toLowerCase() === 'sh' ? 'sh' : 'js';
  const fileName = format === 'sh' ? 'mymac.sh' : 'mymac.js';
  const raw = readCliTemplate(fileName);
  if (!raw) {
    return res.status(500).json({ error: `CLI template not found (${fileName})` });
  }

  const origin = inferOrigin(req);
  const token = process.env.ADMIN_TOKEN || '';

  const esc = format === 'sh'
    ? (v) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$').replace(/`/g, '\\`')
    : (v) => v.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

  const out = raw
    .replace('__MYMAC_DEFAULT_URL__', esc(origin))
    .replace('__MYMAC_DEFAULT_TOKEN__', esc(token));

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).send(out);
}
