const crypto = require('crypto');

const STORAGE_PREFIX = 'storage://';

function getConfig(bucketName = process.env.SUPABASE_STORAGE_BUCKET || 'item-photos') {
  const url = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  const bucket = bucketName;
  return url && key ? { url, key, bucket } : null;
}

function getConversationConfig() {
  return getConfig(process.env.SUPABASE_CONVERSATION_STORAGE_BUCKET || 'private-conversations');
}

function isConfigured() {
  return Boolean(getConfig());
}

function objectKey(photo) {
  return typeof photo === 'string' && photo.startsWith(STORAGE_PREFIX) ? photo.slice(STORAGE_PREFIX.length) : null;
}

function storageUrl(config, key) {
  return `${config.url}/storage/v1/object/${encodeURIComponent(config.bucket)}/${key
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`;
}

async function uploadImage(file) {
  const config = getConfig();
  if (!config) throw new Error('Supabase Storage is not configured. Set SUPABASE_URL and SUPABASE_SECRET_KEY.');

  const key = `items/${crypto.randomUUID()}.${file.originalname?.split('.').pop()?.toLowerCase() || 'bin'}`;
  const response = await fetch(storageUrl(config, key), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.key}`,
      apikey: config.key,
      'Content-Type': file.mimetype,
      'x-upsert': 'false',
    },
    body: file.buffer,
  });
  if (!response.ok) throw new Error(`Supabase Storage upload failed (${response.status}).`);
  return `${STORAGE_PREFIX}${key}`;
}

async function uploadConversationImage(file, conversationId) {
  const config = getConversationConfig();
  if (!config) throw new Error('Supabase Storage is not configured. Set SUPABASE_URL and SUPABASE_SECRET_KEY.');

  const extension = file.mimetype === 'image/jpeg' ? 'jpg' : file.mimetype.split('/')[1];
  const key = `conversations/${conversationId}/${crypto.randomUUID()}.${extension}`;
  const response = await fetch(storageUrl(config, key), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.key}`,
      apikey: config.key,
      'Content-Type': file.mimetype,
      'x-upsert': 'false',
    },
    body: file.buffer,
  });
  if (!response.ok) throw new Error(`Supabase Storage upload failed (${response.status}).`);
  return `${STORAGE_PREFIX}${key}`;
}

async function downloadImage(photo) {
  const config = getConfig();
  const key = objectKey(photo);
  if (!config || !key) return null;
  const response = await fetch(storageUrl(config, key), {
    headers: { Authorization: `Bearer ${config.key}`, apikey: config.key },
  });
  if (!response.ok) return null;
  return response;
}

async function downloadConversationImage(photo) {
  const config = getConversationConfig();
  const key = objectKey(photo);
  if (!config || !key || !key.startsWith('conversations/')) {
    throw new Error('Invalid conversation photo reference.');
  }
  const response = await fetch(storageUrl(config, key), {
    headers: { Authorization: `Bearer ${config.key}`, apikey: config.key },
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Supabase Storage download failed (${response.status}).`);
  return response;
}

async function deleteImage(photo) {
  const config = getConfig();
  const key = objectKey(photo);
  if (!config || !key) return;
  await fetch(storageUrl(config, key), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${config.key}`, apikey: config.key },
  });
}

async function deleteConversationImage(photo) {
  const config = getConversationConfig();
  const key = objectKey(photo);
  if (!config || !key || !key.startsWith('conversations/')) {
    throw new Error('Invalid conversation photo reference.');
  }
  const response = await fetch(storageUrl(config, key), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${config.key}`, apikey: config.key },
  });
  if (!response.ok && response.status !== 404) {
    throw new Error(`Supabase Storage delete failed (${response.status}).`);
  }
}

module.exports = {
  isConfigured,
  objectKey,
  uploadImage,
  uploadConversationImage,
  downloadImage,
  downloadConversationImage,
  deleteImage,
  deleteConversationImage,
};
