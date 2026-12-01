process.env.TZ = process.env.TZ || "Asia/Manila"; // Render runs in UTC; the courts use Philippine time
const express = require('express');
const mysql = require('mysql2');
const cors = require('cors');
const bcrypt = require('bcrypt'); // Para sa password hashing
const crypto = require('crypto'); // Para sa admin login token
const fs = require('fs');
const path = require('path');
const os = require('os');
const mailer = require('./mail.js'); // Email notices (skipped automatically until mail-config.js is filled in)

const app = express();
app.use(cors());
app.use(express.json({ limit: '8mb' })); // payment screenshots arrive inside the booking request

const COURT_KEYS = ['basketball', 'volleyball', 'tennis', 'badminton'];
const COURT_NAMES = { basketball: 'Basketball Court', volleyball: 'Volleyball Court', tennis: 'Tennis Court', badminton: 'Badminton Court' };
const COURT_STATES = ['available', 'maintenance', 'occupied'];
// Price per hour. The server works out the amount itself, so a changed browser value cannot lower the price.
const RATES = { basketball: 500, volleyball: 500, tennis: 500, badminton: 300 };
const BOOKING_STATUSES = ['Pending', 'Approved', 'Rejected', 'Cancelled', 'Cancel Requested', 'Refunded'];
const DEAD_STATUSES = ['Rejected', 'Cancelled', 'Refunded'];   // these do not hold a slot
const TIME_SLOT_CHOICES = ['8:00 AM', '10:00 AM', '12:00 PM', '2:00 PM', '4:00 PM', '6:00 PM', '8:00 PM'];
const PH_PHONE = /^09\d{9}$/;
const EMAIL_OK = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

// In-memory failed login attempts tracker.
// 3 wrong passwords lock that email on that device for 5 minutes (the lock lifts by itself).
const loginAttempts = {};
const LOGIN_MAX_TRIES = 3, LOGIN_LOCK_MS = 5 * 60 * 1000;
function clearAttempts(email) {
    Object.keys(loginAttempts).forEach(k => { if (k.split('|')[0] === email) delete loginAttempts[k]; });
}

// MySQL Connection Setup (Aiven / Cloud + Local XAMPP fallback)
// dateStrings: true prevents timezone shifts (-1 day bug)
const db = mysql.createPool({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'multisport_db',
    ssl: (process.env.DB_HOST && process.env.DB_HOST !== 'localhost') ? { rejectUnauthorized: false } : false,
    dateStrings: true,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000
});

db.getConnection((err, connection) => {
    if (err) {
        console.error('MySQL Connection Error:', err);
    } else {
        connection.release();
        console.log('Connected to MySQL Database!');
        setupFacilityStatus();
        setupRescheduleColumns();
        setupUserColumns();
        setupBlockedDates();
    }
});

// ---------------------------------------------------------------
// ONE-AT-A-TIME LOCK (stops double booking)
// A booking is first checked ("is the time free?") and then saved. If two people send the same
// court + date + time at the same moment, both checks could pass before either one is saved.
// withLock makes requests for the SAME court and date wait in line, so the second person's check
// already sees the first person's booking. Other courts / dates are not slowed down.
// The lock is released after saving, and always after 15 seconds at the latest (so it can never get stuck).
// ---------------------------------------------------------------
const bookingLocks = new Map();   // 'court|date' -> promise of the last request in the line
function withLock(key, task) {
    const previous = bookingLocks.get(key) || Promise.resolve();
    const turn = previous.then(() => new Promise((resolve) => {
        let finished = false;
        const release = () => { if (finished) return; finished = true; clearTimeout(timer); resolve(); };
        const timer = setTimeout(release, 15000);
        try { task(release); } catch (e) { console.error('Lock task error:', e); release(); }
    }));
    bookingLocks.set(key, turn);
    turn.then(() => { if (bookingLocks.get(key) === turn) bookingLocks.delete(key); });
}

// ---------------------------------------------------------------
// RATE LIMIT (per visitor address, kept in memory)
// Stops one visitor from flooding the server: spam bookings that fill the calendar, endless "forgot
// password" e-mails, password guessing on many accounts. Normal use never reaches these limits.
// Over the limit -> HTTP 429 with a message the pages already show. To switch it off while testing,
// start the server with  MULTISPORT_NO_RATE_LIMIT=1
// ---------------------------------------------------------------
function rateLimit(max, windowMs, message) {
    const hits = new Map();   // address -> { count, resetAt }
    setInterval(() => {
        const now = Date.now();
        for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    }, 60 * 1000).unref();
    return (req, res, next) => {
        if (process.env.MULTISPORT_NO_RATE_LIMIT === '1') return next();
        const now = Date.now();
        const key = req.ip || 'unknown';
        let h = hits.get(key);
        if (!h || h.resetAt <= now) { h = { count: 0, resetAt: now + windowMs }; hits.set(key, h); }
        h.count += 1;
        if (h.count > max) {
            const wait = Math.ceil((h.resetAt - now) / 1000);
            res.setHeader('Retry-After', String(wait));
            const mins = Math.ceil(wait / 60);
            return res.status(429).json({ success: false, message: message + ' Please try again in ' + (wait > 90 ? mins + ' minutes.' : wait + ' seconds.') });
        }
        next();
    };
}
const MIN15 = 15 * 60 * 1000;
const limitBooking  = rateLimit(20, MIN15, 'Too many booking attempts from this device.');
const limitAccount  = rateLimit(30, MIN15, 'Too many sign-in or sign-up attempts from this device.');
const limitReset    = rateLimit(8,  MIN15, 'Too many password reset requests from this device.');
const limitLookup   = rateLimit(60, MIN15, 'Too many look-ups from this device.');
const limitRequests = rateLimit(30, MIN15, 'Too many requests from this device.');

// ---------------------------------------------------------------
// ADMIN SESSIONS
// When an admin logs in, the server gives back a random token. Admin-only
// endpoints (change status, remove booking, court status, user count) refuse
// any request that does not carry it. Tokens live in memory, so restarting
// node server.js signs the admin out (just log in again).
// ---------------------------------------------------------------
const adminTokens = new Map(); // token -> expiry time (ms)
const adminTokenOwner = new Map(); // token -> email of the admin who logged in
const ADMIN_SESSION_MS = 8 * 60 * 60 * 1000; // 8 hours

function issueAdminToken(email) {
    const token = crypto.randomBytes(32).toString('hex');
    adminTokens.set(token, Date.now() + ADMIN_SESSION_MS);
    adminTokenOwner.set(token, String(email || '').trim().toLowerCase());
    return token;
}

function requireAdmin(req, res, next) {
    const header = String(req.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const expires = token ? adminTokens.get(token) : null;
    if (!expires || expires < Date.now()) {
        if (token) { adminTokens.delete(token); adminTokenOwner.delete(token); }
        return res.status(401).json({ success: false, message: 'Admin login required.' });
    }
    req.adminEmail = adminTokenOwner.get(token) || '';
    next();
}

// Customer sessions work the same way: login gives a token, and "my bookings" only answers to it.
const userTokens = new Map(); // token -> { email, expires }
function issueUserToken(email) {
    const token = crypto.randomBytes(32).toString('hex');
    userTokens.set(token, { email: String(email || '').trim().toLowerCase(), expires: Date.now() + ADMIN_SESSION_MS });
    return token;
}
function requireUser(req, res, next) {
    const header = String(req.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const entry = token ? userTokens.get(token) : null;
    if (!entry || entry.expires < Date.now()) {
        if (token) userTokens.delete(token);
        return res.status(401).json({ success: false, message: 'Please log in again.' });
    }
    req.userEmail = entry.email;
    next();
}

app.post('/api/admin/logout', (req, res) => {
    const header = String(req.headers.authorization || '');
    if (header.startsWith('Bearer ')) { adminTokens.delete(header.slice(7).trim()); adminTokenOwner.delete(header.slice(7).trim()); userTokens.delete(header.slice(7).trim()); }
    res.json({ success: true });
});

// ---------------------------------------------------------------
// COURT STATUS (stored in the database so every visitor sees the same thing)
// The table is created automatically the first time the server starts.
// ---------------------------------------------------------------
function setupFacilityStatus() {
    db.query(
        `CREATE TABLE IF NOT EXISTS facility_status (
            facility_key VARCHAR(20) NOT NULL PRIMARY KEY,
            status VARCHAR(20) NOT NULL DEFAULT 'available',
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        )`,
        (err) => {
            if (err) return console.error('Court status table error:', err);
            db.query(
                "INSERT IGNORE INTO facility_status (facility_key, status) VALUES ?",
                [COURT_KEYS.map(k => [k, 'available'])],
                (err2) => { if (err2) console.error('Court status seed error:', err2); }
            );
        }
    );
}

// Reschedule requests are stored on the booking itself (the booking stays Approved
// until the admin decides). The columns are added automatically when missing.
function setupRescheduleColumns() {
    const wanted = [
        ['reschedule_date', 'DATE NULL'],
        ['reschedule_time', 'VARCHAR(20) NULL'],
        ['reschedule_count', 'INT NOT NULL DEFAULT 0'],
        ['reminder_sent', 'TINYINT(1) NOT NULL DEFAULT 0'],
        ['payment_proof', 'VARCHAR(120) NULL']
    ];
    wanted.forEach(([name, type]) => {
        db.query('SHOW COLUMNS FROM bookings LIKE ?', [name], (err, rows) => {
            if (err) return console.error('Reschedule column check error:', err);
            if (rows.length) return;
            db.query('ALTER TABLE bookings ADD COLUMN ' + name + ' ' + type, (err2) => {
                if (err2) console.error('Could not add column ' + name + ':', err2);
                else console.log('Added bookings.' + name);
            });
        });
    });
}

// users.disabled: 1 = the admin switched this customer's account off (login is refused).
// Added by the server itself if missing, so the existing database and its data stay untouched.
// RA 10173: the time the customer agreed to the Privacy Policy is kept with the account and with each booking
function addConsentColumn(table) {
    db.query("SHOW COLUMNS FROM " + table + " LIKE 'privacy_consent_at'", (err, rows) => {
        if (err) return console.error('Consent column check error:', err);
        if (rows.length) return;
        db.query('ALTER TABLE ' + table + ' ADD COLUMN privacy_consent_at DATETIME NULL', (err2) => {
            if (err2) console.error('Could not add column ' + table + '.privacy_consent_at:', err2);
            else { consentCols[table] = true; console.log('Added ' + table + '.privacy_consent_at'); }
        });
    });
}
const consentGiven = (body) => !!body && (body.privacy_consent === true || body.privacy_consent === 'true');
const CONSENT_MSG = 'Please read and agree to the Privacy Policy first. Refresh the page (Ctrl+F5) and try again.';
let consentCols = { users: false, bookings: false };

function setupUserColumns() {
    addConsentColumn('users');
    addConsentColumn('bookings');
    ['users', 'bookings'].forEach(t => db.query("SHOW COLUMNS FROM " + t + " LIKE 'privacy_consent_at'", (e, r) => { if (!e && r && r.length) consentCols[t] = true; }));
    db.query("SHOW COLUMNS FROM users LIKE 'disabled'", (err, rows) => {
        if (err) return console.error('Users column check error:', err);
        if (rows.length) return;
        db.query('ALTER TABLE users ADD COLUMN disabled TINYINT(1) NOT NULL DEFAULT 0', (err2) => {
            if (err2) console.error('Could not add column users.disabled:', err2);
            else console.log('Added users.disabled');
        });
    });
}

// ---------------------------------------------------------------
// PAYMENT SCREENSHOTS
// The picture is checked (real JPG/PNG/WebP, not too big) and saved in the uploads folder
// with a random file name. Only the admin can open it again (GET /api/bookings/:id/payment-proof).
// ---------------------------------------------------------------
const UPLOAD_DIR = process.env.MULTISPORT_UPLOADS || (process.env.RENDER ? '/tmp/MultiSport-Uploads' : path.join(os.homedir(), 'MultiSport-Uploads'));
const PROOF_MAX_BYTES = 4 * 1024 * 1024;

function readProof(dataUrl) {
    const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    if (!m) return null;
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length < 200 || buf.length > PROOF_MAX_BYTES) return null;
    const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    const isWebp = buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP';
    if (!(isJpeg || isPng || isWebp)) return null;
    return { buf, ext: isJpeg ? '.jpg' : (isPng ? '.png' : '.webp') };
}

function saveProof(proof, referenceNo) {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const safeRef = String(referenceNo || 'booking').replace(/[^A-Za-z0-9-]/g, '').slice(0, 30) || 'booking';
    const name = safeRef + '-' + crypto.randomBytes(8).toString('hex') + proof.ext;
    fs.writeFileSync(path.join(UPLOAD_DIR, name), proof.buf);
    return name;
}

const PROOF_TYPES = { '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' };

app.get('/api/bookings/:id/payment-proof', requireAdmin, (req, res) => {
    db.query("SELECT payment_proof FROM bookings WHERE id = ? LIMIT 1", [Number(req.params.id)], (err, rows) => {
        if (err) {
            console.error('Proof Lookup Error:', err);
            return res.status(500).json({ success: false, message: 'Database error.' });
        }
        const file = rows && rows[0] && rows[0].payment_proof ? path.basename(String(rows[0].payment_proof)) : '';
        if (!file) return res.status(404).json({ success: false, message: 'No screenshot for this booking.' });
        fs.readFile(path.join(UPLOAD_DIR, file), (readErr, data) => {
            if (readErr) return res.status(404).json({ success: false, message: 'The screenshot file was not found.' });
            res.setHeader('Content-Type', PROOF_TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream');
            res.setHeader('Cache-Control', 'private, max-age=300');
            res.end(data);
        });
    });
});

function courtKeyOf(facilityName) {
    const text = String(facilityName || '').toLowerCase();
    return COURT_KEYS.find(k => text.includes(k)) || null;
}

app.get('/api/facility-status', (req, res) => {
    db.query("SELECT facility_key, status FROM facility_status", (err, rows) => {
        if (err) {
            console.error('Court Status Fetch Error:', err);
            return res.status(500).json({ error: err.message });
        }
        const out = {};
        COURT_KEYS.forEach(k => { out[k] = 'available'; });
        rows.forEach(r => { if (COURT_KEYS.includes(r.facility_key)) out[r.facility_key] = r.status; });
        res.json(out);
    });
});

app.put('/api/facility-status/:key', requireAdmin, (req, res) => {
    const key = String(req.params.key || '').toLowerCase();
    const status = String((req.body || {}).status || '').toLowerCase();
    if (!COURT_KEYS.includes(key) || !COURT_STATES.includes(status)) {
        return res.status(400).json({ success: false, message: 'Unknown court or status.' });
    }
    db.query(
        "INSERT INTO facility_status (facility_key, status) VALUES (?, ?) ON DUPLICATE KEY UPDATE status = VALUES(status)",
        [key, status],
        (err) => {
            if (err) {
                console.error('Court Status Update Error:', err);
                return res.status(500).json({ success: false, message: 'Could not save the court status.' });
            }
            res.json({ success: true, facility: key, status });
        }
    );
});

// GET ALL BOOKINGS (admin only: it holds names, emails and phone numbers)
app.get('/api/bookings', requireAdmin, (req, res) => {
    const query = "SELECT * FROM bookings WHERE is_deleted = 0 OR is_deleted IS NULL ORDER BY id DESC";
    db.query(query, (err, results) => {
        if (err) {
            console.error('Fetch Bookings Error:', err);
            return res.status(500).json({ error: err.message });
        }
        res.json(results);
    });
});

// PUBLIC: which time ranges are taken. No names, emails, phone numbers or amounts.
app.get('/api/bookings/busy', (req, res) => {
    const q = `SELECT id, facility, booking_date, time_slot, duration_hours, booking_status FROM bookings
               WHERE (is_deleted = 0 OR is_deleted IS NULL)
               AND COALESCE(booking_status, 'Pending') NOT IN ('Rejected', 'Cancelled', 'Refunded')`;
    db.query(q, (err, rows) => {
        if (err) {
            console.error('Busy Slots Error:', err);
            return res.status(500).json({ error: 'Database error' });
        }
        // blocked dates are shown to the pages as all-day bookings, so every page treats them as taken
        db.query("SELECT court, date_from, date_to FROM blocked_dates WHERE date_to >= ?", [todayText()], (blErr, blRows) => {
            const out = rows.slice();
            if (!blErr) {
                const today = new Date(todayText() + 'T00:00:00');
                const limit = new Date(today.getTime() + 400 * 86400000);
                blRows.forEach(b => {
                    const keys = b.court === 'all' ? COURT_KEYS : [b.court];
                    let d = new Date(String(b.date_from).split('T')[0] + 'T00:00:00');
                    const end = new Date(String(b.date_to).split('T')[0] + 'T00:00:00');
                    if (d < today) d = today;
                    for (; d <= end && d <= limit; d = new Date(d.getTime() + 86400000)) {
                        const ds = d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
                        keys.forEach(k => out.push({ id: 'block-' + k + '-' + ds, facility: COURT_NAMES[k], booking_date: ds, time_slot: '8:00 AM', duration_hours: 14, booking_status: 'Approved' }));
                    }
                });
            }
            res.setHeader('Cache-Control', 'no-store');
            res.json(out);
        });
    });
});

// PUBLIC: look up ONE booking. The reference code alone is not enough, the booking email must match too.
function publicBooking(b) {
    const out = Object.assign({}, b);
    delete out.payment_proof; delete out.is_deleted;
    return out;
}
app.get('/api/bookings/lookup', limitLookup, (req, res) => {
    const reference_no = String(req.query.reference_no || '').trim();
    const email = String(req.query.email || '').trim().toLowerCase();
    if (!reference_no || !email) {
        return res.status(400).json({ success: false, message: 'Please enter the booking reference and the email used for the booking.' });
    }
    db.query("SELECT * FROM bookings WHERE reference_no = ? AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1", [reference_no], (err, rows) => {
        if (err) {
            console.error('Lookup Error:', err);
            return res.status(500).json({ success: false, message: 'Database error.' });
        }
        if (!rows.length || String(rows[0].email || '').trim().toLowerCase() !== email) {
            return res.status(404).json({ success: false, message: 'No booking matches that reference and email.' });
        }
        res.setHeader('Cache-Control', 'no-store');
        res.json({ success: true, booking: publicBooking(rows[0]) });
    });
});

// LOGGED-IN CUSTOMER: only the bookings of the account that is logged in
app.get('/api/my-bookings', requireUser, (req, res) => {
    db.query("SELECT * FROM bookings WHERE LOWER(TRIM(email)) = ? AND (is_deleted = 0 OR is_deleted IS NULL) ORDER BY id DESC", [req.userEmail], (err, rows) => {
        if (err) {
            console.error('My Bookings Error:', err);
            return res.status(500).json({ error: 'Database error' });
        }
        res.setHeader('Cache-Control', 'no-store');
        res.json(rows.map(publicBooking));
    });
});

// ---------------------------------------------------------------
// TIME RANGE HELPERS
// A booking is stored as its start time ("6:00 PM") + duration_hours,
// so it blocks every hour from the start until start + duration.
// The facility closes at 10:00 PM.
// ---------------------------------------------------------------
const CLOSING_HOUR = 22;

function hourOf(text) {
    const m = /(\d{1,2}):\d{2}\s*(AM|PM)/i.exec(String(text || ''));
    if (!m) return null;
    const h = parseInt(m[1], 10) % 12;
    return m[2].toUpperCase() === 'PM' ? h + 12 : h;
}

function cleanDuration(value) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? Math.min(Math.max(n, 1), 4) : 1;
}

// Calls back with an error message when the request cannot be booked, or null when it is free.
function findScheduleProblem(facility, dateStr, timeSlot, durationHours, done, excludeId) {
    const start = hourOf(timeSlot);
    if (start === null) return done(null, 'Please choose a valid start time.');
    const end = start + durationHours;

    if (end > CLOSING_HOUR) {
        return done(null, 'The facility closes at 10:00 PM.\n\nPlease choose a shorter duration or an earlier start time.');
    }

    const courtKey = courtKeyOf(facility);

    // a date the admin blocked (maintenance, event) cannot be booked, for that court or for all courts
    return db.query("SELECT reason FROM blocked_dates WHERE (court = 'all' OR court = ?) AND ? BETWEEN date_from AND date_to LIMIT 1",
        [courtKey || '', dateStr], (blErr, blRows) => {
            if (!blErr && blRows && blRows.length) {
                const why = blRows[0].reason ? ' (' + blRows[0].reason + ')' : '';
                return done(null, `This date is not available${why}.\n\nPlease choose another date.`);
            }
            checkStatus();
        });

    function checkStatus() {
    // a court the admin marked as under maintenance / occupied cannot be booked
    if (courtKey) {
        return db.query("SELECT status FROM facility_status WHERE facility_key = ?", [courtKey], (stErr, stRows) => {
            if (!stErr && stRows.length && stRows[0].status && stRows[0].status !== 'available') {
                return done(null, `This court is currently ${stRows[0].status}.\n\nPlease choose another court or try again later.`);
            }
            checkOverlap();
        });
    }
    checkOverlap();
    }

    function checkOverlap() {
        const query = `
            SELECT time_slot, duration_hours FROM bookings
            WHERE LOWER(facility) LIKE LOWER(?)
            AND booking_date = ?
            AND (is_deleted = 0 OR is_deleted IS NULL)
            AND COALESCE(booking_status, 'Pending') NOT IN ('Rejected', 'Cancelled', 'Refunded')
            AND (? IS NULL OR id <> ?)
        `;

        const skipId = excludeId ? Number(excludeId) : null;
        db.query(query, [`%${facility}%`, dateStr, skipId, skipId], (err, rows) => {
            if (err) return done(err);

            const clash = rows.some(r => {
                const s = hourOf(r.time_slot);
                if (s === null) return false;
                const e = s + Math.max(1, parseInt(r.duration_hours, 10) || 1);
                return s < end && e > start;
            });

            if (clash) {
                return done(null, `Slot Unavailable!\n\nThis schedule (${timeSlot}, ${durationHours} hour${durationHours > 1 ? 's' : ''}) for ${facility} on ${dateStr} overlaps an existing reservation.`);
            }
            done(null, null);
        });
    }
}

// ---------------------------------------------------------------
// PUBLIC AVAILABILITY CALENDAR (home page)
// Only says which start times are free. No names, emails or amounts leave the server.
//   GET /api/availability?month=2026-11
// ---------------------------------------------------------------
const START_HOURS = [8, 10, 12, 14, 16, 18, 20];
const HOUR_LABEL = h => ((h % 12) || 12) + ':00 ' + (h < 12 ? 'AM' : 'PM');
const pad2 = n => String(n).padStart(2, '0');

app.get('/api/availability', (req, res) => {
    const now = new Date();
    const todayStr = now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate());
    const monthStr = String(req.query.month || todayStr.slice(0, 7));
    const m = /^(\d{4})-(\d{2})$/.exec(monthStr);
    if (!m || +m[2] < 1 || +m[2] > 12) return res.status(400).json({ success: false, message: 'month must look like 2026-11' });

    const year = +m[1], mon = +m[2];
    const lastDay = new Date(year, mon, 0).getDate();
    const first = monthStr + '-01', last = monthStr + '-' + pad2(lastDay);

    db.query("SELECT facility_key, status FROM facility_status", (stErr, stRows) => {
        const courts = {};
        COURT_KEYS.forEach(k => { courts[k] = 'available'; });
        if (!stErr) stRows.forEach(r => { if (COURT_KEYS.includes(r.facility_key)) courts[r.facility_key] = r.status || 'available'; });

        db.query("SELECT court, date_from, date_to FROM blocked_dates WHERE date_to >= ? AND date_from <= ?", [first, last], (blkErr, blkRows) => {
        const blockedOn = (date, key) => !blkErr && (blkRows || []).some(b => (b.court === 'all' || b.court === key) &&
            String(b.date_from).split('T')[0] <= date && String(b.date_to).split('T')[0] >= date);
        db.query(
            `SELECT facility, booking_date, time_slot, duration_hours FROM bookings
             WHERE booking_date BETWEEN ? AND ?
             AND (is_deleted = 0 OR is_deleted IS NULL)
             AND COALESCE(booking_status, 'Pending') NOT IN ('Rejected', 'Cancelled', 'Refunded')`,
            [first, last],
            (err, rows) => {
                if (err) {
                    console.error('Availability error:', err);
                    return res.status(500).json({ success: false, message: 'Database error' });
                }
                const covered = {};   // 'YYYY-MM-DD|court' -> Set of hours in use
                rows.forEach(r => {
                    const key = courtKeyOf(r.facility);
                    const start = hourOf(r.time_slot);
                    if (!key || start === null) return;
                    const date = String(r.booking_date).split('T')[0];
                    const set = covered[date + '|' + key] || (covered[date + '|' + key] = new Set());
                    const dur = Math.max(1, parseInt(r.duration_hours, 10) || 1);
                    for (let h = start; h < start + dur; h++) set.add(h);
                });

                const days = {};
                const blocked = {};   // 'YYYY-MM-DD' -> { court: true } for dates the admin closed
                for (let d = 1; d <= lastDay; d++) {
                    const date = monthStr + '-' + pad2(d);
                    const day = {};
                    COURT_KEYS.forEach(k => {
                        if (blockedOn(date, k)) (blocked[date] = blocked[date] || {})[k] = true;
                        if (date < todayStr || courts[k] !== 'available' || blockedOn(date, k)) { day[k] = []; return; }
                        const used = covered[date + '|' + k];
                        day[k] = START_HOURS
                            .filter(h => !(used && used.has(h)))
                            .filter(h => date > todayStr || h > now.getHours())
                            .map(HOUR_LABEL);
                    });
                    days[date] = day;
                }
                res.setHeader('Cache-Control', 'no-store');
                const passed = START_HOURS.filter(h => h <= now.getHours()).map(HOUR_LABEL);
                res.json({ success: true, month: monthStr, today: todayStr, starts: START_HOURS.map(HOUR_LABEL), passed, courts, days, blocked });
            }
        );
        });
    });
});

// CHECK AVAILABILITY ENDPOINT (looks at the whole start-to-end range, not only the start time)
app.post('/api/bookings/check-availability', (req, res) => {
    const { facility, booking_date, time_slot } = req.body;
    const cleanDate = String(booking_date).trim().split('T')[0];
    const duration = cleanDuration(req.body.duration_hours);

    findScheduleProblem(facility, cleanDate, time_slot, duration, (err, problem) => {
        if (err) {
            console.error('Check Availability Error:', err);
            return res.status(500).json({ available: false, message: 'Database error checking availability' });
        }
        if (problem) return res.json({ available: false, message: problem });
        res.json({ available: true, message: 'Slot is available!' });
    });
});

// CREATE NEW BOOKING (WITH DETAILED LOGGING)
app.post('/api/bookings', limitBooking, (req, res) => {
    const {
        reference_no,
        payment_ref,
        fullname,
        email,
        phone,
        address,
        purpose,
        organization,
        facility,
        booking_date,
        time_slot,
        amount,
        payment_proof
    } = req.body;

    const cleanDateStr = String(booking_date || '').trim().split('T')[0];
    const duration = cleanDuration(req.body.duration_hours);

    const bad = (message) => res.status(400).json({ success: false, message });
    if (!consentGiven(req.body)) return bad(CONSENT_MSG);
    const nameClean = String(fullname || '').trim().replace(/\s+/g, ' ');
    const emailClean = String(email || '').trim();
    const phoneClean = String(phone || '').trim();
    const courtKey = courtKeyOf(facility);

    if (!/^[A-Za-z\u00C0-\u024F][A-Za-z\u00C0-\u024F .'\-]{0,98}$/.test(nameClean)) return bad('Please enter a valid full name (letters only).');
    if (!EMAIL_OK.test(emailClean) || emailClean.length > 255) return bad('Please enter a valid email address.');
    if (!PH_PHONE.test(phoneClean) && phoneClean !== 'N/A') return bad('Please enter a valid Philippine mobile number (09XXXXXXXXX).');
    if (!courtKey) return bad('Please choose a valid facility.');
    if (!TIME_SLOT_CHOICES.includes(String(time_slot || '').trim())) return bad('Please choose a valid start time.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDateStr) || Number.isNaN(Date.parse(cleanDateStr + 'T00:00:00Z'))
        || new Date(cleanDateStr + 'T00:00:00Z').toISOString().slice(0, 10) !== cleanDateStr) {
        return bad('Please choose a valid reservation date.');
    }
    const nowCheck = new Date();
    const todayCheck = todayText();
    if (cleanDateStr < todayCheck) return bad('That date has already passed. Please choose today or a later date.');
    if (cleanDateStr === todayCheck && hourOf(time_slot) <= nowCheck.getHours()) return bad('That start time has already passed. Please choose a later time.');
    const lastDay = new Date(nowCheck.getFullYear() + 1, nowCheck.getMonth(), nowCheck.getDate());
    if (cleanDateStr > lastDay.getFullYear() + '-' + pad2(lastDay.getMonth() + 1) + '-' + pad2(lastDay.getDate())) return bad('Reservations open up to one year ahead.');
    if (!String(reference_no || '').trim()) return bad('Missing reference number.');

    const amountServer = RATES[courtKey] * duration;

    const insertQuery = `
        INSERT INTO bookings (reference_no, payment_ref, fullname, email, phone, address, purpose, organization, facility, booking_date, time_slot, duration_hours, amount, payment_proof, booking_status, is_deleted)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Pending', 0)
    `;

    const proof = readProof(payment_proof);
    if (!proof) {
        return res.status(400).json({ success: false, message: 'Please upload a clear screenshot of your payment (JPG, PNG or WebP).' });
    }

    const proceed = () => {
        withLock(courtKey + '|' + cleanDateStr, (release) => {
            findScheduleProblem(facility, cleanDateStr, time_slot, duration, (checkErr, problem) => {
                if (checkErr) {
                    release();
                    console.error('Booking Availability Error:', checkErr);
                    return res.status(500).json({ success: false, message: 'Database error checking availability.' });
                }
                if (problem) { release(); return res.status(409).json({ success: false, message: problem }); }

                let proofFile;
                try {
                    proofFile = saveProof(proof, reference_no);
                } catch (saveErr) {
                    release();
                    console.error('Save Screenshot Error:', saveErr);
                    return res.status(500).json({ success: false, message: 'Could not save the payment screenshot. Please try again.' });
                }

                db.query(insertQuery, [
                    String(reference_no).trim().slice(0, 100),
                    String(payment_ref || 'N/A').trim().slice(0, 100),
                    nameClean,
                    emailClean,
                    phoneClean,
                    String(address || 'N/A').trim().slice(0, 255),
                    String(purpose || 'N/A').trim().slice(0, 100),
                    String(organization || 'N/A').trim().slice(0, 100),
                    facility,
                    cleanDateStr,
                    String(time_slot).trim(),
                    duration,
                    amountServer,
                    proofFile
                ], (err, result) => {
                    release();
                    if (err) {
                        fs.unlink(path.join(UPLOAD_DIR, proofFile), () => {});
                        console.error('❌ Insert Booking Error Details:', err);
                        return res.status(500).json({ success: false, message: 'Failed to create booking: ' + err.sqlMessage });
                    }
                    console.log(`✅ [SUCCESS] New Booking Inserted into MySQL! ID: ${result.insertId} | Ref: ${reference_no} | ${time_slot} x ${duration}h`);
                    mailer.notify('received', {
                        reference_no, fullname, email, facility, booking_date: cleanDateStr,
                        time_slot, duration_hours: duration, amount: amountServer
                    });
                    if (consentCols.bookings) db.query('UPDATE bookings SET privacy_consent_at = NOW() WHERE id = ?', [result.insertId], () => {});
                    res.json({ success: true, id: result.insertId, reference_no });
                });
            });
        });
    };

    db.query("SELECT 1 FROM users WHERE LOWER(email) = LOWER(?) AND disabled = 1 AND (role IS NULL OR role <> 'admin') LIMIT 1", [emailClean], (blockErr, blocked) => {
        if (blockErr) console.error('Disabled-account check skipped:', blockErr.message);
        else if (blocked && blocked.length) {
            return res.status(403).json({ success: false, message: 'This email belongs to an account that has been disabled, so new bookings cannot be made with it. Please contact Moldex Realty for help.' });
        }
        proceed();
    });
});

// UPDATE BOOKING STATUS (Approve / Reject / Cancel / Refund) - admin only
app.put('/api/bookings/:id', requireAdmin, (req, res) => {
    const bookingId = Number(req.params.id);
    const booking_status = String((req.body || {}).booking_status || '').trim();

    if (!BOOKING_STATUSES.includes(booking_status)) {
        return res.status(400).json({ success: false, message: 'Unknown status.' });
    }

    db.query("SELECT * FROM bookings WHERE id = ? AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1", [bookingId], (findErr, found) => {
        if (findErr) {
            console.error('Update Status Lookup Error:', findErr);
            return res.status(500).json({ success: false, message: 'Failed to update status.' });
        }
        const before = found && found[0];
        if (!before) return res.status(404).json({ success: false, message: 'Booking not found.' });
        const previous = before.booking_status || 'Pending';

        if (previous === booking_status) return res.json({ success: true });

        if (previous === 'Refunded' && booking_status !== 'Refunded') {
            return res.status(400).json({ success: false, message: 'A refunded booking is closed. Ask the customer to book again.' });
        }
        if (booking_status === 'Refunded' && !['Rejected', 'Cancelled', 'Approved', 'Cancel Requested'].includes(previous)) {
            return res.status(400).json({ success: false, message: 'Only a rejected or cancelled booking can be marked as refunded.' });
        }

        const reviving = DEAD_STATUSES.includes(previous) && !DEAD_STATUSES.includes(booking_status);
        const apply = (release) => {
            db.query("UPDATE bookings SET booking_status = ? WHERE id = ?", [booking_status, bookingId], (err) => {
                if (release) release();
                if (err) {
                    console.error('Update Status Error:', err);
                    return res.status(500).json({ success: false, message: 'Failed to update status.' });
                }
                if (booking_status !== 'Approved') {
                    db.query("UPDATE bookings SET reschedule_date = NULL, reschedule_time = NULL WHERE id = ?", [bookingId], () => {});
                }
                if (booking_status === 'Cancelled' && previous !== 'Cancel Requested') {
                    db.query("UPDATE bookings SET cancelled_by = 'admin' WHERE id = ?", [bookingId], () => {});
                }

                let kind = null;
                if (booking_status === 'Approved' && previous === 'Pending') kind = 'approved';
                else if (booking_status === 'Approved' && previous === 'Cancel Requested') kind = 'cancel_kept';
                else if (booking_status === 'Rejected') kind = 'rejected';
                else if (booking_status === 'Cancelled' && previous === 'Cancel Requested') kind = 'cancel_accepted';
                else if (booking_status === 'Refunded') kind = 'refunded';
                if (kind) mailer.notify(kind, before);
                res.json({ success: true });
            });
        };

        if (!reviving) return apply();

        const reviveDate = String(before.booking_date).split('T')[0];
        withLock((courtKeyOf(before.facility) || 'other') + '|' + reviveDate, (release) => {
            findScheduleProblem(before.facility, reviveDate, before.time_slot,
                Math.max(1, parseInt(before.duration_hours, 10) || 1), (checkErr, problem) => {
                    if (checkErr) {
                        release();
                        console.error('Update Status Availability Error:', checkErr);
                        return res.status(500).json({ success: false, message: 'Database error checking availability.' });
                    }
                    if (problem) {
                        release();
                        return res.status(409).json({ success: false, message: 'Cannot bring this booking back: its schedule is no longer free.\n' + problem.replace(/^⚠️\s*/, '') });
                    }
                    apply(release);
                }, before.id);
        });
    });
});

// CUSTOMER CANCEL REQUEST (guest via reference code + email, or logged-in customer)
app.post('/api/bookings/cancel-request', limitRequests, (req, res) => {
    const reference_no = String(req.body.reference_no || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();

    if (!reference_no || !email) {
        return res.status(400).json({ success: false, message: 'Reference code and email are required.' });
    }

    const find = "SELECT * FROM bookings WHERE reference_no = ? AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1";
    db.query(find, [reference_no], (err, rows) => {
        if (err) {
            console.error('Cancel Lookup Error:', err);
            return res.status(500).json({ success: false, message: 'Database error.' });
        }
        if (!rows.length || String(rows[0].email || '').trim().toLowerCase() !== email) {
            return res.status(404).json({ success: false, message: 'No booking matches that reference code and email.' });
        }

        const b = rows[0];
        const status = b.booking_status || 'Pending';
        const now = new Date();
        const today = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
        const playDate = String(b.booking_date).split('T')[0];

        let next = null;
        if (status === 'Pending' && playDate >= today) next = 'Cancelled';
        else if (status === 'Approved' && playDate > today) next = 'Cancel Requested';

        if (!next) {
            return res.status(400).json({
                success: false,
                message: status === 'Pending' || status === 'Approved'
                    ? 'This reservation can no longer be cancelled online because its date has arrived or passed.'
                    : 'This reservation cannot be cancelled (current status: ' + status + ').'
            });
        }

        db.query("UPDATE bookings SET booking_status = ?, cancelled_by = 'customer', reschedule_date = NULL, reschedule_time = NULL WHERE id = ? AND booking_status = ?", [next, b.id, status], (err2, result) => {
            if (err2) {
                console.error('Cancel Update Error:', err2);
                return res.status(500).json({ success: false, message: 'Could not save the cancellation.' });
            }
            if (!result.affectedRows) {
                return res.status(409).json({ success: false, message: 'The reservation changed in the meantime. Please refresh.' });
            }
            mailer.notify(next === 'Cancelled' ? 'cancel_done' : 'cancel_received', rows[0]);
            res.json({ success: true, status: next });
        });
    });
});

// CUSTOMER RESCHEDULE REQUEST
const MAX_RESCHEDULES = 1;

function todayText() {
    const now = new Date();
    return now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
}

app.post('/api/bookings/reschedule-request', limitRequests, (req, res) => {
    const reference_no = String(req.body.reference_no || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const newDate = String(req.body.booking_date || '').trim().split('T')[0];
    const newTime = String(req.body.time_slot || '').trim();

    if (!reference_no || !email) {
        return res.status(400).json({ success: false, message: 'Reference code and email are required.' });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(newDate) || !TIME_SLOT_CHOICES.includes(newTime)) {
        return res.status(400).json({ success: false, message: 'Please choose a valid new date and time.' });
    }

    const find = "SELECT * FROM bookings WHERE reference_no = ? AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1";
    db.query(find, [reference_no], (err, rows) => {
        if (err) {
            console.error('Reschedule Lookup Error:', err);
            return res.status(500).json({ success: false, message: 'Database error.' });
        }
        if (!rows.length || String(rows[0].email || '').trim().toLowerCase() !== email) {
            return res.status(404).json({ success: false, message: 'No booking matches that reference code and email.' });
        }

        const b = rows[0];
        const today = todayText();
        const playDate = String(b.booking_date).split('T')[0];
        const status = b.booking_status || 'Pending';

        if (status !== 'Approved') {
            return res.status(400).json({ success: false, message: 'Only an approved reservation can be rescheduled.' });
        }
        if (playDate <= today) {
            return res.status(400).json({ success: false, message: 'This reservation can no longer be rescheduled because its date has arrived or passed.' });
        }
        if (b.reschedule_date) {
            return res.status(400).json({ success: false, message: 'You already have a reschedule request waiting for the administrator.' });
        }
        if ((parseInt(b.reschedule_count, 10) || 0) >= MAX_RESCHEDULES) {
            return res.status(400).json({ success: false, message: 'This reservation was already rescheduled once. Please contact the management for more changes.' });
        }
        if (newDate <= today) {
            return res.status(400).json({ success: false, message: 'The new date must be after today.' });
        }
        if (newDate === playDate && newTime === b.time_slot) {
            return res.status(400).json({ success: false, message: 'That is your current schedule. Please pick a different date or time.' });
        }

        const duration = Math.max(1, parseInt(b.duration_hours, 10) || 1);
        findScheduleProblem(b.facility, newDate, newTime, duration, (checkErr, problem) => {
            if (checkErr) {
                console.error('Reschedule Availability Error:', checkErr);
                return res.status(500).json({ success: false, message: 'Database error checking availability.' });
            }
            if (problem) return res.status(409).json({ success: false, message: problem });

            db.query(
                "UPDATE bookings SET reschedule_date = ?, reschedule_time = ? WHERE id = ? AND booking_status = 'Approved' AND reschedule_date IS NULL",
                [newDate, newTime, b.id],
                (err2, result) => {
                    if (err2) {
                        console.error('Reschedule Save Error:', err2);
                        return res.status(500).json({ success: false, message: 'Could not save the request.' });
                    }
                    if (!result.affectedRows) {
                        return res.status(409).json({ success: false, message: 'The reservation changed in the meantime. Please refresh.' });
                    }
                    mailer.notify('resched_received', b, { date: newDate, time: newTime });
                    res.json({ success: true, reschedule_date: newDate, reschedule_time: newTime });
                }
            );
        }, b.id);
    });
});

// ADMIN: approve (move the booking) or decline a reschedule request
app.post('/api/bookings/:id/reschedule-decision', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    const decision = String((req.body || {}).decision || '').toLowerCase();
    if (!['approve', 'decline'].includes(decision)) {
        return res.status(400).json({ success: false, message: 'Decision must be approve or decline.' });
    }

    db.query("SELECT * FROM bookings WHERE id = ? AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1", [id], (err, rows) => {
        if (err) {
            console.error('Reschedule Decision Lookup Error:', err);
            return res.status(500).json({ success: false, message: 'Database error.' });
        }
        const b = rows && rows[0];
        if (!b || !b.reschedule_date) {
            return res.status(404).json({ success: false, message: 'There is no reschedule request for this booking.' });
        }

        if (decision === 'decline') {
            return db.query("UPDATE bookings SET reschedule_date = NULL, reschedule_time = NULL WHERE id = ?", [id], (err2) => {
                if (err2) return res.status(500).json({ success: false, message: 'Could not save the decision.' });
                mailer.notify('resched_declined', b);
                res.json({ success: true, decision });
            });
        }

        if ((b.booking_status || 'Pending') !== 'Approved') {
            return res.status(400).json({ success: false, message: 'Only an approved booking can be moved.' });
        }

        const newDate = String(b.reschedule_date).split('T')[0];
        const duration = Math.max(1, parseInt(b.duration_hours, 10) || 1);
        withLock((courtKeyOf(b.facility) || 'other') + '|' + newDate, (release) => {
            findScheduleProblem(b.facility, newDate, b.reschedule_time, duration, (checkErr, problem) => {
                if (checkErr) {
                    release();
                    console.error('Reschedule Decision Availability Error:', checkErr);
                    return res.status(500).json({ success: false, message: 'Database error checking availability.' });
                }
                if (problem) { release(); return res.status(409).json({ success: false, message: problem }); }

                db.query(
                    "UPDATE bookings SET booking_date = ?, time_slot = ?, reschedule_count = COALESCE(reschedule_count, 0) + 1, reschedule_date = NULL, reschedule_time = NULL WHERE id = ?",
                    [newDate, b.reschedule_time, id],
                    (err3) => {
                        release();
                        if (err3) {
                            console.error('Reschedule Apply Error:', err3);
                            return res.status(500).json({ success: false, message: 'Could not move the booking.' });
                        }
                        mailer.notify('resched_approved', b, { date: newDate, time: b.reschedule_time });
                        res.json({ success: true, decision, booking_date: newDate, time_slot: b.reschedule_time });
                    }
                );
            }, id);
        });
    });
});

// SOFT DELETE ENDPOINT
app.delete('/api/bookings/:id', requireAdmin, (req, res) => {
    const bookingId = req.params.id;
    const query = "UPDATE bookings SET is_deleted = 1 WHERE id = ?";

    db.query(query, [bookingId], (err, result) => {
        if (err) {
            console.error('Soft Delete Error:', err);
            return res.status(500).json({ success: false, message: 'Failed to soft delete booking.' });
        }
        res.json({ success: true, message: 'Booking soft deleted successfully!' });
    });
});

// REAL USER REGISTER (WITH BCRYPT PASSWORD HASHING - ORGANIZATION REMOVED)
app.post('/api/register', limitAccount, async (req, res) => {
    const { email, password, firstName, lastName, phone, address } = req.body || {};

    if (!consentGiven(req.body)) return res.json({ success: false, message: CONSENT_MSG });

    const emailClean = String(email || '').trim();
    const nameOk = v => !String(v || '').trim() || /^[A-Za-z\u00C0-\u024F][A-Za-z\u00C0-\u024F .'\-]{0,98}$/.test(String(v).trim());
    if (!EMAIL_OK.test(emailClean) || emailClean.length > 255) return res.json({ success: false, message: 'Please enter a valid email address.' });
    if (typeof password !== 'string' || password.length < 6 || password.length > 72) return res.json({ success: false, message: 'Your password must be 6 to 72 characters.' });
    if (!String(firstName || '').trim() || !nameOk(firstName) || !nameOk(lastName)) return res.json({ success: false, message: 'Please enter a valid first and last name (letters only).' });
    const phoneClean = String(phone || 'N/A').trim();
    if (phoneClean !== 'N/A' && !PH_PHONE.test(phoneClean)) return res.json({ success: false, message: 'Please enter a valid Philippine mobile number (09XXXXXXXXX).' });

    try {
        const checkQuery = "SELECT * FROM users WHERE email = ?";
        db.query(checkQuery, [emailClean], async (err, results) => {
            if (err) {
                console.error('Check User Error:', err);
                return res.status(500).json({ success: false, message: 'Database error' });
            }
            if (results.length > 0) {
                return res.json({ success: false, message: 'Email is already registered.' });
            }

            const saltRounds = 10;
            const hashedPassword = await bcrypt.hash(password, saltRounds);

            const insertQuery = `
                INSERT INTO users (email, password, firstName, lastName, phone, address, role)
                VALUES (?, ?, ?, ?, ?, ?, 'customer')
            `;
            db.query(insertQuery, [
                emailClean,
                hashedPassword,
                String(firstName || '').trim(),
                String(lastName || '').trim(),
                phoneClean,
                String(address || 'N/A').trim().slice(0, 255) || 'N/A'
            ], (err2, result) => {
                if (err2) {
                    console.error('Registration Insert Error:', err2);
                    return res.status(500).json({ success: false, message: 'Failed to register: ' + err2.sqlMessage });
                }
                if (consentCols.users) db.query('UPDATE users SET privacy_consent_at = NOW() WHERE id = ?', [result.insertId], () => {});
                res.json({ success: true, message: 'Account created successfully in MySQL!' });
            });
        });
    } catch (hashErr) {
        console.error('Hashing Error:', hashErr);
        res.status(500).json({ success: false, message: 'Internal server error during registration.' });
    }
});

// REAL USER & ADMIN LOGIN (BCRYPT + LOCK AFTER 3 WRONG PASSWORDS)
app.post('/api/login', limitAccount, (req, res) => {
    const email = String((req.body || {}).email || '').trim();
    const password = String((req.body || {}).password || '');
    if (!email || !password) {
        return res.json({ success: false, message: 'Please enter your email and password.' });
    }
    const emailKey = email.toLowerCase();
    const key = emailKey + '|' + (req.ip || '');

    let slot = loginAttempts[key];
    if (slot && slot.lockedUntil && slot.lockedUntil <= Date.now()) { delete loginAttempts[key]; slot = null; }
    if (!slot) slot = loginAttempts[key] = { count: 0, lockedUntil: 0 };

    if (slot.lockedUntil > Date.now()) {
        const mins = Math.ceil((slot.lockedUntil - Date.now()) / 60000);
        return res.json({
            success: false,
            message: 'Security Alert: You entered incorrect credentials 3 times in a row. Please try again in ' + mins + ' minute' + (mins > 1 ? 's' : '') + ', or use "Forgot password".'
        });
    }

    const failed = () => {
        slot.count += 1;
        const remaining = LOGIN_MAX_TRIES - slot.count;
        if (remaining <= 0) slot.lockedUntil = Date.now() + LOGIN_LOCK_MS;
        return res.json({
            success: false,
            message: `Invalid email or password. ${remaining > 0 ? remaining + ' attempt(s) remaining.' : 'Warning: 3 consecutive failed login attempts recorded. Login is paused for 5 minutes.'}`
        });
    };

    db.query("SELECT * FROM users WHERE email = ?", [email], async (err, results) => {
        if (err) {
            console.error('Login Error:', err);
            return res.status(500).json({ success: false, message: 'Database error' });
        }
        if (results.length === 0) return failed();

        const user = results[0];
        let match = false;
        try { match = await bcrypt.compare(password, user.password); } catch (e) { match = false; }
        if (!match) return failed();

        if (Number(user.disabled) === 1) {
            return res.json({ success: false, message: 'This account has been disabled. Please contact Moldex Realty for help.' });
        }

        const isAdmin = user.role === 'admin';
        const adminPortal = String((req.body || {}).portal || '') === 'admin';
        /* two separate doors: administrators use /admin-login, customers use /login */
        if (isAdmin && !adminPortal) {
            return res.json({ success: false, message: 'This is an administrator account. Please sign in through the administrator login page.', useAdminLogin: true });
        }
        if (!isAdmin && adminPortal) return failed();

        delete loginAttempts[key];

        res.json({
            success: true,
            token: isAdmin ? issueAdminToken(user.email) : undefined,
            userToken: isAdmin ? undefined : issueUserToken(user.email),
            user: {
                email: user.email,
                firstName: user.firstName,
                lastName: user.lastName,
                phone: user.phone,
                address: user.address,
                role: user.role || 'customer'
            }
        });
    });
});

// ---------------------------------------------------------------
// FORGOT PASSWORD (6-digit code sent by email, kept in memory for 10 minutes)
// ---------------------------------------------------------------
const resetCodes = new Map();
const RESET_MINUTES = 10, RESET_MAX_TRIES = 5, RESET_COOLDOWN_MS = 60 * 1000;

app.post('/api/forgot-password/request', limitReset, (req, res) => {
    const email = String((req.body || {}).email || '').toLowerCase().trim();
    const generic = { success: true, message: 'If that email has an account, a 6-digit code was sent. It works for ' + RESET_MINUTES + ' minutes.' };
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        return res.json({ success: false, message: 'Please enter a valid email address.' });
    }
    const old = resetCodes.get(email);
    if (old && Date.now() - old.last < RESET_COOLDOWN_MS) {
        const wait = Math.ceil((RESET_COOLDOWN_MS - (Date.now() - old.last)) / 1000);
        return res.json({ success: false, message: 'Please wait ' + wait + ' seconds before asking for another code.' });
    }
    db.query("SELECT email, firstName, role FROM users WHERE email = ?", [email], (err, rows) => {
        if (err) {
            console.error('Forgot password lookup error:', err);
            return res.status(500).json({ success: false, message: 'Database error' });
        }
        if (!rows.length || rows[0].role === 'admin') return res.json(generic);
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
        resetCodes.set(email, { code, expires: Date.now() + RESET_MINUTES * 60 * 1000, tries: 0, last: Date.now() });
        const sent = mailer.sendResetCode(rows[0].email, rows[0].firstName, code);
        if (!sent) console.log('[Forgot password] Email is not available. Code for ' + email + ': ' + code);
        res.json(generic);
    });
});

app.post('/api/forgot-password/reset', limitReset, (req, res) => {
    const body = req.body || {};
    const email = String(body.email || '').toLowerCase().trim();
    const code = String(body.code || '').trim();
    const newPassword = String(body.newPassword || '');
    const bad = { success: false, message: 'That code is wrong or has expired. Please ask for a new one.' };

    if (newPassword.length < 6) {
        return res.json({ success: false, message: 'Your new password must be at least 6 characters.' });
    }
    const entry = resetCodes.get(email);
    if (!entry || entry.expires < Date.now() || entry.tries >= RESET_MAX_TRIES) {
        resetCodes.delete(email);
        return res.json(bad);
    }
    const a = Buffer.from(entry.code), b = Buffer.from(code.padEnd(entry.code.length).slice(0, entry.code.length));
    if (code.length !== entry.code.length || !crypto.timingSafeEqual(a, b)) {
        entry.tries += 1;
        const left = RESET_MAX_TRIES - entry.tries;
        if (left <= 0) resetCodes.delete(email);
        return res.json({ success: false, message: left > 0 ? 'Wrong code. ' + left + ' attempt(s) left.' : 'Too many wrong codes. Please ask for a new one.' });
    }
    bcrypt.hash(newPassword, 10).then((hash) => {
        db.query("UPDATE users SET password = ? WHERE email = ? AND (role IS NULL OR role <> 'admin')", [hash, email], (err, result) => {
            if (err) {
                console.error('Forgot password update error:', err);
                return res.status(500).json({ success: false, message: 'Database error' });
            }
            if (!result.affectedRows) return res.json(bad);
            resetCodes.delete(email);
            clearAttempts(email);
            res.json({ success: true, message: 'Password changed. You can log in now.' });
        });
    }).catch((e) => {
        console.error('Forgot password hash error:', e);
        res.status(500).json({ success: false, message: 'Internal server error.' });
    });
});

// UPDATE OWN ACCOUNT DETAILS (Settings)
app.put('/api/users/update', async (req, res) => {
    const { email, password, firstName, lastName, phone, address } = req.body || {};

    const clean = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
    const first = clean(firstName, 60);
    const last = clean(lastName, 60);
    const tel = clean(phone, 20);
    const addr = clean(address, 255);

    if (!email || !password) {
        return res.json({ success: false, message: 'Please enter your current password to save changes.' });
    }
    if (!first) {
        return res.json({ success: false, message: 'First name is required.' });
    }
    if (tel && !/^[0-9+()\-\s]{7,20}$/.test(tel)) {
        return res.json({ success: false, message: 'Please enter a valid contact number.' });
    }

    db.query('SELECT * FROM users WHERE email = ?', [email], async (err, results) => {
        if (err) {
            console.error('Update Profile Lookup Error:', err);
            return res.status(500).json({ success: false, message: 'Database error' });
        }
        if (results.length === 0) {
            return res.json({ success: false, message: 'Account not found.' });
        }

        const match = await bcrypt.compare(String(password), results[0].password);
        if (!match) {
            return res.json({ success: false, message: 'Incorrect password. Your details were not changed.' });
        }

        const sql = 'UPDATE users SET firstName = ?, lastName = ?, phone = ?, address = ? WHERE email = ?';
        db.query(sql, [first, last, tel || 'N/A', addr || 'N/A', email], (err2) => {
            if (err2) {
                console.error('Update Profile Error:', err2);
                return res.status(500).json({ success: false, message: 'Could not save your details.' });
            }
            res.json({
                success: true,
                message: 'Your details were updated.',
                user: { email, firstName: first, lastName: last, phone: tel || 'N/A', address: addr || 'N/A' }
            });
        });
    });
});

app.get('/api/users/count', requireAdmin, (req, res) => {
    const query = "SELECT COUNT(*) AS total FROM users WHERE role IS NULL OR role <> 'admin'";
    db.query(query, (err, results) => {
        if (err) {
            console.error('Count Users Error:', err);
            return res.status(500).json({ error: err.message });
        }
        res.json({ total: results[0].total });
    });
});

// ADMIN: USERS TAB
app.get('/api/admin/users', requireAdmin, (req, res) => {
    const sql = `
        SELECT u.id, u.email, u.firstName, u.lastName, u.phone, u.created_at,
               COALESCE(u.disabled, 0) AS disabled,
               (SELECT COUNT(*) FROM bookings b
                 WHERE LOWER(b.email) = LOWER(u.email) AND b.is_deleted = 0) AS booking_count,
               (SELECT COUNT(*) FROM bookings b
                 WHERE LOWER(b.email) = LOWER(u.email) AND b.is_deleted = 0
                   AND b.booking_status IN ('Pending', 'Approved')) AS active_count,
               (SELECT MAX(b.booking_date) FROM bookings b
                 WHERE LOWER(b.email) = LOWER(u.email) AND b.is_deleted = 0) AS last_booking
        FROM users u
        WHERE u.role IS NULL OR u.role <> 'admin'
        ORDER BY u.created_at DESC, u.id DESC`;
    db.query(sql, (err, rows) => {
        if (err) {
            console.error('Admin users list error:', err);
            return res.status(500).json({ success: false, message: 'Database error' });
        }
        res.json(rows.map(r => ({
            id: r.id,
            email: r.email,
            firstName: r.firstName,
            lastName: r.lastName,
            phone: r.phone,
            created_at: r.created_at,
            disabled: Number(r.disabled) === 1,
            booking_count: Number(r.booking_count) || 0,
            active_count: Number(r.active_count) || 0,
            last_booking: r.last_booking || null
        })));
    });
});

app.put('/api/admin/users/:id/disabled', requireAdmin, (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ success: false, message: 'Invalid user.' });
    const disable = (req.body || {}).disabled === true || (req.body || {}).disabled === 1;
    db.query('SELECT email, role FROM users WHERE id = ?', [id], (err, rows) => {
        if (err) { console.error('Disable user error:', err); return res.status(500).json({ success: false, message: 'Database error' }); }
        if (!rows.length) return res.status(404).json({ success: false, message: 'User not found.' });
        if (rows[0].role === 'admin') return res.status(403).json({ success: false, message: 'Admin accounts cannot be changed here.' });
        const email = String(rows[0].email || '').trim().toLowerCase();
        db.query('UPDATE users SET disabled = ? WHERE id = ?', [disable ? 1 : 0, id], (err2) => {
            if (err2) { console.error('Disable user error:', err2); return res.status(500).json({ success: false, message: 'Database error' }); }
            if (disable) for (const [t, v] of userTokens) if (v.email === email) userTokens.delete(t);
            res.json({ success: true, disabled: disable });
        });
    });
});

// ---------------------------------------------------------------
// ADMIN: ADMINISTRATOR ACCOUNTS (an admin can add another admin; customers can never become admin)
// ---------------------------------------------------------------
app.get('/api/admin/admins', requireAdmin, (req, res) => {
    db.query("SELECT id, email, firstName, lastName, COALESCE(disabled, 0) AS disabled, created_at FROM users WHERE role = 'admin' ORDER BY id ASC", (err, rows) => {
        if (err) { console.error('Admin list error:', err); return res.status(500).json({ success: false, message: 'Database error' }); }
        res.json({
            success: true,
            me: req.adminEmail,
            admins: rows.map(r => ({ id: r.id, email: r.email, firstName: r.firstName, lastName: r.lastName, disabled: Number(r.disabled) === 1, created_at: r.created_at }))
        });
    });
});

app.post('/api/admin/admins', requireAdmin, async (req, res) => {
    const b = req.body || {};
    const firstName = String(b.firstName || '').trim().slice(0, 100);
    const lastName = String(b.lastName || '').trim().slice(0, 100);
    const email = String(b.email || '').trim().toLowerCase();
    const password = String(b.password || '');
    if (!firstName) return res.status(400).json({ success: false, message: 'Please enter the first name.' });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ success: false, message: 'Please enter a valid email address.' });
    if (password.length < 8) return res.status(400).json({ success: false, message: 'The temporary password must be at least 8 characters.' });
    db.query('SELECT id FROM users WHERE LOWER(TRIM(email)) = ?', [email], async (err, rows) => {
        if (err) { console.error('Add admin error:', err); return res.status(500).json({ success: false, message: 'Database error' }); }
        if (rows.length) return res.status(409).json({ success: false, message: 'That email already has an account. Use a different email for the new administrator.' });
        try {
            const hash = await bcrypt.hash(password, 10);
            db.query("INSERT INTO users (email, password, firstName, lastName, role) VALUES (?, ?, ?, ?, 'admin')", [email, hash, firstName, lastName], (err2) => {
                if (err2) { console.error('Add admin error:', err2); return res.status(500).json({ success: false, message: 'Database error' }); }
                res.json({ success: true, message: 'Administrator account created. Give them the email and temporary password, and ask them to change it after the first login.' });
            });
        } catch (e) {
            console.error('Add admin error:', e);
            res.status(500).json({ success: false, message: 'Could not create the account.' });
        }
    });
});

app.put('/api/admin/admins/:id/disabled', requireAdmin, (req, res) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ success: false, message: 'Invalid account.' });
    const disable = (req.body || {}).disabled === true || (req.body || {}).disabled === 1;
    db.query("SELECT email, role FROM users WHERE id = ?", [id], (err, rows) => {
        if (err) { console.error('Admin status error:', err); return res.status(500).json({ success: false, message: 'Database error' }); }
        if (!rows.length || rows[0].role !== 'admin') return res.status(404).json({ success: false, message: 'Administrator not found.' });
        const email = String(rows[0].email || '').trim().toLowerCase();
        if (disable && email === req.adminEmail) return res.status(400).json({ success: false, message: 'You cannot disable your own account.' });
        db.query('UPDATE users SET disabled = ? WHERE id = ?', [disable ? 1 : 0, id], (err2) => {
            if (err2) { console.error('Admin status error:', err2); return res.status(500).json({ success: false, message: 'Database error' }); }
            if (disable) for (const [t, owner] of adminTokenOwner) if (owner === email) { adminTokens.delete(t); adminTokenOwner.delete(t); }
            res.json({ success: true, disabled: disable });
        });
    });
});

app.post('/api/admin/change-password', requireAdmin, limitAccount, (req, res) => {
    const current = String((req.body || {}).currentPassword || '');
    const next = String((req.body || {}).newPassword || '');
    if (!current || !next) return res.status(400).json({ success: false, message: 'Please fill in both passwords.' });
    if (next.length < 8) return res.status(400).json({ success: false, message: 'The new password must be at least 8 characters.' });
    if (next === current) return res.status(400).json({ success: false, message: 'The new password must be different from the current one.' });
    db.query("SELECT id, password FROM users WHERE LOWER(TRIM(email)) = ? AND role = 'admin'", [req.adminEmail], async (err, rows) => {
        if (err) { console.error('Admin password error:', err); return res.status(500).json({ success: false, message: 'Database error' }); }
        if (!rows.length) return res.status(404).json({ success: false, message: 'Account not found. Please log in again.' });
        let ok = false;
        try { ok = await bcrypt.compare(current, rows[0].password); } catch (e) { ok = false; }
        if (!ok) return res.status(400).json({ success: false, message: 'The current password is not correct.' });
        try {
            const hash = await bcrypt.hash(next, 10);
            db.query('UPDATE users SET password = ? WHERE id = ?', [hash, rows[0].id], (err2) => {
                if (err2) { console.error('Admin password error:', err2); return res.status(500).json({ success: false, message: 'Database error' }); }
                res.json({ success: true, message: 'Password changed.' });
            });
        } catch (e) {
            res.status(500).json({ success: false, message: 'Could not change the password.' });
        }
    });
});

// Clean URLs: redirect /index.html -> / and /page.html -> /page
app.use((req, res, next) => {
    if (req.method === 'GET') {
        // the part after "?" must be kept: booking.html?facility=tennis is how a court's Book button tells the page which court was chosen
        const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
        if (req.path === '/index.html') {
            return res.redirect(302, '/' + qs);
        }
        if (req.path.endsWith('.html')) {
            return res.redirect(302, req.path.slice(0, -5) + qs);
        }
    }
    next();
});

app.use(express.static(__dirname, { index: 'index.html', extensions: ['html'] })); // index is named on purpose: the logo links to "/"

console.log('Payment screenshots are saved in: ' + UPLOAD_DIR);

// ---------------------------------------------------------------
// SCHEDULE TOOLS (admin): blocked dates, walk-in / phone bookings, day-before reminders
// ---------------------------------------------------------------
function setupBlockedDates() {
    db.query(`CREATE TABLE IF NOT EXISTS blocked_dates (
        id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        court VARCHAR(20) NOT NULL DEFAULT 'all',
        date_from DATE NOT NULL,
        date_to DATE NOT NULL,
        reason VARCHAR(150) NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        KEY idx_blocked_dates (date_from, date_to)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`, (err) => { if (err) console.error('Could not create blocked_dates:', err); });
}

const DATE_OK = /^\d{4}-\d{2}-\d{2}$/;

app.get('/api/admin/blocks', requireAdmin, (req, res) => {
    db.query("SELECT id, court, date_from, date_to, reason FROM blocked_dates WHERE date_to >= ? ORDER BY date_from ASC", [todayText()], (err, rows) => {
        if (err) { console.error('Blocks list error:', err); return res.status(500).json({ success: false, message: 'Database error.' }); }
        res.json(rows.map(r => ({ id: r.id, court: r.court, date_from: String(r.date_from).split('T')[0], date_to: String(r.date_to).split('T')[0], reason: r.reason || '' })));
    });
});

app.post('/api/admin/blocks', requireAdmin, (req, res) => {
    const b = req.body || {};
    const court = String(b.court || 'all');
    const from = String(b.date_from || '').slice(0, 10), to = String(b.date_to || b.date_from || '').slice(0, 10);
    const reason = String(b.reason || '').trim().slice(0, 150);
    if (court !== 'all' && !COURT_KEYS.includes(court)) return res.status(400).json({ success: false, message: 'Choose a court or all courts.' });
    if (!DATE_OK.test(from) || !DATE_OK.test(to)) return res.status(400).json({ success: false, message: 'Please choose the dates.' });
    if (to < from) return res.status(400).json({ success: false, message: 'The last date cannot be before the first date.' });
    if (to < todayText()) return res.status(400).json({ success: false, message: 'These dates have already passed.' });
    if (new Date(to) - new Date(from) > 366 * 86400000) return res.status(400).json({ success: false, message: 'Block at most one year at a time.' });
    // reservations already inside the blocked dates are not touched; the admin is told so they can handle them
    const courtFilter = court === 'all' ? '' : ' AND LOWER(facility) LIKE ?';
    const params = [from, to].concat(court === 'all' ? [] : ['%' + court + '%']);
    db.query(`SELECT COUNT(*) AS n FROM bookings WHERE booking_date BETWEEN ? AND ? AND (is_deleted = 0 OR is_deleted IS NULL)
              AND COALESCE(booking_status, 'Pending') IN ('Pending', 'Approved', 'Cancel Requested')` + courtFilter, params, (cErr, cRows) => {
        const existing = (!cErr && cRows && cRows[0]) ? Number(cRows[0].n) || 0 : 0;
        db.query("INSERT INTO blocked_dates (court, date_from, date_to, reason) VALUES (?, ?, ?, ?)", [court, from, to, reason || null], (err, result) => {
            if (err) { console.error('Block insert error:', err); return res.status(500).json({ success: false, message: 'Could not save the block.' }); }
            res.json({ success: true, id: result.insertId, existing });
        });
    });
});

app.delete('/api/admin/blocks/:id', requireAdmin, (req, res) => {
    db.query("DELETE FROM blocked_dates WHERE id = ?", [Number(req.params.id)], (err) => {
        if (err) { console.error('Block delete error:', err); return res.status(500).json({ success: false, message: 'Could not remove the block.' }); }
        res.json({ success: true });
    });
});

// admin creates a booking for a walk-in or phone customer: approved right away, no payment screenshot
app.post('/api/admin/bookings', requireAdmin, (req, res) => {
    const b = req.body || {};
    const bad = (message) => res.status(400).json({ success: false, message });
    const fullname = String(b.fullname || '').trim().replace(/\s+/g, ' ');
    if (fullname.length < 2 || fullname.length > 100) return bad('Please enter the customer name.');
    const phoneRaw = String(b.phone || '').trim();
    if (phoneRaw && !PH_PHONE.test(phoneRaw)) return bad('Please enter a valid Philippine mobile number (09XXXXXXXXX), or leave it empty.');
    const emailRaw = String(b.email || '').trim();
    if (emailRaw && (!EMAIL_OK.test(emailRaw) || emailRaw.length > 255)) return bad('Please enter a valid email address, or leave it empty.');
    const courtKey = String(b.court || '');
    if (!COURT_KEYS.includes(courtKey)) return bad('Please choose a court.');
    const dateStr = String(b.booking_date || '').slice(0, 10);
    if (!DATE_OK.test(dateStr)) return bad('Please choose the date.');
    const start = hourOf(b.time_slot);
    if (start === null) return bad('Please choose a start time.');
    const now = new Date();
    if (dateStr < todayText()) return bad('That date has already passed.');
    if (dateStr === todayText() && start < now.getHours()) return bad('That start time has already passed.');
    const duration = cleanDuration(b.duration_hours);
    const method = ['Cash', 'GCash', 'Maya', 'Other'].includes(b.payment_method) ? b.payment_method : 'Cash';
    const facility = COURT_NAMES[courtKey];
    const amount = RATES[courtKey] * duration;
    const reference_no = 'MS-' + now.getFullYear() + '-' + (Math.floor(Math.random() * 9000) + 1000);

    withLock(courtKey + '|' + dateStr, (release) => {
        findScheduleProblem(facility, dateStr, b.time_slot, duration, (checkErr, problem) => {
            if (checkErr) { release(); console.error('Walk-in availability error:', checkErr); return res.status(500).json({ success: false, message: 'Database error checking availability.' }); }
            if (problem) { release(); return bad(problem.replace(/^⚠️\s*/, '')); }
            db.query(`INSERT INTO bookings (reference_no, payment_ref, fullname, email, phone, address, purpose, organization, facility, booking_date, time_slot, duration_hours, amount, payment_proof, booking_status, is_deleted)
                      VALUES (?, ?, ?, ?, ?, 'N/A', ?, 'N/A', ?, ?, ?, ?, ?, NULL, 'Approved', 0)`,
                [reference_no, 'WALK-IN (' + method + ')', fullname, emailRaw || 'N/A', phoneRaw || 'N/A', String(b.note || 'Walk-in / phone booking').trim().slice(0, 100),
                 facility, dateStr, String(b.time_slot).trim(), duration, amount], (err, result) => {
                    release();
                    if (err) { console.error('Walk-in insert error:', err); return res.status(500).json({ success: false, message: 'Failed to create the booking: ' + err.sqlMessage }); }
                    console.log(`✅ Walk-in booking ${reference_no} created by admin (${facility} ${dateStr} ${b.time_slot} x ${duration}h)`);
                    if (emailRaw) mailer.notify('approved', { reference_no, fullname, email: emailRaw, facility, booking_date: dateStr, time_slot: String(b.time_slot).trim(), duration_hours: duration, amount });
                    res.json({ success: true, id: result.insertId, reference_no, amount });
                });
        });
    });
});

// day-before reminders: an Approved booking for tomorrow gets one email, sent in the daytime
function sendReminders() {
    if (!mailer.enabled || !mailer.enabled()) return;
    const hr = new Date().getHours();
    if (hr < 8 || hr > 20) return;
    const t = new Date(Date.now() + 86400000);
    const tomorrow = t.getFullYear() + '-' + pad2(t.getMonth() + 1) + '-' + pad2(t.getDate());
    db.query(`SELECT * FROM bookings WHERE booking_date = ? AND booking_status = 'Approved' AND (is_deleted = 0 OR is_deleted IS NULL)
              AND COALESCE(reminder_sent, 0) = 0`, [tomorrow], (err, rows) => {
        if (err) return console.error('Reminder query error:', err.message);
        rows.forEach(r => {
            db.query("UPDATE bookings SET reminder_sent = 1 WHERE id = ? AND COALESCE(reminder_sent, 0) = 0", [r.id], (uErr) => {
                if (uErr) return console.error('Reminder mark error:', uErr.message);
                mailer.notify('reminder', r);
            });
        });
    });
}
setTimeout(sendReminders, 30 * 1000);
setInterval(sendReminders, 30 * 60 * 1000);

const PORT = Number(process.env.PORT) || 5000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));