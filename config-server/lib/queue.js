// lib/queue.js – serverless-safe command queue, pending metadata, and result store
// Backed by lib/db.js (Firebase Firestore or globalThis in-memory fallback).
'use strict';

const crypto = require('crypto');
const { ecGet, ecSet, ecDel } = require('./db');

function timingSafeStrEq(a, b) {
  if (!a || !b) return false;
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

async function verifyAgentSecret(req) {
  const provided = req.headers['x-agent-secret'];
  if (!provided) return false;
  const cfg = await ecGet('config');
  const expected = cfg?.agentSecret || process.env.AGENT_SECRET;
  return timingSafeStrEq(provided, expected);
}

function verifyAdminToken(req) {
  const expected = process.env.ADMIN_TOKEN;
  const provided = req.headers['x-admin-token'] || req.query?.token;
  return Boolean(expected && timingSafeStrEq(provided, expected));
}

async function getDevicesList() {
  const store = (await ecGet('devices')) ?? {};
  return Object.values(store).sort((a, b) => new Date(b.lastSeen) - new Date(a.lastSeen));
}

async function resolveDevice(query) {
  const devices = await getDevicesList();
  const q = String(query || '').toLowerCase();
  return devices.find(
    (d) => d.deviceId.toLowerCase().startsWith(q) || d.hostname.toLowerCase().startsWith(q)
  );
}

function queueKey(deviceId) {
  return `queue_${deviceId}`;
}

function pendingKey(id) {
  return `pending_${id}`;
}

function resultKey(id) {
  return `result_${id}`;
}

async function enqueueCommand({ deviceId, hostname, os, cmd, label, type, chatId }) {
  const id = crypto.randomUUID();
  const qKey = queueKey(deviceId);
  const current = (await ecGet(qKey)) ?? [];
  current.push({ id, cmd, requestedAt: Date.now() });
  await ecSet({
    [qKey]: current,
    [pendingKey(id)]: {
      id,
      deviceId,
      hostname: hostname || deviceId,
      os: os || 'darwin',
      label: label || cmd,
      type: type || 'text',
      chatId: chatId ? String(chatId) : null,
      requestedAt: Date.now(),
    },
  });
  return id;
}

async function popCommand(deviceId) {
  const qKey = queueKey(deviceId);
  const current = (await ecGet(qKey)) ?? [];
  if (!current.length) return null;
  const next = current.shift();
  await ecSet({ [qKey]: current });
  return next;
}

async function saveResult({ id, deviceId, hostname, output, exitCode }) {
  const pKey = pendingKey(id);
  const pending = await ecGet(pKey);
  if (pending) {
    await ecDel(pKey).catch(() => {});
  }
  const record = {
    id,
    deviceId: deviceId || pending?.deviceId || '',
    hostname: hostname || pending?.hostname || 'device',
    output: String(output ?? ''),
    exitCode: Number(exitCode ?? -1),
    type: pending?.type || 'text',
    label: pending?.label || '',
    finishedAt: Date.now(),
  };
  await ecSet({ [resultKey(id)]: record });
  return { record, pending };
}

async function popResult(id) {
  const rKey = resultKey(id);
  const res = await ecGet(rKey);
  if (!res) return null;
  await ecDel(rKey).catch(() => {});
  return res;
}

async function getQueueCount(deviceId) {
  const q = (await ecGet(queueKey(deviceId))) ?? [];
  return q.length;
}

async function clearQueues(deviceIds) {
  if (!deviceIds || !deviceIds.length) return;
  const updates = {};
  for (const id of deviceIds) {
    updates[queueKey(id)] = [];
  }
  await ecSet(updates);
}

module.exports = {
  verifyAgentSecret,
  verifyAdminToken,
  getDevicesList,
  resolveDevice,
  enqueueCommand,
  popCommand,
  saveResult,
  popResult,
  getQueueCount,
  clearQueues,
};
