/**
 * Multi-Instance Durable Booking, Ownership & Security Test Suite
 * Verifies Priority 1-4 requirements against:
 * 1. Two independent Node/Express instances sharing Cloud Firestore Emulator (concurrent capacity, idempotency, legacy records, ownership, cancellation)
 * 2. Production ephemeral safety guard (VERCEL=1 without credentials fails closed with HTTP 503, never falls back to /tmp)
 * 3. Auth/role enforcement on courses, settings, admin routes, malformed tokens, and body-parser 413/415 handling
 *
 * Run under: firebase emulators:exec --only firestore "node test_booking_security_guarantees.js"
 */
require('dotenv').config();
const http = require('http');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const jwt = require('jsonwebtoken');
const { createDb } = require('./db-adapter');

const PORT_A = 3041;
const PORT_B = 3042;
const PORT_PROD_NODB = 3043;
const SECRET_KEY = process.env.SECRET_KEY || process.env.JWT_SECRET;
if (!SECRET_KEY) throw new Error('SECRET_KEY missing from .env');

function httpReq(port, options, rawBody = null) {
    return new Promise((resolve, reject) => {
        const reqOpts = {
            hostname: '127.0.0.1',
            port,
            path: options.path,
            method: options.method || 'GET',
            headers: Object.assign({}, options.headers || {})
        };
        let payload = rawBody;
        if (payload !== null && typeof payload === 'object' && !Buffer.isBuffer(payload)) {
            payload = Buffer.from(JSON.stringify(payload));
            reqOpts.headers['Content-Type'] = reqOpts.headers['Content-Type'] || 'application/json';
        } else if (typeof payload === 'string') {
            payload = Buffer.from(payload);
        }
        if (payload) reqOpts.headers['Content-Length'] = payload.length;

        const req = http.request(reqOpts, res => {
            let body = '';
            res.on('data', c => body += c);
            res.on('end', () => {
                let parsed = body;
                try { parsed = JSON.parse(body); } catch {}
                resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw: body });
            });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

async function waitHealth(port) {
    for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 250));
        try {
            const h = await httpReq(port, { path: '/api/health' });
            if (h.status === 200) return h.body;
        } catch {}
    }
    throw new Error(`Server on port ${port} did not become healthy`);
}

function getValidDateOffset(days) {
    const now = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    const dfDay = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', weekday: 'short' });
    const dfDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
    let d = now;
    if (dfDay.format(d) === 'Sun') d = new Date(d.getTime() + 24 * 60 * 60 * 1000);
    return dfDate.format(d);
}

let passed = 0;
let failed = 0;
function assert(cond, msg) {
    if (cond) {
        passed++;
        console.log(`  [PASS] ${msg}`);
    } else {
        failed++;
        console.error(`  [FAIL] ${msg}`);
    }
}

async function run() {
    console.log('================================================================');
    console.log('MULTI-INSTANCE DURABLE BOOKING & SECURITY GUARANTEES SUITE');
    console.log(`Emulator: ${process.env.FIRESTORE_EMULATOR_HOST || 'NONE'}`);
    console.log('================================================================\n');

    if (!process.env.FIRESTORE_EMULATOR_HOST) {
        throw new Error('Must be executed with FIRESTORE_EMULATOR_HOST (e.g. firebase emulators:exec)');
    }

    // Clear Firestore emulator data first cleanly
    const emuBase = `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/${process.env.FIREBASE_PROJECT_ID || 'cube-cad-center'}/databases/(default)/documents`;
    await fetch(emuBase, { method: 'DELETE' });

    const dbPathA = path.join(__dirname, 'test_sec_a.sqlite');
    const dbPathB = path.join(__dirname, 'test_sec_b.sqlite');
    const fs = require('fs');
    for (const p of [dbPathA, dbPathB, dbPathA + '-shm', dbPathA + '-wal', dbPathB + '-shm', dbPathB + '-wal']) {
        try { fs.unlinkSync(p); } catch {}
    }

    const baseEnv = Object.assign({}, process.env, {
        EMAIL_ENABLED: 'false',
        SMS_ENABLED: 'false',
        FIREBASE_SERVICE_ACCOUNT: '',
        FIREBASE_CLIENT_EMAIL: '',
        FIREBASE_PRIVATE_KEY: '',
        GOOGLE_APPLICATION_CREDENTIALS: '',
        GCP_WIF_PROVIDER: '',
        GCP_SERVICE_ACCOUNT_EMAIL: '',
        VERCEL_OIDC_TOKEN: ''
    });

    const procA = spawn('node', [path.join(__dirname, 'server.js')], {
        cwd: __dirname,
        env: Object.assign({}, baseEnv, { PORT: String(PORT_A), DATABASE_PATH: dbPathA }),
        stdio: ['ignore', 'pipe', 'pipe']
    });
    const procB = spawn('node', [path.join(__dirname, 'server.js')], {
        cwd: __dirname,
        env: Object.assign({}, baseEnv, { PORT: String(PORT_B), DATABASE_PATH: dbPathB }),
        stdio: ['ignore', 'pipe', 'pipe']
    });
    const procProdNoDb = spawn('node', [path.join(__dirname, 'server.js')], {
        cwd: __dirname,
        env: Object.assign({}, baseEnv, { PORT: String(PORT_PROD_NODB), VERCEL: '1', NODE_ENV: 'production', FIRESTORE_EMULATOR_HOST: '' }),
        stdio: ['ignore', 'pipe', 'pipe']
    });

    try {
        const [hA, hB, hProd] = await Promise.all([waitHealth(PORT_A), waitHealth(PORT_B), waitHealth(PORT_PROD_NODB)]);
        assert(hA.firestore.mode === 'firestore-emulator' && hA.firestore.durable === true, `Instance A running durable emulator mode (${hA.firestore.mode})`);
        assert(hB.firestore.mode === 'firestore-emulator' && hB.firestore.durable === true, `Instance B running durable emulator mode (${hB.firestore.mode})`);
        assert(hProd.firestore.trustedServerAuth === false && hProd.durableBookingReady === false, 'Vercel prod without service account honestly reports durableBookingReady=false & trustedServerAuth=false');

        const testDate = getValidDateOffset(4);
        const slotConcur = '03:00 PM';
        const slotIdem = '04:00 PM';

        // Seed 1 legacy unowned booking directly into Firestore emulator for slotConcur to test compatibility!
        const { getApps, initializeApp } = require('firebase-admin/app');
        const { getFirestore } = require('firebase-admin/firestore');
        const seedApp = getApps().length ? getApps()[0] : initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || 'cube-cad-center' });
        const adminDb = getFirestore(seedApp);
        await adminDb.collection('bookings').doc('CCC-LEGACY-SEED1').set({
            booking_ref: 'CCC-LEGACY-SEED1',
            user_id: '',
            email: 'legacy_owner@example.com',
            name: 'Legacy Student',
            phone: '9825099999',
            program: 'AutoCAD',
            branch: 'Satellite Branch',
            date: testDate,
            time_slot: slotConcur,
            status: 'Confirmed',
            created_at: '2026-12-01T08:00:00.000Z'
        });

        const userAToken = jwt.sign({ id: 'uid-A', uid: 'uid-A', email: 'usera@example.com', name: 'User A', emailVerified: true, isAdmin: false, role: 'student' }, SECRET_KEY, { expiresIn: '1h' });
        const userBToken = jwt.sign({ id: 'uid-B', uid: 'uid-B', email: 'userb@example.com', name: 'User B', emailVerified: true, isAdmin: false, role: 'student' }, SECRET_KEY, { expiresIn: '1h' });
        const userCToken = jwt.sign({ id: 'uid-C', uid: 'uid-C', email: 'userc@example.com', name: 'User C', emailVerified: true, isAdmin: false, role: 'student' }, SECRET_KEY, { expiresIn: '1h' });
        const userDToken = jwt.sign({ id: 'uid-D', uid: 'uid-D', email: 'userd@example.com', name: 'User D', emailVerified: true, isAdmin: false, role: 'student' }, SECRET_KEY, { expiresIn: '1h' });
        const legacyOwnerToken = jwt.sign({ id: 'uid-L', uid: 'uid-L', email: 'legacy_owner@example.com', name: 'Legacy Owner', emailVerified: true, isAdmin: false, role: 'student' }, SECRET_KEY, { expiresIn: '1h' });
        const unverifiedLegacyToken = jwt.sign({ id: 'uid-L2', uid: 'uid-L2', email: 'legacy_owner@example.com', name: 'Fake Legacy', emailVerified: false, isFirebaseUser: true, isAdmin: false, role: 'student' }, SECRET_KEY, { expiresIn: '1h' });

        // 1. Auth & Role Enforcement
        console.log('\n--- 1. Auth, Role & Malformed Token Enforcement ---');
        assert((await httpReq(PORT_A, { path: '/api/appointments', method: 'POST' }, { name: 'Guest', phone: '9825100001', program: 'AutoCAD', branch: 'Satellite Branch', date: testDate, timeSlot: slotIdem, consent: true })).status === 401, 'Unauthenticated POST /api/appointments returns 401');
        assert((await httpReq(PORT_A, { path: '/api/appointments/my', method: 'GET' })).status === 401, 'Unauthenticated GET /api/appointments/my returns 401');
        assert((await httpReq(PORT_A, { path: '/api/appointments/CCC-LEGACY-SEED1', method: 'DELETE' })).status === 401, 'Unauthenticated DELETE /api/appointments/:id returns 401');
        assert((await httpReq(PORT_A, { path: '/api/appointments/my', headers: { Authorization: 'Bearer malformed.jwt.token' } })).status === 401, 'Malformed bearer token rejected on booking read with 401');
        assert((await httpReq(PORT_A, { path: '/api/courses', method: 'POST', headers: { Authorization: `Bearer ${userAToken}` } }, { title: 'Fake' })).status === 403, 'Ordinary user blocked from POST /api/courses (403)');
        assert((await httpReq(PORT_A, { path: '/api/courses/1', method: 'DELETE', headers: { Authorization: `Bearer ${userAToken}` } })).status === 403, 'Ordinary user blocked from DELETE /api/courses/:id (403)');
        assert((await httpReq(PORT_A, { path: '/api/settings', method: 'POST', headers: { Authorization: `Bearer ${userAToken}` } }, { maintenance: true })).status === 403, 'Ordinary user blocked from POST /api/settings (403)');

        // 2. Production Ephemeral Fallback Guard (503 fail-closed)
        console.log('\n--- 2. Production Ephemeral Guard & Failure Modes ---');
        const prodAvail = await httpReq(PORT_PROD_NODB, { path: `/api/appointments/availability?date=${testDate}` });
        assert(prodAvail.status === 503 && prodAvail.body.code === 'DURABLE_PERSISTENCE_UNAVAILABLE', `Prod availability without durable DB returns 503 (${prodAvail.status})`);
        const prodBook = await httpReq(PORT_PROD_NODB, { path: '/api/appointments', method: 'POST', headers: { Authorization: `Bearer ${userAToken}` } }, {
            name: 'Prod Test', phone: '9825100011', program: 'AutoCAD', branch: 'Satellite Branch', date: testDate, timeSlot: slotIdem, consent: true
        });
        assert(prodBook.status === 503 && prodBook.body.code === 'DURABLE_PERSISTENCE_UNAVAILABLE', `Prod booking without durable DB fails closed with 503 (${prodBook.status}), never saves to /tmp`);

        // 3. Body-parser 413 / 415 clean JSON responses
        console.log('\n--- 3. Body-Parser Limits & Compressed Body Errors ---');
        const hugePayload = JSON.stringify({ data: 'x'.repeat(120 * 1024) });
        const bigRes = await httpReq(PORT_A, { path: '/api/appointments', method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userAToken}` } }, hugePayload);
        assert(bigRes.status === 413 && bigRes.headers['content-type'].includes('application/json') && !bigRes.raw.includes('Error:'), `Over-100KB body returns clean 413 JSON (${bigRes.status})`);
        const gzipRes = await httpReq(PORT_A, { path: '/api/appointments', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', Authorization: `Bearer ${userAToken}` } }, zlib.gzipSync('{"name":"test"}'));
        assert(gzipRes.status === 415 && gzipRes.headers['content-type'].includes('application/json') && !gzipRes.raw.includes('Error:'), `Compressed body returns clean 415 JSON (${gzipRes.status})`);

        // 4. Legacy Compatibility & Cross-Instance Availability
        console.log('\n--- 4. Legacy Compatibility & Cross-Instance Concurrency ---');
        const availInit = await httpReq(PORT_B, { path: `/api/appointments/availability?date=${testDate}` });
        const initSlotObj = availInit.body.slots.find(s => s.slot === slotConcur);
        assert(initSlotObj && initSlotObj.booked === 1 && initSlotObj.available === 2, `Instance B sees seeded legacy booking in availability (booked=${initSlotObj?.booked}, available=${initSlotObj?.available})`);

        // User A books 2nd seat via Instance A (intentionally sets contact email to userb@example.com to verify UID ownership protection!)
        const bookA = await httpReq(PORT_A, { path: '/api/appointments', method: 'POST', headers: { Authorization: `Bearer ${userAToken}` } }, {
            name: 'User A', email: 'userb@example.com', phone: '9825100021', program: 'AutoCAD', branch: 'Satellite Branch', date: testDate, timeSlot: slotConcur, consent: true
        });
        assert(bookA.status === 200 && bookA.body.remainingSlots === 1, `User A books 2nd seat on Instance A cleanly (remainingSlots=${bookA.body.remainingSlots})`);
        const userABookingRef = bookA.body.appointment.bookingRef;

        // Now ONLY 1 SEAT LEFT in slotConcur! Fire User C -> Instance A and User D -> Instance B SIMULTANEOUSLY!
        const [raceA, raceB] = await Promise.all([
            httpReq(PORT_A, { path: '/api/appointments', method: 'POST', headers: { Authorization: `Bearer ${userCToken}` } }, {
                name: 'User C', phone: '9825100031', program: 'AutoCAD', branch: 'Satellite Branch', date: testDate, timeSlot: slotConcur, consent: true
            }),
            httpReq(PORT_B, { path: '/api/appointments', method: 'POST', headers: { Authorization: `Bearer ${userDToken}` } }, {
                name: 'User D', phone: '9825100041', program: 'AutoCAD', branch: 'Satellite Branch', date: testDate, timeSlot: slotConcur, consent: true
            })
        ]);
        const raceStatuses = [raceA.status, raceB.status].sort();
        assert(raceStatuses[0] === 200 && raceStatuses[1] === 400, `Multi-instance simultaneous booking for last seat: A=${raceA.status}, B=${raceB.status} (exactly 1 wins, 1 rejected)`);

        const availFull = await httpReq(PORT_A, { path: `/api/appointments/availability?date=${testDate}` });
        const fullSlotObj = availFull.body.slots.find(s => s.slot === slotConcur);
        assert(fullSlotObj && fullSlotObj.booked === 3 && fullSlotObj.available === 0 && fullSlotObj.isFullyBooked === true, 'Both instances show slotConcur Fully Booked (3/3)');

        // 5. Ownership Enforcement & Legacy Protection
        console.log('\n--- 5. Strict Ownership Verification & Cancellation Consistency ---');
        const userBSpoofMy = await httpReq(PORT_B, { path: `/api/appointments/my?email=usera@example.com&ref=${encodeURIComponent(userABookingRef)}`, headers: { Authorization: `Bearer ${userBToken}` } });
        assert(userBSpoofMy.status === 200 && userBSpoofMy.body.appointments.length === 0, 'User B querying with ?email= & ?ref= (and matching contact email) still sees 0 bookings of User A');

        const userBDel = await httpReq(PORT_B, { path: `/api/appointments/${encodeURIComponent(userABookingRef)}`, method: 'DELETE', headers: { Authorization: `Bearer ${userBToken}` } });
        assert(userBDel.status === 403, `User B attempting to cancel User A booking returns 403 (${userBDel.status})`);
        const afterDeniedSnap = await adminDb.collection('bookings').doc(userABookingRef).get();
        assert(afterDeniedSnap.data().status === 'Pending', 'Denied cancellation did NOT mutate Firestore booking status');

        const legacyUnverifiedRead = await httpReq(PORT_A, { path: '/api/appointments/my', headers: { Authorization: `Bearer ${unverifiedLegacyToken}` } });
        assert(legacyUnverifiedRead.status === 200 && legacyUnverifiedRead.body.appointments.length === 0, 'Unverified Firebase email CANNOT claim unowned legacy booking');
        const legacyVerifiedRead = await httpReq(PORT_A, { path: '/api/appointments/my', headers: { Authorization: `Bearer ${legacyOwnerToken}` } });
        assert(legacyVerifiedRead.status === 200 && legacyVerifiedRead.body.appointments.some(a => a.booking_ref === 'CCC-LEGACY-SEED1'), 'Verified legacy email owner CAN view legacy unowned booking');

        // User A reads and cancels their own booking via Instance B -> availability immediately increases by 1!
        const userAMy = await httpReq(PORT_B, { path: '/api/appointments/my', headers: { Authorization: `Bearer ${userAToken}` } });
        assert(userAMy.status === 200 && userAMy.body.appointments.some(a => a.booking_ref === userABookingRef), 'User A sees own booking on Instance B');
        const cancelA = await httpReq(PORT_B, { path: `/api/appointments/${encodeURIComponent(userABookingRef)}`, method: 'DELETE', headers: { Authorization: `Bearer ${userAToken}` } });
        assert(cancelA.status === 200 && cancelA.body.success === true, 'Owner cancels own booking cleanly across instances');

        const availFreed = await httpReq(PORT_A, { path: `/api/appointments/availability?date=${testDate}` });
        const freedSlotObj = availFreed.body.slots.find(s => s.slot === slotConcur);
        assert(freedSlotObj && freedSlotObj.booked === 2 && freedSlotObj.available === 1, `Cancellation immediately freed 1 slot (booked=${freedSlotObj?.booked}, available=${freedSlotObj?.available})`);

        // 6. Duplicate Booking Rule & Retry Idempotency
        console.log('\n--- 6. Duplicate Booking Rule & Idempotent Retry ---');
        const idemKey = 'idem-test-key-12345';
        const firstIdem = await httpReq(PORT_A, {
            path: '/api/appointments',
            method: 'POST',
            headers: { Authorization: `Bearer ${userAToken}`, 'Idempotency-Key': idemKey }
        }, {
            name: 'User A', phone: '9825100021', program: 'AutoCAD', branch: 'Satellite Branch', date: testDate, timeSlot: slotIdem, consent: true
        });
        assert(firstIdem.status === 200 && firstIdem.body.idempotentReplay === false, 'Initial booking with Idempotency-Key succeeds cleanly');

        const retryIdem = await httpReq(PORT_B, {
            path: '/api/appointments',
            method: 'POST',
            headers: { Authorization: `Bearer ${userAToken}`, 'Idempotency-Key': idemKey }
        }, {
            name: 'User A', phone: '9825100021', program: 'AutoCAD', branch: 'Satellite Branch', date: testDate, timeSlot: slotIdem, consent: true
        });
        assert(retryIdem.status === 200 && retryIdem.body.idempotentReplay === true && retryIdem.body.appointment.bookingRef === firstIdem.body.appointment.bookingRef,
            'Cross-instance retry with same Idempotency-Key returns same bookingRef without creating duplicate');

        const dupDifferentKey = await httpReq(PORT_B, {
            path: '/api/appointments',
            method: 'POST',
            headers: { Authorization: `Bearer ${userAToken}`, 'Idempotency-Key': 'brand-new-key-999' }
        }, {
            name: 'User A', phone: '9825100021', program: 'AutoCAD', branch: 'Satellite Branch', date: testDate, timeSlot: slotIdem, consent: true
        });
        assert(dupDifferentKey.status === 400 && dupDifferentKey.body.error.includes('already have an appointment'),
            'Duplicate booking by same user/phone without same Idempotency-Key is rejected with 400');

        // Confirm slotIdem count stayed 1 in Firestore
        const availIdem = await httpReq(PORT_A, { path: `/api/appointments/availability?date=${testDate}` });
        const idemSlotObj = availIdem.body.slots.find(s => s.slot === slotIdem);
        assert(idemSlotObj && idemSlotObj.booked === 1, `slotIdem booked count remained exactly 1 after retry & duplicate attempt (booked=${idemSlotObj?.booked})`);

    } finally {
        procA.kill();
        procB.kill();
        procProdNoDb.kill();
        for (const p of [dbPathA, dbPathB, dbPathA + '-shm', dbPathA + '-wal', dbPathB + '-shm', dbPathB + '-wal']) {
            try { fs.unlinkSync(p); } catch {}
        }
    }

    console.log('\n================================================================');
    console.log(`GUARANTEES TEST SUITE RESULT: ${passed} PASSED, ${failed} FAILED`);
    console.log('================================================================');
    if (failed > 0) process.exit(1);
}

run().catch(err => {
    console.error('Guarantees suite crashed:', err);
    process.exit(1);
});
