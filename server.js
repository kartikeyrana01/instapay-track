const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const auth = require('./auth');

const app = express();
const PORT = process.env.PORT || 3000;

// Directories (Support both local and serverless like Vercel)
const IS_VERCEL = !!process.env.VERCEL;
const DATA_DIR = IS_VERCEL ? path.join('/tmp', 'data') : path.join(__dirname, 'data');
const UPLOADS_DIR = IS_VERCEL ? path.join('/tmp', 'uploads') : path.join(__dirname, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');

// Ensure directories exist
try {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

  // If running on Vercel, copy initial seed database to /tmp
  if (IS_VERCEL && !fs.existsSync(DB_FILE)) {
    const seedDB = path.join(__dirname, 'data', 'db.json');
    if (fs.existsSync(seedDB)) {
      fs.copyFileSync(seedDB, DB_FILE);
    }
  }
} catch (e) {
  console.warn('Directory init warning:', e.message);
}

function getDB() {
  try {
    if (!fs.existsSync(DB_FILE)) {
      const initial = { config: { managerEmail: 'harsh.gupta@houseofedtech.in' }, users: [], creators: [], reels: [] };
      fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2), 'utf-8');
      return initial;
    }
    const raw = fs.readFileSync(DB_FILE, 'utf-8');
    const parsed = JSON.parse(raw || '{}');
    return {
      config: parsed.config || { managerEmail: 'harsh.gupta@houseofedtech.in' },
      users: Array.isArray(parsed.users) ? parsed.users : [],
      creators: Array.isArray(parsed.creators) ? parsed.creators : [],
      reels: Array.isArray(parsed.reels) ? parsed.reels : []
    };
  } catch (err) {
    console.error('Error reading db:', err);
    return { config: { managerEmail: 'harsh.gupta@houseofedtech.in' }, users: [], creators: [], reels: [] };
  }
}

function saveDB(db) {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');
    return true;
  } catch (err) {
    console.error('Error saving db:', err);
    return false;
  }
}

// Multer storage for QR Code uploads
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, UPLOADS_DIR);
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    const ext = path.extname(file.originalname).toLowerCase() || '.png';
    cb(null, 'qr-' + uniqueSuffix + ext);
  }
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed for QR codes!'), false);
    }
  }
});

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// LOGIN GATE: dashboard + team APIs need a team login. Creator portal stays open.
app.use(auth.requireTeamLogin);

app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOADS_DIR));

// Direct friendly route for Creator Portal
app.get('/creator', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'creator.html'));
});

// Login page (already logged in -> straight to dashboard)
app.get('/login', (req, res) => {
  if (req.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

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
app.get('/api/config', (req, res) => {
  const db = getDB();
  res.json({
    success: true,
    managerEmail: (db.config && db.config.managerEmail) ? db.config.managerEmail : 'harsh.gupta@houseofedtech.in'
  });
});

// Update / Set Manager Email
app.post('/api/config/manager-email', (req, res) => {
  const { managerEmail } = req.body;
  if (!managerEmail || !managerEmail.trim()) {
    return res.status(400).json({ success: false, message: 'Manager email is required.' });
  }

  const cleanManagerEmail = managerEmail.trim().toLowerCase();
  const db = getDB();

  if (!teamUser(req, db).isManager) {
    return res.status(403).json({ success: false, message: 'Only the current Manager can change the Manager email.' });
  }
  if (!auth.findLogin(cleanManagerEmail)) {
    return res.status(400).json({ success: false, message: `${cleanManagerEmail} has no login yet. Add that member first.` });
  }

  if (!db.config) db.config = {};
  db.config.managerEmail = cleanManagerEmail;

  // Update existing users' roles according to new manager email
  db.users.forEach(u => {
    u.role = (u.email.toLowerCase() === cleanManagerEmail) ? 'manager' : 'outreach';
  });

  saveDB(db);
  res.json({
    success: true,
    message: `Designated Manager email set to: ${cleanManagerEmail}`,
    managerEmail: cleanManagerEmail
  });
});

// Login with email + personal password
app.post('/api/auth/login', (req, res) => {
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

  const db = getDB();
  const isManager = cleanEmail === getManagerEmail(db);
  const name = login.name || nameFromEmail(cleanEmail);
  let user = db.users.find(u => u.email.toLowerCase() === cleanEmail);
  if (!user) {
    user = { id: 'usr_' + crypto.randomUUID().slice(0, 6), email: cleanEmail };
    db.users.push(user);
  }
  user.name = name;
  user.role = isManager ? 'manager' : 'outreach';
  user.lastLogin = new Date().toISOString();
  saveDB(db);

  auth.setSessionCookie(req, res, cleanEmail);
  res.json({ success: true });
});

app.post('/api/auth/logout', (req, res) => {
  auth.clearSessionCookie(res);
  res.json({ success: true });
});

// Who is logged in (used by the dashboard on load)
app.get('/api/auth/me', (req, res) => {
  const db = getDB();
  const user = teamUser(req, db);
  res.json({ success: true, user, managerEmail: getManagerEmail(db) });
});

app.get('/api/users', (req, res) => {
  const db = getDB();
  res.json({ success: true, data: db.users });
});

// ==========================================
// 2. STATS API
// ==========================================
app.get('/api/stats', (req, res) => {
  const db = getDB();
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
});

// ==========================================
// 3. CREATORS API (Fast Entry: Insta Handle + Phone)
// ==========================================

// Get all creators
app.get('/api/creators', (req, res) => {
  const db = getDB();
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
});

// Add Creator: handle, phone, channel link, per video payout. The adder becomes the fixed POC.
app.post('/api/creators', (req, res) => {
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

    const cleanHandle = instaHandle.trim().replace(/^@+/, '').toLowerCase();
    const db = getDB();

    // Check duplicate handle
    const existing = db.creators.find(c => (c.instaHandle || '').toLowerCase() === cleanHandle);
    if (existing) {
      const reachedPerson = existing.reachedOutBy ? `${existing.reachedOutBy.name} (${existing.reachedOutBy.email})` : 'someone in team';
      return res.status(400).json({
        success: false,
        message: `Creator @${cleanHandle} is already in the sheet! POC: ${reachedPerson}. Duplicates are not allowed.`
      });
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

    db.creators.unshift(newCreator);
    saveDB(db);

    res.status(201).json({
      success: true,
      message: `Creator @${cleanHandle} added. POC: ${reachedByObj.name}`,
      data: newCreator
    });
  } catch (err) {
    console.error('Error adding creator:', err);
    res.status(500).json({ success: false, message: 'Failed to add creator.' });
  }
});

// Update Deal Info (Fixed rate, UPI, QR, Phone)
app.patch('/api/creators/:id/deal', upload.single('qrImage'), (req, res) => {
  const { id } = req.params;
  const { fixedRatePerReel, upiId, phone, notes, channelLink, contractAmount } = req.body;

  const db = getDB();
  const creator = db.creators.find(c => c.id === id);

  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator not found.' });
  }

  if (fixedRatePerReel !== undefined) creator.fixedRatePerReel = parseFloat(fixedRatePerReel) || 0;
  if (upiId !== undefined) creator.upiId = upiId.trim();
  if (channelLink !== undefined && channelLink.trim()) creator.channelLink = channelLink.trim();
  if (contractAmount !== undefined) creator.contractAmount = contractAmount === '' ? null : (parseFloat(contractAmount) || 0);
  if (phone !== undefined) creator.phone = phone.trim();
  if (notes !== undefined) creator.notes = notes.trim();

  if (req.file) {
    creator.qrCodeUrl = `/uploads/${req.file.filename}`;
  }

  saveDB(db);
  res.json({ success: true, message: 'Deal details updated successfully!', data: creator });
});

// Delete creator
app.delete('/api/creators/:id', (req, res) => {
  const { id } = req.params;
  const db = getDB();
  const creatorIndex = db.creators.findIndex(c => c.id === id);

  if (creatorIndex === -1) {
    return res.status(404).json({ success: false, message: 'Creator not found.' });
  }

  db.creators.splice(creatorIndex, 1);
  db.reels = db.reels.filter(r => r.creatorId !== id);

  saveDB(db);
  res.json({ success: true, message: 'Creator and all reels removed.' });
});

// ==========================================
// 4. REELS API (Multiple Reels + Update Views Anytime)
// ==========================================

// Get all reels
app.get('/api/reels', (req, res) => {
  const db = getDB();
  const { status, creatorId, search } = req.query;

  let reels = db.reels.map(reel => {
    const creator = db.creators.find(c => c.id === reel.creatorId) || {};
    return {
      ...reel,
      phone: creator.phone || '',
      reachedOutBy: creator.reachedOutBy || { name: reel.addedBy || 'Outreach' },
      creatorUpi: creator.upiId || '',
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
});

// Add New Reel for Creator (Status = PENDING)
app.post('/api/reels', upload.single('qrImage'), (req, res) => {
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

    const db = getDB();
    const creator = db.creators.find(c => c.id === creatorId);

    if (!creator) {
      return res.status(404).json({ success: false, message: 'Creator not found in directory.' });
    }

    const finalAmount = parseFloat(amount) > 0 ? parseFloat(amount) : (creator.fixedRatePerReel || 0);

    let qrUrl = null;
    if (req.file) {
      qrUrl = `/uploads/${req.file.filename}`;
    }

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

    db.reels.unshift(newReel);
    saveDB(db);

    res.status(201).json({
      success: true,
      message: `Reel #${newReel.reelNumber} added for @${creator.instaHandle}! Status: PENDING for manager payout.`,
      data: newReel
    });
  } catch (err) {
    console.error('Error adding reel:', err);
    res.status(500).json({ success: false, message: 'Failed to add reel.' });
  }
});

// UPDATE VIEWS & REEL DETAILS ANYTIME!
app.patch('/api/reels/:id/views', (req, res) => {
  const { id } = req.params;
  const { viewsCount, amount, reelUrl, notes } = req.body;

  const db = getDB();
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

  saveDB(db);

  res.json({
    success: true,
    message: `Views and details updated by ${updatedByName}!`,
    data: reel
  });
});

// Update Payment Status (Strict Manager Only Permission)
app.patch('/api/reels/:id/status', (req, res) => {
  const { id } = req.params;
  const { status, transactionRef } = req.body;

  const db = getDB();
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

  saveDB(db);

  res.json({
    success: true,
    message: reel.status === 'paid' ? 'Payment verified & marked as DONE by Manager!' : 'Reverted to PENDING status.',
    data: reel
  });
});

// Delete reel
app.delete('/api/reels/:id', (req, res) => {
  const { id } = req.params;
  const db = getDB();
  const index = db.reels.findIndex(r => r.id === id);

  if (index === -1) {
    return res.status(404).json({ success: false, message: 'Reel not found.' });
  }

  db.reels.splice(index, 1);
  saveDB(db);
  res.json({ success: true, message: 'Reel deleted.' });
});

// ==========================================
// 5. EXPORT CSV
// ==========================================
app.get('/api/export/csv', (req, res) => {
  const db = getDB();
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
});

// ==========================================
// 6. CREATOR SELF-DASHBOARD APIS
// ==========================================

// Get Creator's own portal data by Instagram Handle or Phone
app.get('/api/creator/portal', (req, res) => {
  const query = (req.query.handle || '').trim().replace(/^@+/, '').toLowerCase();
  if (!query) {
    return res.status(400).json({ success: false, message: 'Instagram Handle or Phone number is required.' });
  }

  const db = getDB();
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
});

// Creator updates daily views on their specific reel
app.patch('/api/creator/reels/:id/views', (req, res) => {
  const { id } = req.params;
  const { viewsCount, handle } = req.body;

  const db = getDB();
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

  saveDB(db);

  res.json({
    success: true,
    message: `Views successfully updated to ${newViews.toLocaleString('en-IN')}!`,
    data: reel
  });
});

// Creator submits a new reel directly from their dashboard
app.post('/api/creator/reels', upload.single('qrImage'), (req, res) => {
  const { handle, reelUrl, notes, upiId } = req.body;
  const cleanHandle = (handle || '').trim().replace(/^@+/, '').toLowerCase();

  const db = getDB();
  const creator = db.creators.find(c => (c.instaHandle || '').toLowerCase() === cleanHandle);

  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator not found in directory.' });
  }

  const creatorReelsCount = db.reels.filter(r => r.creatorId === creator.id).length;
  let qrUrl = null;
  if (req.file) {
    qrUrl = `/uploads/${req.file.filename}`;
  }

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

  db.reels.unshift(newReel);
  saveDB(db);

  res.status(201).json({
    success: true,
    message: `Reel #${newReel.reelNumber} submitted successfully! Status: PENDING for Manager payout.`,
    data: newReel
  });
});

// Creator updates their payment details (UPI ID / QR Code)
app.patch('/api/creator/payment-details', upload.single('qrImage'), (req, res) => {
  const { handle, upiId } = req.body;
  const cleanHandle = (handle || '').trim().replace(/^@+/, '').toLowerCase();

  const db = getDB();
  const creator = db.creators.find(c => (c.instaHandle || '').toLowerCase() === cleanHandle);

  if (!creator) {
    return res.status(404).json({ success: false, message: 'Creator not found.' });
  }

  if (upiId !== undefined) creator.upiId = upiId.trim();
  if (req.file) creator.qrCodeUrl = `/uploads/${req.file.filename}`;

  saveDB(db);

  res.json({
    success: true,
    message: 'Payment details updated successfully!',
    data: creator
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
