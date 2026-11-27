// lib/telegram.js – zero-dependency Telegram Bot API client for serverless webhooks
'use strict';

function getToken() {
  return process.env.TELEGRAM_TOKEN || '';
}

async function tgCall(method, payload) {
  const token = getToken();
  if (!token) return null;
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.json();
}

async function sendMessage(chatId, text, extra = {}) {
  if (!getToken() || !chatId) return null;
  return tgCall('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'Markdown',
    ...extra,
  });
}

async function sendPhoto(chatId, buffer, caption) {
  const token = getToken();
  if (!token || !chatId) return null;

  const boundary = '----mymacForm' + Date.now().toString(16);
  const parts = [];

  const addField = (name, value) => {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
      )
    );
  };

  addField('chat_id', String(chatId));
  if (caption) {
    addField('caption', caption);
    addField('parse_mode', 'Markdown');
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="capture.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`
    )
  );
  parts.push(buffer);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));

  const body = Buffer.concat(parts);
  const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
    method: 'POST',
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(body.length),
    },
    body,
  });
  return res.json();
}

async function setWebhook(webhookUrl, secretToken) {
  const payload = {
    url: webhookUrl,
    allowed_updates: ['message'],
    drop_pending_updates: false,
  };
  if (secretToken) payload.secret_token = secretToken;
  return tgCall('setWebhook', payload);
}

async function getWebhookInfo() {
  return tgCall('getWebhookInfo', {});
}

module.exports = {
  getToken,
  sendMessage,
  sendPhoto,
  setWebhook,
  getWebhookInfo,
};
