const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const supabaseStorage = require('./supabaseStorage');

const PRIVATE_PHOTOS_DIR = path.resolve(
  process.env.DATA_DIR || path.join(__dirname, '..', 'data'),
  'conversation-photos'
);
const LOCAL_PREFIX = 'conversation-photo://';
const IMAGE_EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

async function save(file, conversationId) {
  if (supabaseStorage.isConfigured()) {
    return supabaseStorage.uploadConversationImage(file, conversationId);
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Supabase Storage is not configured. Set SUPABASE_URL and SUPABASE_SECRET_KEY.');
  }

  const filename = `${crypto.randomUUID()}.${IMAGE_EXTENSIONS[file.mimetype]}`;
  await fs.promises.mkdir(PRIVATE_PHOTOS_DIR, { recursive: true });
  await fs.promises.writeFile(path.join(PRIVATE_PHOTOS_DIR, filename), file.buffer, { flag: 'wx' });
  return `${LOCAL_PREFIX}${filename}`;
}

async function read(location) {
  if (supabaseStorage.objectKey(location)) {
    const response = await supabaseStorage.downloadConversationImage(location);
    if (!response) return null;
    return Buffer.from(await response.arrayBuffer());
  }
  if (typeof location !== 'string' || !location.startsWith(LOCAL_PREFIX)) return null;

  const filename = location.slice(LOCAL_PREFIX.length);
  if (!/^[a-f0-9-]{36}\.(jpg|png|gif|webp)$/.test(filename)) return null;
  try {
    return await fs.promises.readFile(path.join(PRIVATE_PHOTOS_DIR, filename));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function remove(location) {
  if (supabaseStorage.objectKey(location)) {
    await supabaseStorage.deleteConversationImage(location);
    return;
  }
  if (typeof location !== 'string' || !location.startsWith(LOCAL_PREFIX)) return;

  const filename = location.slice(LOCAL_PREFIX.length);
  if (!/^[a-f0-9-]{36}\.(jpg|png|gif|webp)$/.test(filename)) {
    throw new Error('Invalid private conversation photo reference.');
  }
  await fs.promises.rm(path.join(PRIVATE_PHOTOS_DIR, filename), { force: true });
}

async function removeFromMessages(messages) {
  const photos = (Array.isArray(messages) ? messages : []).filter((message) => message.photo?.location);
  for (const message of photos) await remove(message.photo.location);
  photos.forEach((message) => delete message.photo);
}

async function removeFromConversation(conversation) {
  if (conversation) await removeFromMessages(conversation.messages);
}

async function removeFromItem(item) {
  for (const notification of Array.isArray(item?.notifications) ? item.notifications : []) {
    await removeFromConversation(notification.conversation);
  }
}

module.exports = {
  IMAGE_EXTENSIONS,
  save,
  read,
  remove,
  removeFromMessages,
  removeFromConversation,
  removeFromItem,
};
