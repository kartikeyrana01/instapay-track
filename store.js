// MongoDB storage for InstaPay Track.
//
// Collections (database "instapay" from MONGODB_URI):
//   config   - one document { _id: 'main', managerEmail, billing }
//   users    - team members who have logged in (name, role, lastLogin)
//   creators - creator sheet (POC, channel link, payout, UPI...)
//   reels    - reels and their payment status
//   files    - uploaded QR code images (binary)
//
// Each document keeps its own `id` field (e.g. "creator_ab12cd34"), so the rest
// of the app works with the same objects as before. Mongo's `_id` is hidden.

const { MongoClient, Binary } = require('mongodb');

const DEFAULT_MANAGER_EMAIL = 'harsh.gupta@houseofedtech.in';
const NO_ID = { projection: { _id: 0 } };

// Reuse one connection across requests and warm serverless invocations.
let clientPromise = global.__instapayMongo;

function getDb() {
  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI is not set. Add it to .env.local (local) or the Vercel environment variables.');
  }
  if (!clientPromise) {
    const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
    clientPromise = global.__instapayMongo = client.connect().then(async (c) => {
      const db = c.db();
      await Promise.all([
        db.collection('users').createIndex({ email: 1 }, { unique: true }),
        db.collection('creators').createIndex({ id: 1 }, { unique: true }),
        db.collection('creators').createIndex({ instaHandle: 1 }, { unique: true }),
        db.collection('reels').createIndex({ id: 1 }, { unique: true }),
        db.collection('reels').createIndex({ creatorId: 1 })
      ]);
      return c;
    }).catch((err) => {
      clientPromise = global.__instapayMongo = null; // retry on the next request
      throw err;
    });
  }
  return clientPromise.then(c => c.db());
}

const col = async (name) => (await getDb()).collection(name);

// ---------- Whole-state read (data is small; keeps route logic simple) ----------
async function loadAll() {
  const db = await getDb();
  const [config, users, creators, reels] = await Promise.all([
    db.collection('config').findOne({ _id: 'main' }),
    db.collection('users').find({}, NO_ID).toArray(),
    db.collection('creators').find({}, NO_ID).toArray(),
    db.collection('reels').find({}, NO_ID).toArray()
  ]);
  return {
    config: {
      managerEmail: (config && config.managerEmail) || DEFAULT_MANAGER_EMAIL,
      billing: (config && config.billing) || null // "Bill To" details printed on invoices
    },
    users,
    creators,
    reels
  };
}

// ---------- Config ----------
async function setManagerEmail(email) {
  await (await col('config')).updateOne({ _id: 'main' }, { $set: { managerEmail: email } }, { upsert: true });
  const users = await col('users');
  await users.updateMany({}, { $set: { role: 'outreach' } });
  await users.updateOne({ email }, { $set: { role: 'manager' } });
}

async function setBilling(billing) {
  await (await col('config')).updateOne({ _id: 'main' }, { $set: { billing } }, { upsert: true });
}

// ---------- Users ----------
async function upsertUser(user) {
  const { email, ...rest } = user;
  await (await col('users')).updateOne({ email }, { $set: rest, $setOnInsert: { email } }, { upsert: true });
}

// ---------- Creators ----------
async function findCreator(filter) {
  return (await col('creators')).findOne(filter, NO_ID);
}

async function insertCreator(creator) {
  await (await col('creators')).insertOne({ ...creator });
}

async function saveCreator(creator) {
  await (await col('creators')).replaceOne({ id: creator.id }, { ...creator });
}

async function deleteCreatorAndReels(id) {
  await (await col('creators')).deleteOne({ id });
  await (await col('reels')).deleteMany({ creatorId: id });
}

// ---------- Reels ----------
async function findReel(id) {
  return (await col('reels')).findOne({ id }, NO_ID);
}

async function countReels(creatorId) {
  return (await col('reels')).countDocuments({ creatorId });
}

async function insertReel(reel) {
  await (await col('reels')).insertOne({ ...reel });
}

async function saveReel(reel) {
  await (await col('reels')).replaceOne({ id: reel.id }, { ...reel });
}

async function deleteReel(id) {
  const result = await (await col('reels')).deleteOne({ id });
  return result.deletedCount > 0;
}

// ---------- Uploaded QR images ----------
async function saveFile(name, contentType, buffer) {
  await (await col('files')).insertOne({ _id: name, contentType, data: new Binary(buffer), createdAt: new Date() });
}

async function getFile(name) {
  return (await col('files')).findOne({ _id: name });
}

module.exports = {
  DEFAULT_MANAGER_EMAIL,
  getDb,
  loadAll,
  setManagerEmail,
  setBilling,
  upsertUser,
  findCreator,
  insertCreator,
  saveCreator,
  deleteCreatorAndReels,
  findReel,
  countReels,
  insertReel,
  saveReel,
  deleteReel,
  saveFile,
  getFile
};
