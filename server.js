const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const auth = require('./auth');

// Local runs read MONGODB_URI from .env.local (Vercel sets it as an env var).
try { process.loadEnvFile(path.join(__dirname, '.env.local')); } catch { /* no local env file */ }

const store = require('./store');

const app = express();
const PORT = process.env.PORT || 3000;

// Async route wrapper: database errors become a clean 500 instead of crashing.
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// QR uploads are kept in memory, then stored in MongoDB (survives Vercel restarts).
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed for QR codes!'), false);
    }
  }
});

// Save an uploaded QR image and return its URL (or null when no file was sent).
async function saveUploadedQr(file) {
  if (!file) return null;
  const ext = (path.extname(file.originalname || '').toLowerCase().replace(/[^.a-z0-9]/g, '')) || '.png';
  const name = 'qr-' + Date.now() + '-' + crypto.randomBytes(6).toString('hex') + ext;
  await store.saveFile(name, file.mimetype, file.buffer);
  return `/uploads/${name}`;
}

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// LOGIN GATE: dashboard + team APIs need a team login. Creator portal stays open.
app.use(auth.requireTeamLogin);

app.use(express.static(path.join(__dirname, 'public')));
// Uploaded QR images, served from MongoDB
app.get('/uploads/:name', ah(async (req, res) => {
  const file = await store.getFile(req.params.name);
  if (!file) return res.status(404).send('Not found');
  res.setHeader('Content-Type', file.contentType || 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.send(Buffer.from(file.data.buffer));
}));

// Direct friendly route for Creator Portal
app.get('/creator', ah(async (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'creator.html'));
}));

// Login page (already logged in -> straight to dashboard)
app.get('/login', ah(async (req, res) => {
  if (req.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
}));

// Helper to format clean display name from email
function nameFromEmail(email) {
  if (!email) return 'Team Member';
  const localPart = email.split('@')[0];
  return localPart
    .replace(/[._-]+/g, ' ')
    .split(' ')
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

// Bank details for payouts. Empty fields are allowed (fill in later); filled ones are checked.
function readBankDetails(body, current = {}) {
  // Form field -> stored field. A field that is not sent keeps its current value.
  const fields = { bankAccountName: 'accountName', bankAccountNumber: 'accountNumber', bankIfsc: 'ifsc', bankName: 'bankName' };
  const bank = {};
  for (const [formKey, key] of Object.entries(fields)) {
    bank[key] = body[formKey] !== undefined ? String(body[formKey]).trim() : (current[key] || '');
  }
  bank.accountNumber = bank.accountNumber.replace(/\s+/g, '');
  bank.ifsc = bank.ifsc.toUpperCase();

  if (bank.accountNumber && !/^\d{9,18}$/.test(bank.accountNumber)) {
    return { error: 'Bank account number should be 9 to 18 digits.' };
  }
  if (bank.ifsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(bank.ifsc)) {
    return { error: 'IFSC code looks wrong. It should look like SBIN0001234.' };
  }
  return { bank };
}

// ---------- Duplicate creator protection ----------
// The same creator can be typed in many ways, so compare cleaned-up values.

// "@Rohit_Vlogs", "instagram.com/rohit_vlogs/?igsh=..." -> "rohit_vlogs"
function normalizeHandle(value) {
  let v = String(value || '').trim();
  const fromUrl = v.match(/instagram\.com\/([^/?#\s]+)/i);
  if (fromUrl) v = fromUrl[1];
  return v.replace(/^@+/, '').replace(/[/\s]+$/, '').toLowerCase();
}

// "+91 98765-43210", "09876543210", "9876543210" -> "9876543210"
function normalizePhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return digits;
}

// "https://www.youtube.com/@Name/" and "http://m.youtube.com/@name" -> "youtube.com/@name"
function normalizeChannel(value) {
  return String(value || '').trim().toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^(www\.|m\.)/, '')
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '');
}

// Returns a message if another creator already has this handle, phone or channel
function findDuplicateCreator(db, { handle, phone, channelLink }, excludeId = null) {
  const h = handle !== undefined ? normalizeHandle(handle) : '';
  const p = phone !== undefined ? normalizePhone(phone) : '';
  const ch = channelLink !== undefined ? normalizeChannel(channelLink) : '';

  for (const c of db.creators) {
    if (c.id === excludeId) continue;
    let field = null;
    if (h && normalizeHandle(c.instaHandle) === h) field = 'Instagram handle';
    else if (p.length >= 7 && normalizePhone(c.phone) === p) field = 'mobile number';
    else if (ch && normalizeChannel(c.channelLink) === ch) field = 'channel link';
    if (field) {
      const poc = c.reachedOutBy ? c.reachedOutBy.name : 'someone in the team';
      return `This creator is already in the sheet: @${c.instaHandle} has the same ${field}. POC: ${poc}. Duplicates are not allowed.`;
    }
  }
  return null;
}

function getManagerEmail(db) {
  return ((db.config && db.config.managerEmail) || '').trim().toLowerCase();
}

// The logged-in team member, taken from the session (never from the request body).
function teamUser(req, db) {
  const email = req.user.email;
  const saved = db.users.find(u => (u.email || '').toLowerCase() === email);
  const name = req.user.name || (saved && saved.name) || nameFromEmail(email);
  const isManager = email === getManagerEmail(db);
  return { email, name, role: isManager ? 'manager' : 'outreach', isManager };
}

// ==========================================
// 1. CONFIG & AUTH / USER LOGIN API
// ==========================================

// Get Current App Config (Manager Email)
app.get('/api/config', ah(async (req, res) => {
  const db = await store.loadAll();
  res.json({
    success: true,
    managerEmail: db.config.managerEmail
  });
}));

// Update / Set Manager Email
app.post('/api/config/manager-email', ah(async (req, res) => {
  const { managerEmail } = req.body;
  if (!managerEmail || !managerEmail.trim()) {
    return res.status(400).json({ success: false, message: 'Manager email is required.' });
  }

  const cleanManagerEmail = managerEmail.trim().toLowerCase();
  const db = await store.loadAll();

  if (!teamUser(req, db).isManager) {
    return res.status(403).json({ success: false, message: 'Only the current Manager can change the Manager email.' });
  }
  if (!auth.findLogin(cleanManagerEmail)) {
    return res.status(400).json({ success: false, message: `${cleanManagerEmail} has no login yet. Add that member first.` });
  }

  await store.setManagerEmail(cleanManagerEmail);
  res.json({
    success: true,
    message: `Designated Manager email set to: ${cleanManagerEmail}`,
    managerEmail: cleanManagerEmail
  });
}));

// Login with email + personal password
app.post('/api/auth/login', ah(async (req, res) => {
  const { email, password } = req.body;
  const cleanEmail = (email || '').trim().toLowerCase();
  if (!cleanEmail || !password) {
    return res.status(400).json({ success: false, message: 'Please enter both email and password.' });
  }

  const lockKey = `${req.ip}|${cleanEmail}`;
  if (auth.isLockedOut(lockKey)) {
    return res.status(429).json({ success: false, message: 'Too many failed attempts. Try again in 15 minutes.' });
  }

  if (!auth.getLogins().users.length) {
    return res.status(503).json({ success: false, message: 'No team logins are set up yet. Run "node manage-users.js add" on the server.' });
  }

  const login = auth.findLogin(cleanEmail);
  if (!auth.verifyPassword(password, login && login.hash) || !login) {
    auth.recordFailure(lockKey);
    return res.status(401).json({ success: false, message: 'Incorrect email or password.' });
  }
  auth.clearFailures(lockKey);

  const db = await store.loadAll();
  const isManager = cleanEmail === getManagerEmail(db);
  const name = login.name || nameFromEmail(cleanEmail);
  await store.upsertUser({
    email: cleanEmail,
    name,
    role: isManager ? 'manager' : 'outreach',
    lastLogin: new Date().toISOString()
  });

  auth.setSessionCookie(req, res, cleanEmail);
  res.json({ success: true });
}));

app.post('/api/auth/logout', ah(async (req, res) => {
  auth.clearSessionCookie(res);
  res.json({ success: true });
}));

// Who is logged in (used by the dashboard on load)
app.get('/api/auth/me', ah(async (req, res) => {
  const db = await store.loadAll();
  const user = teamUser(req, db);
  res.json({ success: true, user, managerEmail: getManagerEmail(db) });
}));

app.get('/api/users', ah(async (req, res) => {
  const db = await store.loadAll();
  res.json({ success: true, data: db.users });
}));

// ==========================================
// 2. STATS API
// ==========================================
app.get('/api/stats', ah(async (req, res) => {
  const db = await store.loadAll();
  const reels = db.reels;
  const pendingReels = reels.filter(r => r.status === 'pending');
  const paidReels = reels.filter(r => r.status === 'paid');

  const pendingAmount = pendingReels.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  const paidAmount = paidReels.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);

  res.json({
    success: true,
    stats: {
      totalCreators: db.creators.length,
      totalReels: reels.length,
      pendingCount: pendingReels.length,
      pendingAmount,
      paidCount: paidReels.length,
      paidAmount,
      totalVolume: pendingAmount + paidAmount
    }
  });
}));

// ==========================================
// 3. CREATORS API (Fast Entry: Insta Handle + Phone)
// ==========================================

// Get all creators
app.get('/api/creators', ah(async (req, res) => {
  const db = await store.loadAll();
  const search = (req.query.search || '').trim().toLowerCase();

  let creators = db.creators.map(creator => {
    const creatorReels = db.reels.filter(r => r.creatorId === creator.id);
    const pendingReels = creatorReels.filter(r => r.status === 'pending');
    const paidReels = creatorReels.filter(r => r.status === 'paid');

    const pendingAmount = pendingReels.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
    const paidAmount = paidReels.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);

    return {
      ...creator,
      totalReels: creatorReels.length,
      pendingReelsCount: pendingReels.length,
      pendingAmount,
      paidReelsCount: paidReels.length,
      paidAmount
    };
  });

  if (search) {
    creators = creators.filter(c => 
      (c.instaHandle && c.instaHandle.toLowerCase().includes(search)) ||
      (c.phone && c.phone.toLowerCase().includes(search)) ||
      (c.reachedOutBy && c.reachedOutBy.name && c.reachedOutBy.name.toLowerCase().includes(search)) ||
      (c.reachedOutBy && c.reachedOutBy.email && c.reachedOutBy.email.toLowerCase().includes(search)) ||
      (c.upiId && c.upiId.toLowerCase().includes(search)) ||
      (c.notes && c.notes.toLowerCase().includes(search))
    );
  }

  // Sort: Pending reels first, then newest
  creators.sort((a, b) => {
    if (a.pendingReelsCount > 0 && b.pendingReelsCount === 0) return -1;
    if (a.pendingReelsCount === 0 && b.pendingReelsCount > 0) return 1;
    return new Date(b.createdAt) - new Date(a.createdAt);
  });

  res.json({ success: true, count: creators.length, data: creators });
}));

// Add Creator: handle, phone, channel link, per video payout. The adder becomes the fixed POC.
app.post('/api/creators', ah(async (req, res) => {
  try {
    const { instaHandle, phone, channelLink, perVideoPayout } = req.body;

    if (!instaHandle || !instaHandle.trim()) {
      return res.status(400).json({ success: false, message: 'Instagram Handle is required.' });
    }

    if (!phone || !phone.trim()) {
      return res.status(400).json({ success: false, message: 'Mobile number is required.' });
    }

    const cleanChannelLink = (channelLink || '').trim();
    if (!/^https?:\/\/\S+\.\S+/i.test(cleanChannelLink)) {
      return res.status(400).json({ success: false, message: 'A valid channel link (starting with https://) is required.' });
    }

    const payout = parseFloat(perVideoPayout);
    if (!(payout > 0)) {
      return res.status(400).json({ success: false, message: 'Per video payout must be more than 0.' });
    }

    const cleanHandle = normalizeHandle(instaHandle);
    if (!/^[a-z0-9._]{1,30}$/.test(cleanHandle)) {
      return res.status(400).json({ success: false, message: 'Instagram handle can only have letters, numbers, dots and underscores (max 30).' });
    }
    if (normalizePhone(phone).length < 7) {
      return res.status(400).json({ success: false, message: 'Please enter a valid mobile number.' });
    }

    const db = await store.loadAll();

    // Same handle, same mobile number or same channel = same creator
    const duplicate = findDuplicateCreator(db, { handle: cleanHandle, phone, channelLink: cleanChannelLink });
    if (duplicate) {
      return res.status(409).json({ success: false, message: duplicate });
    }

    const me = teamUser(req, db);
    const reachedByObj = {
      email: me.email,
      name: me.name,
      date: new Date().toISOString()
    };

    const newCreator = {
      id: 'creator_' + crypto.randomUUID().slice(0, 8),
      instaHandle: cleanHandle,
      phone: phone.trim(),
      reachedOutBy: reachedByObj, // Automatically stamps logged in team member!
      channelLink: cleanChannelLink,
      fixedRatePerReel: payout, // per video payout
      contractAmount: null,     // filled in later
      upiId: '',
      qrCodeUrl: null,
      notes: '',
      createdAt: new Date().toISOString()
    };

    try {
      await store.insertCreator(newCreator);
    } catch (err) {
      // Two people added the same handle at the same moment: the database keeps only one
      if (err && err.code === 11000) {
        return res.status(409).json({ success: false, message: `Creator @${cleanHandle} was just added by someone else. Duplicates are not allowed.` });
      }
      throw err;
    }

    res.status(201).json({
      success: true,
      message: `Creator @${cleanHandle} added. POC: ${reachedByObj.name}`,
      data: newCreator
    });
  } catch (err) {
    console.error('Error adding creator:', err);
    res.status(500).json({ success: false, message: 'Failed to add creator.' });
  }
}));

// Update Deal Info (Fixed rate, UPI, QR, Phone)
app.patch('/api/creators/:id/deal', upload.single('qrImage'), ah(async (req, res) => {
  const { id } = req.params;
  const { fixedRatePerReel, upiId, phone, notes, channelLink, contractAmount, contractVideos, contractNotes } = req.body;

  const db = await store.loadAll();
  const creator = db.creators.find(c => c.id === id);

  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator not found.' });
  }

  // Changing phone or channel must not make this creator a copy of another one
  const duplicate = findDuplicateCreator(db, {
    phone: phone !== undefined && phone.trim() && normalizePhone(phone) !== normalizePhone(creator.phone) ? phone : undefined,
    channelLink: channelLink !== undefined && channelLink.trim() && normalizeChannel(channelLink) !== normalizeChannel(creator.channelLink) ? channelLink : undefined
  }, creator.id);
  if (duplicate) return res.status(409).json({ success: false, message: duplicate });

  if (fixedRatePerReel !== undefined) creator.fixedRatePerReel = parseFloat(fixedRatePerReel) || 0;
  if (upiId !== undefined) creator.upiId = upiId.trim();
  const bankResult = readBankDetails(req.body, creator.bank || {});
  if (bankResult.error) return res.status(400).json({ success: false, message: bankResult.error });
  creator.bank = bankResult.bank;
  if (channelLink !== undefined && channelLink.trim()) creator.channelLink = channelLink.trim();
  // Contract: total amount, number of videos and terms. Who gave it and when is recorded.
  const before = JSON.stringify([creator.contractAmount ?? null, creator.contractVideos ?? null, creator.contractNotes || '']);
  if (contractAmount !== undefined) creator.contractAmount = contractAmount === '' ? null : (parseFloat(contractAmount) || 0);
  if (contractVideos !== undefined) creator.contractVideos = contractVideos === '' ? null : (parseInt(contractVideos, 10) || 0);
  if (contractNotes !== undefined) creator.contractNotes = String(contractNotes).trim();
  if (JSON.stringify([creator.contractAmount ?? null, creator.contractVideos ?? null, creator.contractNotes || '']) !== before) {
    creator.contractSetBy = teamUser(req, db).name;
    creator.contractSetAt = new Date().toISOString();
  }
  if (phone !== undefined) creator.phone = phone.trim();
  if (notes !== undefined) creator.notes = notes.trim();

  const qrUrl = await saveUploadedQr(req.file);
  if (qrUrl) creator.qrCodeUrl = qrUrl;

  await store.saveCreator(creator);
  res.json({ success: true, message: 'Deal details updated successfully!', data: creator });
}));

// Delete creator
app.delete('/api/creators/:id', ah(async (req, res) => {
  const { id } = req.params;
  const db = await store.loadAll();
  const creatorIndex = db.creators.findIndex(c => c.id === id);

  if (creatorIndex === -1) {
    return res.status(404).json({ success: false, message: 'Creator not found.' });
  }

  await store.deleteCreatorAndReels(id);
  res.json({ success: true, message: 'Creator and all reels removed.' });
}));

// ==========================================
// 4. REELS API (Multiple Reels + Update Views Anytime)
// ==========================================

// Get all reels
app.get('/api/reels', ah(async (req, res) => {
  const db = await store.loadAll();
  const { status, creatorId, search } = req.query;

  let reels = db.reels.map(reel => {
    const creator = db.creators.find(c => c.id === reel.creatorId) || {};
    return {
      ...reel,
      phone: creator.phone || '',
      reachedOutBy: creator.reachedOutBy || { name: reel.addedBy || 'Outreach' },
      creatorUpi: creator.upiId || '',
      creatorBank: creator.bank || null,
      creatorPendingAmount: db.reels
        .filter(r => r.creatorId === reel.creatorId && r.status === 'pending')
        .reduce((sum, r) => sum + (Number(r.amount) || 0), 0),
      creatorPendingCount: db.reels.filter(r => r.creatorId === reel.creatorId && r.status === 'pending').length,
      creatorQrCodeUrl: creator.qrCodeUrl || null,
      fixedRatePerReel: creator.fixedRatePerReel || 0
    };
  });

  if (status && status !== 'all') {
    reels = reels.filter(r => r.status === status);
  }

  if (creatorId) {
    reels = reels.filter(r => r.creatorId === creatorId);
  }

  if (search && search.trim() !== '') {
    const q = search.trim().toLowerCase();
    reels = reels.filter(r => 
      (r.instaHandle && r.instaHandle.toLowerCase().includes(q)) ||
      (r.phone && r.phone.toLowerCase().includes(q)) ||
      (r.notes && r.notes.toLowerCase().includes(q)) ||
      (r.upiId && r.upiId.toLowerCase().includes(q)) ||
      (r.addedBy && r.addedBy.toLowerCase().includes(q)) ||
      (r.viewsUpdatedBy && r.viewsUpdatedBy.toLowerCase().includes(q)) ||
      (r.reachedOutBy && r.reachedOutBy.name && r.reachedOutBy.name.toLowerCase().includes(q))
    );
  }

  reels.sort((a, b) => {
    if (a.status === 'pending' && b.status === 'paid') return -1;
    if (a.status === 'paid' && b.status === 'pending') return 1;
    return new Date(b.createdAt) - new Date(a.createdAt);
  });

  res.json({ success: true, count: reels.length, data: reels });
}));

// Add New Reel for Creator (Status = PENDING)
app.post('/api/reels', upload.single('qrImage'), ah(async (req, res) => {
  try {
    const {
      creatorId,
      reelUrl,
      amount,
      notes,
      upiId
    } = req.body;

    if (!creatorId) {
      return res.status(400).json({ success: false, message: 'Creator selection is required.' });
    }

    const db = await store.loadAll();
    const creator = db.creators.find(c => c.id === creatorId);

    if (!creator) {
      return res.status(404).json({ success: false, message: 'Creator not found in directory.' });
    }

    const finalAmount = parseFloat(amount) > 0 ? parseFloat(amount) : (creator.fixedRatePerReel || 0);

    const qrUrl = await saveUploadedQr(req.file);

    const creatorReelsCount = db.reels.filter(r => r.creatorId === creatorId).length;
    const addedByName = teamUser(req, db).name;

    const newReel = {
      id: 'reel_' + crypto.randomUUID().slice(0, 8),
      creatorId: creator.id,
      instaHandle: creator.instaHandle,
      reelNumber: creatorReelsCount + 1,
      reelUrl: reelUrl ? reelUrl.trim() : '',
      viewsCount: 0, // The creator adds views later
      viewsLastUpdatedAt: null,
      viewsUpdatedBy: null,
      amount: finalAmount,
      upiId: (upiId && upiId.trim()) ? upiId.trim() : (creator.upiId || ''),
      qrCodeUrl: qrUrl || creator.qrCodeUrl || null,
      status: 'pending', // ALWAYS PENDING ON REEL ADD
      paidAt: null,
      paidBy: null,
      transactionRef: '',
      addedBy: addedByName,
      notes: notes ? notes.trim() : `Reel #${creatorReelsCount + 1}`,
      createdAt: new Date().toISOString()
    };

    await store.insertReel(newReel);

    res.status(201).json({
      success: true,
      message: `Reel #${newReel.reelNumber} added for @${creator.instaHandle}! Status: PENDING for manager payout.`,
      data: newReel
    });
  } catch (err) {
    console.error('Error adding reel:', err);
    res.status(500).json({ success: false, message: 'Failed to add reel.' });
  }
}));

// UPDATE VIEWS & REEL DETAILS ANYTIME!
app.patch('/api/reels/:id/views', ah(async (req, res) => {
  const { id } = req.params;
  const { viewsCount, amount, reelUrl, notes } = req.body;

  const db = await store.loadAll();
  const reel = db.reels.find(r => r.id === id);

  if (!reel) {
    return res.status(404).json({ success: false, message: 'Reel not found.' });
  }

  const updatedByName = teamUser(req, db).name;

  if (viewsCount !== undefined) {
    reel.viewsCount = parseInt(viewsCount, 10) || 0;
    reel.viewsLastUpdatedAt = new Date().toISOString();
    reel.viewsUpdatedBy = updatedByName;
  }

  if (amount !== undefined && parseFloat(amount) >= 0) {
    reel.amount = parseFloat(amount);
  }

  if (reelUrl !== undefined) {
    reel.reelUrl = reelUrl.trim();
  }

  if (notes !== undefined) {
    reel.notes = notes.trim();
  }

  await store.saveReel(reel);

  res.json({
    success: true,
    message: `Views and details updated by ${updatedByName}!`,
    data: reel
  });
}));

// Update Payment Status (Strict Manager Only Permission)
app.patch('/api/reels/:id/status', ah(async (req, res) => {
  const { id } = req.params;
  const { status, transactionRef } = req.body;

  const db = await store.loadAll();
  const designatedManager = getManagerEmail(db);
  const me = teamUser(req, db);

  // Strict Single Manager Permission Check (identity comes from the login session)
  if (!me.isManager) {
    return res.status(403).json({
      success: false,
      message: `Permission denied: only the designated Manager (${designatedManager}) can verify and mark payments as paid.`
    });
  }

  const reel = db.reels.find(r => r.id === id);

  if (!reel) {
    return res.status(404).json({ success: false, message: 'Reel not found.' });
  }

  if (status === 'paid') {
    reel.status = 'paid';
    reel.paidAt = new Date().toISOString();
    reel.paidBy = `${me.name} (Manager)`;
    reel.transactionRef = transactionRef ? transactionRef.trim() : '';
  } else {
    reel.status = 'pending';
    reel.paidAt = null;
    reel.paidBy = null;
    reel.transactionRef = '';
  }

  await store.saveReel(reel);

  res.json({
    success: true,
    message: reel.status === 'paid' ? 'Payment verified & marked as DONE by Manager!' : 'Reverted to PENDING status.',
    data: reel
  });
}));

// Pay ALL pending reels of one creator in one go (Manager only)
app.patch('/api/creators/:id/pay-all', ah(async (req, res) => {
  const { transactionRef } = req.body;
  const db = await store.loadAll();
  const me = teamUser(req, db);
  if (!me.isManager) {
    return res.status(403).json({ success: false, message: 'Only the Manager can mark payments as paid.' });
  }

  const creator = db.creators.find(c => c.id === req.params.id);
  if (!creator) return res.status(404).json({ success: false, message: 'Creator not found.' });

  const pending = db.reels.filter(r => r.creatorId === creator.id && r.status === 'pending');
  if (!pending.length) return res.status(400).json({ success: false, message: 'No pending reels for this creator.' });

  const paidAt = new Date().toISOString();
  for (const reel of pending) {
    reel.status = 'paid';
    reel.paidAt = paidAt;
    reel.paidBy = `${me.name} (Manager)`;
    reel.transactionRef = transactionRef ? String(transactionRef).trim() : '';
    await store.saveReel(reel);
  }

  const total = pending.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  res.json({
    success: true,
    message: `Paid ${pending.length} reels for @${creator.instaHandle} (₹${total.toLocaleString('en-IN')} total).`,
    paidCount: pending.length,
    total
  });
}));

// Team performance: creators reached and reels per POC.
// A team member sees only their own numbers; the Manager sees everyone.
app.get('/api/team-stats', ah(async (req, res) => {
  const db = await store.loadAll();
  const me = teamUser(req, db);

  // Everyone who can log in, plus anyone who is POC on a creator
  const members = new Map();
  const addMember = (email, name) => {
    if (!email) return;
    const key = email.toLowerCase();
    if (!members.has(key)) members.set(key, { email: key, name: name || nameFromEmail(key) });
  };
  auth.getLogins().users.forEach(u => addMember(u.email, u.name));
  db.creators.forEach(c => c.reachedOutBy && addMember(c.reachedOutBy.email, c.reachedOutBy.name));

  const managerEmail = getManagerEmail(db);
  let rows = [...members.values()].map(m => {
    const creators = db.creators.filter(c => c.reachedOutBy && (c.reachedOutBy.email || '').toLowerCase() === m.email);
    const ids = new Set(creators.map(c => c.id));
    const reels = db.reels.filter(r => ids.has(r.creatorId));
    const sum = (list) => list.reduce((t, r) => t + (Number(r.amount) || 0), 0);
    const pending = reels.filter(r => r.status === 'pending');
    const paid = reels.filter(r => r.status === 'paid');
    return {
      email: m.email,
      name: m.name,
      role: m.email === managerEmail ? 'manager' : 'outreach',
      creatorsReached: creators.length,
      creatorsWithReels: creators.filter(c => reels.some(r => r.creatorId === c.id)).length,
      totalReels: reels.length,
      pendingReels: pending.length,
      pendingAmount: sum(pending),
      paidReels: paid.length,
      paidAmount: sum(paid),
      contractTotal: creators.reduce((t, c) => t + (Number(c.contractAmount) || 0), 0)
    };
  });

  if (!me.isManager) rows = rows.filter(r => r.email === me.email);
  rows.sort((a, b) => b.creatorsReached - a.creatorsReached || b.totalReels - a.totalReels);

  res.json({ success: true, isManager: me.isManager, data: rows });
}));

// ---------- INVOICES ----------
// Invoice data for one creator (?creatorId=) or all creators.
// Optional filters: status=all|pending|paid, from=YYYY-MM-DD, to=YYYY-MM-DD (reel added date).
app.get('/api/invoices', ah(async (req, res) => {
  const { creatorId, status = 'all', from, to } = req.query;
  const db = await store.loadAll();

  const fromTime = from ? new Date(from + 'T00:00:00').getTime() : null;
  const toTime = to ? new Date(to + 'T23:59:59.999').getTime() : null;
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');

  let creators = db.creators;
  if (creatorId) {
    creators = creators.filter(c => c.id === creatorId);
    if (!creators.length) return res.status(404).json({ success: false, message: 'Creator not found.' });
  }

  const invoices = creators.map(c => {
    const items = db.reels
      .filter(r => r.creatorId === c.id)
      .filter(r => status === 'all' || r.status === status)
      .filter(r => {
        const t = new Date(r.createdAt).getTime();
        return (fromTime === null || t >= fromTime) && (toTime === null || t <= toTime);
      })
      .sort((a, b) => (a.reelNumber || 0) - (b.reelNumber || 0))
      .map(r => ({
        reelNumber: r.reelNumber || 1,
        reelUrl: r.reelUrl || '',
        createdAt: r.createdAt,
        viewsCount: Number(r.viewsCount) || 0,
        amount: Number(r.amount) || 0,
        status: r.status,
        paidAt: r.paidAt || null,
        transactionRef: r.transactionRef || ''
      }));

    const sum = (list) => list.reduce((t, r) => t + r.amount, 0);
    const paid = sum(items.filter(r => r.status === 'paid'));
    const total = sum(items);

    return {
      invoiceNo: `INV-${today}-${c.instaHandle.toUpperCase()}`,
      creator: {
        id: c.id,
        instaHandle: c.instaHandle,
        phone: c.phone || '',
        channelLink: c.channelLink || '',
        perVideo: Number(c.fixedRatePerReel) || 0,
        contractAmount: c.contractAmount ?? null,
        contractVideos: c.contractVideos ?? null,
        contractNotes: c.contractNotes || '',
        upiId: c.upiId || '',
        bank: c.bank || null,
        poc: c.reachedOutBy ? c.reachedOutBy.name : ''
      },
      items,
      totals: { total, paid, due: total - paid }
    };
  }).filter(inv => creatorId || inv.items.length > 0); // "all" skips creators with nothing to bill

  res.json({
    success: true,
    generatedAt: new Date().toISOString(),
    billing: db.config.billing,
    canEditBilling: teamUser(req, db).isManager,
    invoices
  });
}));

// "Bill To" company details printed on every invoice (Manager only)
app.post('/api/config/billing', ah(async (req, res) => {
  const db = await store.loadAll();
  if (!teamUser(req, db).isManager) {
    return res.status(403).json({ success: false, message: 'Only the Manager can change billing details.' });
  }
  const pick = (k, max) => String(req.body[k] || '').trim().slice(0, max);
  const billing = {
    name: pick('name', 120),
    address: pick('address', 400),
    gstin: pick('gstin', 20).toUpperCase(),
    email: pick('email', 120),
    phone: pick('phone', 30)
  };
  if (!billing.name) return res.status(400).json({ success: false, message: 'Company name is required.' });
  await store.setBilling(billing);
  res.json({ success: true, message: 'Billing details saved.', billing });
}));

// Delete reel
app.delete('/api/reels/:id', ah(async (req, res) => {
  const { id } = req.params;
  const db = await store.loadAll();
  const index = db.reels.findIndex(r => r.id === id);

  if (index === -1) {
    return res.status(404).json({ success: false, message: 'Reel not found.' });
  }

  await store.deleteReel(id);
  res.json({ success: true, message: 'Reel deleted.' });
}));

// ==========================================
// 5. EXPORT CSV
// ==========================================
app.get('/api/export/csv', ah(async (req, res) => {
  const db = await store.loadAll();
  const headers = [
    'Reel ID',
    'Instagram Handle',
    'Contact Phone',
    'POC',
    'Channel Link',
    'Per Video Payout (INR)',
    'Contract Amount (INR)',
    'Reel Number',
    'Reel URL',
    'Views',
    'Views Last Updated',
    'Views Updated By',
    'Amount (INR)',
    'Status',
    'UPI ID',
    'Bank Account Name',
    'Bank Account Number',
    'IFSC',
    'Bank Name',
    'Paid At',
    'Paid By',
    'Transaction Ref/UTR',
    'Notes',
    'Created At'
  ];

  const escapeCSV = (field) => {
    if (field === null || field === undefined) return '""';
    const str = String(field).replace(/"/g, '""');
    return `"${str}"`;
  };

  const rows = db.reels.map(r => {
    const creator = db.creators.find(c => c.id === r.creatorId) || {};
    const reachedBy = creator.reachedOutBy ? `${creator.reachedOutBy.name} (${creator.reachedOutBy.email})` : (r.addedBy || 'Outreach');

    return [
      r.id,
      '@' + (creator.instaHandle || r.instaHandle),
      creator.phone || '',
      reachedBy,
      creator.channelLink || '',
      creator.fixedRatePerReel || '',
      creator.contractAmount || '',
      r.reelNumber || 1,
      r.reelUrl,
      r.viewsCount,
      r.viewsLastUpdatedAt ? new Date(r.viewsLastUpdatedAt).toLocaleString('en-IN') : '',
      r.viewsUpdatedBy || '',
      r.amount,
      r.status.toUpperCase(),
      r.upiId || creator.upiId || 'N/A',
      (creator.bank && creator.bank.accountName) || '',
      (creator.bank && creator.bank.accountNumber) || '',
      (creator.bank && creator.bank.ifsc) || '',
      (creator.bank && creator.bank.bankName) || '',
      r.paidAt ? new Date(r.paidAt).toLocaleString('en-IN') : 'N/A',
      r.paidBy || 'N/A',
      r.transactionRef || 'N/A',
      r.notes || '',
      new Date(r.createdAt).toLocaleString('en-IN')
    ].map(escapeCSV).join(',');
  });

  const csvContent = [headers.join(','), ...rows].join('\r\n');

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="outreach_payouts_report_${Date.now()}.csv"`);
  res.send(csvContent);
}));

// ==========================================
// 6. CREATOR SELF-DASHBOARD APIS
// ==========================================

// Get Creator's own portal data by Instagram Handle or Phone
app.get('/api/creator/portal', ah(async (req, res) => {
  const query = (req.query.handle || '').trim().replace(/^@+/, '').toLowerCase();
  if (!query) {
    return res.status(400).json({ success: false, message: 'Instagram Handle or Phone number is required.' });
  }

  const db = await store.loadAll();
  const creator = db.creators.find(c => 
    (c.instaHandle || '').toLowerCase() === query || 
    (c.phone || '').replace(/\D/g, '') === query.replace(/\D/g, '')
  );

  if (!creator) {
    return res.status(404).json({
      success: false,
      message: `Creator '@${query}' was not found in the outreach sheet. Please contact the outreach team.`
    });
  }

  const reels = db.reels
    .filter(r => r.creatorId === creator.id)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  const pendingReels = reels.filter(r => r.status === 'pending');
  const paidReels = reels.filter(r => r.status === 'paid');

  const pendingAmount = pendingReels.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
  const paidAmount = paidReels.reduce((sum, r) => sum + (Number(r.amount) || 0), 0);

  res.json({
    success: true,
    creator,
    reels,
    summary: {
      totalReels: reels.length,
      pendingCount: pendingReels.length,
      pendingAmount,
      paidCount: paidReels.length,
      paidAmount,
      totalEarned: pendingAmount + paidAmount
    }
  });
}));

// Creator updates daily views on their specific reel
app.patch('/api/creator/reels/:id/views', ah(async (req, res) => {
  const { id } = req.params;
  const { viewsCount, handle } = req.body;

  const db = await store.loadAll();
  const reel = db.reels.find(r => r.id === id);

  if (!reel) {
    return res.status(404).json({ success: false, message: 'Reel not found.' });
  }

  // Security check: verify reel belongs to creator
  const cleanHandle = (handle || '').trim().replace(/^@+/, '').toLowerCase();
  if (cleanHandle && (reel.instaHandle || '').toLowerCase() !== cleanHandle) {
    return res.status(403).json({ success: false, message: 'Unauthorized reel access.' });
  }

  const newViews = parseInt(viewsCount, 10) || 0;
  reel.viewsCount = newViews;
  reel.viewsLastUpdatedAt = new Date().toISOString();
  reel.viewsUpdatedBy = `Creator (@${cleanHandle || reel.instaHandle})`;

  await store.saveReel(reel);

  res.json({
    success: true,
    message: `Views successfully updated to ${newViews.toLocaleString('en-IN')}!`,
    data: reel
  });
}));

// Creator submits a new reel directly from their dashboard
app.post('/api/creator/reels', upload.single('qrImage'), ah(async (req, res) => {
  const { handle, reelUrl, notes, upiId } = req.body;
  const cleanHandle = (handle || '').trim().replace(/^@+/, '').toLowerCase();

  const db = await store.loadAll();
  const creator = db.creators.find(c => (c.instaHandle || '').toLowerCase() === cleanHandle);

  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator not found in directory.' });
  }

  const creatorReelsCount = db.reels.filter(r => r.creatorId === creator.id).length;
  const qrUrl = await saveUploadedQr(req.file);

  const newReel = {
    id: 'reel_' + crypto.randomUUID().slice(0, 8),
    creatorId: creator.id,
    instaHandle: creator.instaHandle,
    reelNumber: creatorReelsCount + 1,
    reelUrl: reelUrl ? reelUrl.trim() : '',
    viewsCount: 0, // The creator adds views later
    viewsLastUpdatedAt: null,
    viewsUpdatedBy: null,
    amount: creator.fixedRatePerReel || 0,
    upiId: (upiId && upiId.trim()) ? upiId.trim() : (creator.upiId || ''),
    qrCodeUrl: qrUrl || creator.qrCodeUrl || null,
    status: 'pending', // ALWAYS PENDING UNTIL MANAGER REVIEWS & PAYS!
    paidAt: null,
    paidBy: null,
    transactionRef: '',
    addedBy: `Creator (@${cleanHandle})`,
    notes: notes ? notes.trim() : `Reel #${creatorReelsCount + 1} (Uploaded by Creator)`,
    createdAt: new Date().toISOString()
  };

  await store.insertReel(newReel);

  res.status(201).json({
    success: true,
    message: `Reel #${newReel.reelNumber} submitted successfully! Status: PENDING for Manager payout.`,
    data: newReel
  });
}));

// Creator updates their payment details (UPI ID / QR Code)
app.patch('/api/creator/payment-details', upload.single('qrImage'), ah(async (req, res) => {
  const { handle, upiId } = req.body;
  const cleanHandle = (handle || '').trim().replace(/^@+/, '').toLowerCase();

  const db = await store.loadAll();
  const creator = db.creators.find(c => (c.instaHandle || '').toLowerCase() === cleanHandle);

  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator not found.' });
  }

  if (upiId !== undefined) creator.upiId = upiId.trim();
  const qrUrl = await saveUploadedQr(req.file);
  if (qrUrl) creator.qrCodeUrl = qrUrl;

  await store.saveCreator(creator);

  res.json({
    success: true,
    message: 'Payment details updated successfully!',
    data: creator
  });
}));

// Errors (database down, bad upload...) -> JSON, never a crash
app.use((err, req, res, next) => {
  console.error('Request error:', err);
  if (res.headersSent) return next(err);
  const isUploadError = err instanceof multer.MulterError || /image files/.test(err.message || '');
  res.status(isUploadError ? 400 : 500).json({
    success: false,
    message: isUploadError ? err.message : 'Something went wrong on the server. Please try again.'
  });
});

// Start Server (If running standalone or on Render/Railway)
if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`🚀 Insta Payout Manager server is running at http://localhost:${PORT}`);
    if (!auth.getLogins().users.length) {
      console.log('⚠️  No team logins yet. First run: node manage-users.js add <email> "<Name>"');
    }
  });
}

// Export app for Vercel / Serverless deployments
module.exports = app;
