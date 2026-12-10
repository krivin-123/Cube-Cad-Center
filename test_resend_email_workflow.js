/**
 * Comprehensive Resend Transactional Email Workflow & Reliability Test Suite
 * Runs in-process against Cloud Firestore Emulator + mocked Resend transport (zero live emails sent).
 *
 * Usage:
 *   firebase emulators:exec --only firestore --project cube-cad-center "node test_resend_email_workflow.js"
 */

require('dotenv').config();
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');
const jwt = require('jsonwebtoken');

let passed = 0;
let failed = 0;
function ok(cond, msg) {
    if (cond) {
        console.log(`  [PASS] ${msg}`);
        passed++;
    } else {
        console.error(`  [FAIL] ${msg}`);
        failed++;
    }
}

function httpReq(port, { path = '/', method = 'GET', headers = {} } = {}, body = null) {
    return new Promise((resolve, reject) => {
        const raw = body === null
            ? null
            : (Buffer.isBuffer(body) ? body : (typeof body === 'string' ? Buffer.from(body) : Buffer.from(JSON.stringify(body))));
        const reqHdrs = { ...headers };
        if (raw && !Object.keys(reqHdrs).some(k => k.toLowerCase() === 'content-type')) {
            reqHdrs['Content-Type'] = 'application/json';
        }
        if (raw) reqHdrs['Content-Length'] = raw.length;
        const r = http.request({ hostname: '127.0.0.1', port, path, method, headers: reqHdrs }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const str = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(str); } catch (_) {}
                resolve({ status: res.statusCode, headers: res.headers, raw: str, body: json });
            });
        });
        r.on('error', reject);
        if (raw) r.write(raw);
        r.end();
    });
}

function signSvix(svixId, tsSec, rawBody, secret) {
    const keyBytes = Buffer.from(String(secret).replace(/^whsec_/, ''), 'base64');
    const sig = crypto.createHmac('sha256', keyBytes).update(`${svixId}.${tsSec}.${rawBody}`).digest('base64');
    return `v1,${sig}`;
}

function nextMonSatDate(offsetDays = 1) {
    const now = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    now.setUTCDate(now.getUTCDate() + offsetDays);
    if (now.getUTCDay() === 0) now.setUTCDate(now.getUTCDate() + 1);
    return now.toISOString().split('T')[0];
}

(async () => {
    if (!process.env.FIRESTORE_EMULATOR_HOST) {
        console.error('ERROR: Run via `firebase emulators:exec --only firestore --project cube-cad-center "node test_resend_email_workflow.js"`');
        process.exit(1);
    }

    // Isolate environment before requiring app modules
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
    process.env.NODE_ENV = 'development';
    process.env.SECRET_KEY = process.env.SECRET_KEY || 'test_secret_key_for_resend_suite_only';
    process.env.ADMIN_EMAIL = 'admin-alerts@cubecad-test.example';
    process.env.ADMIN_PASSWORD = 'TestAdminPassword!2026';
    process.env.EMAIL_ENABLED = 'true';
    process.env.EMAIL_PROVIDER = 'resend';
    process.env.RESEND_API_KEY = 're_test_mock_key_123456';
    process.env.EMAIL_FROM = 'Cube Cad Center <noreply@cubecadcenter.co>';
    process.env.EMAIL_REPLY_TO = 'info@cubecadcenter.com';
    const WEBHOOK_SECRET = 'whsec_' + Buffer.from('test-webhook-signing-secret-32b').toString('base64');
    process.env.RESEND_WEBHOOK_SECRET = WEBHOOK_SECRET;
    process.env.CRON_SECRET = 'test-cron-secret-value';

    const notificationService = require('./notification-service');
    const firestoreService = require('./firestore-service');
    const app = require('./server');

    // Clear emulator collections safely for clean deterministic test run
    const adminDb = firestoreService.adminDb;
    for (const col of ['bookings', 'slot_locks', 'booking_idempotency', 'notification_jobs', 'webhook_events']) {
        const snap = await adminDb.collection(col).get();
        await Promise.all(snap.docs.map(d => d.ref.delete()));
    }

    // Mock Resend API transport in-process
    const sentEmails = [];
    let mockMode = 'ok'; // 'ok' | 'fail_500_once' | 'fail_401' | 'fail_503'
    let failOnceCount = 0;
    let seq = 1;

    notificationService.postJson = async (urlStr, headers, payload) => {
        if (!urlStr.includes('api.resend.com/emails')) {
            return { ok: true };
        }
        assert(/^Bearer /.test(headers.Authorization || ''), 'Missing Bearer header');
        if (mockMode === 'fail_500_once' && failOnceCount === 0) {
            failOnceCount++;
            const e = new Error('HTTP 500: Transient Resend upstream error');
            e.statusCode = 500;
            throw e;
        }
        if (mockMode === 'fail_401') {
            const e = new Error('HTTP 401: API key is invalid');
            e.statusCode = 401;
            throw e;
        }
        if (mockMode === 'fail_503') {
            const e = new Error('HTTP 503: Service Unavailable');
            e.statusCode = 503;
            throw e;
        }
        const msgId = `re_msg_${seq++}`;
        sentEmails.push({
            id: msgId,
            urlStr,
            idempotencyKey: headers['Idempotency-Key'] || '',
            payload
        });
        return { id: msgId };
    };

    const server = await new Promise(resolve => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;

    const studentToken = jwt.sign(
        { id: 'stu-uid-1', uid: 'stu-uid-1', email: 'priya.student@example.com', name: 'Priya Patel', role: 'student' },
        process.env.SECRET_KEY,
        { expiresIn: '2h' }
    );
    const adminToken = jwt.sign(
        { id: 'admin-1', email: process.env.ADMIN_EMAIL, name: 'Cube Cad Admin', role: 'admin', isAdmin: true },
        process.env.SECRET_KEY,
        { expiresIn: '2h' }
    );

    const testDate = nextMonSatDate(1);
    const altDate = nextMonSatDate(2);

    try {
        console.log('================================================================');
        console.log('RESEND TRANSACTIONAL EMAIL WORKFLOW & RELIABILITY SUITE');
        console.log(`Emulator: ${process.env.FIRESTORE_EMULATOR_HOST} | Port: ${port}`);
        console.log('================================================================\n');

        console.log('--- 1. Pending Booking Creates Receipt + Separate Admin Alert ---');
        const idem1 = crypto.randomUUID();
        const rBook1 = await httpReq(port, {
            path: '/api/appointments',
            method: 'POST',
            headers: { Authorization: `Bearer ${studentToken}`, 'Idempotency-Key': idem1 }
        }, {
            name: 'Priya <script>alert(1)</script>',
            email: 'priya.student@example.com',
            phone: '9825011101',
            program: 'Solidworks Training',
            branch: 'Satellite Branch',
            date: testDate,
            timeSlot: '11:00 AM',
            notes: 'Evening batch info\r\nBcc: inject@evil.com',
            consent: true
        });
        ok(rBook1.status === 200 && rBook1.body.success, `Pending booking succeeded (${rBook1.status})`);
        const ref1 = rBook1.body.appointment.bookingRef;
        ok(sentEmails.length === 2, `Exactly 2 separate emails sent (customer + admin), got ${sentEmails.length}`);

        const custMail = sentEmails.find(m => m.payload.to.includes('priya.student@example.com'));
        const admMail = sentEmails.find(m => m.payload.to.includes(process.env.ADMIN_EMAIL));
        ok(Boolean(custMail && admMail), 'Customer and admin received separate emails');
        ok(custMail.payload.to.length === 1 && admMail.payload.to.length === 1, 'Recipients never see each other email addresses');
        ok(custMail.payload.subject === 'Booking request received — Cube CAD Center', `Customer receipt exact subject: "${custMail.payload.subject}"`);
        ok(!/is confirmed|your booking is confirmed/i.test(custMail.payload.text) && /awaiting admin approval|pending approval/i.test(custMail.payload.text), 'Customer receipt clearly states Pending approval (not confirmed)');
        ok(custMail.payload.html.includes(ref1) && custMail.payload.text.includes(ref1), 'Customer receipt contains booking reference');
        ok(custMail.payload.text.includes('IST') && custMail.payload.text.includes('Asia/Kolkata'), 'Customer receipt labels appointment in IST / Asia/Kolkata');
        ok(custMail.payload.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;') && !custMail.payload.html.includes('<script>'), 'Customer name XSS escaped cleanly in HTML');
        ok(!/[\r\n]/.test(admMail.payload.subject) && admMail.payload.subject.startsWith('New booking request — '), `Admin subject sanitized: "${admMail.payload.subject}"`);
        ok(admMail.payload.html.includes('/admin.html?booking=' + encodeURIComponent(ref1)) && admMail.payload.text.includes('requires admin sign-in'), 'Admin alert contains authenticated dashboard link (no auto-approve)');
        ok(Boolean(custMail.idempotencyKey && admMail.idempotencyKey && custMail.idempotencyKey !== admMail.idempotencyKey), 'Distinct deterministic Idempotency-Key sent per email job');

        console.log('\n--- 2. Duplicate Submission & Failed Booking Guards ---');
        const beforeDup = sentEmails.length;
        const rReplay = await httpReq(port, {
            path: '/api/appointments',
            method: 'POST',
            headers: { Authorization: `Bearer ${studentToken}`, 'Idempotency-Key': idem1 }
        }, {
            name: 'Priya <script>alert(1)</script>',
            email: 'priya.student@example.com',
            phone: '9825011101',
            program: 'Solidworks Training',
            branch: 'Satellite Branch',
            date: testDate,
            timeSlot: '11:00 AM',
            consent: true
        });
        ok(rReplay.status === 200 && rReplay.body.idempotentReplay === true && sentEmails.length === beforeDup, 'Idempotent retry returns same booking without sending duplicate emails');

        const jobsBeforeFail = await firestoreService.listNotificationJobs(50);
        const rFailBook = await httpReq(port, {
            path: '/api/appointments',
            method: 'POST',
            headers: { Authorization: `Bearer ${studentToken}` }
        }, {
            name: 'Bad Date Booking',
            email: 'priya.student@example.com',
            phone: '9825011102',
            program: 'AutoCAD Training',
            branch: 'Satellite Branch',
            date: '2020-01-05',
            timeSlot: '11:00 AM',
            consent: true
        });
        const jobsAfterFail = await firestoreService.listNotificationJobs(50);
        ok(rFailBook.status === 400 && jobsAfterFail.length === jobsBeforeFail.length && sentEmails.length === beforeDup, 'Failed booking creates zero notification jobs and zero emails');

        console.log('\n--- 3. Admin Auth & Pending -> Confirmed Transition + Anti-Duplicate Clicks ---');
        const stuApprove = await httpReq(port, {
            path: `/api/admin/appointments/${ref1}`,
            method: 'PATCH',
            headers: { Authorization: `Bearer ${studentToken}` }
        }, { status: 'Confirmed' });
        ok(stuApprove.status === 403 && sentEmails.length === beforeDup, 'Non-admin cannot approve booking or trigger confirmation email');

        // Admin updates time & confirms simultaneously -> confirmation email MUST reflect saved approved date & slot
        const [admApp1, admApp2, admApp3] = await Promise.all([
            httpReq(port, {
                path: `/api/admin/appointments/${ref1}`,
                method: 'PATCH',
                headers: { Authorization: `Bearer ${adminToken}` }
            }, { status: 'Confirmed', date: altDate, timeSlot: '04:00 PM' }),
            httpReq(port, {
                path: `/api/admin/appointments/${ref1}`,
                method: 'PATCH',
                headers: { Authorization: `Bearer ${adminToken}` }
            }, { status: 'Confirmed', date: altDate, timeSlot: '04:00 PM' }),
            httpReq(port, {
                path: `/api/admin/appointments/${ref1}`,
                method: 'PATCH',
                headers: { Authorization: `Bearer ${adminToken}` }
            }, { status: 'Confirmed', date: altDate, timeSlot: '04:00 PM' })
        ]);
        ok(admApp1.status === 200 && admApp2.status === 200 && admApp3.status === 200, 'Concurrent/repeated admin approval clicks succeed safely');
        const confirmEmails = sentEmails.slice(beforeDup);
        ok(confirmEmails.length === 1, `Repeated concurrent approval clicks sent EXACTLY 1 confirmation email (got ${confirmEmails.length})`);
        const confMail = confirmEmails[0];
        ok(confMail.payload.subject === 'Your booking is confirmed — Cube CAD Center', `Confirmation exact subject: "${confMail.payload.subject}"`);
        ok(confMail.payload.text.includes('04:00 PM IST') && confMail.payload.text.includes(ref1) && confMail.payload.text.includes('Solidworks Training'), 'Confirmation email uses exact saved/approved time slot, program, and ref');

        // Check durable states: provider_accepted != delivered BEFORE webhook!
        const jobCustConf = await firestoreService.getNotificationJob(`${ref1}__customer_booking_confirmed`);
        ok(jobCustConf && jobCustConf.status === 'provider_accepted' && Boolean(jobCustConf.provider_message_id), 'Durable job tracks provider_accepted (distinct from delivered) before webhook');

        console.log('\n--- 4. Svix Webhook Verification, Deduplication & Delivery Transitions ---');
        const msgIdConf = jobCustConf.provider_message_id;
        const deliveredBody = JSON.stringify({ type: 'email.delivered', data: { email_id: msgIdConf } });
        const nowSec = Math.floor(Date.now() / 1000);

        const badSigRes = await httpReq(port, {
            path: '/api/webhooks/resend',
            method: 'POST',
            headers: {
                'svix-id': 'msg_bad_1',
                'svix-timestamp': String(nowSec),
                'svix-signature': 'v1,invalidBase64Sig=='
            }
        }, deliveredBody);
        ok(badSigRes.status === 401, `Invalid webhook signature rejected with 401 (${badSigRes.status})`);

        const staleRes = await httpReq(port, {
            path: '/api/webhooks/resend',
            method: 'POST',
            headers: {
                'svix-id': 'msg_stale_1',
                'svix-timestamp': String(nowSec - 600),
                'svix-signature': signSvix('msg_stale_1', nowSec - 600, deliveredBody, WEBHOOK_SECRET)
            }
        }, deliveredBody);
        ok(staleRes.status === 400, `Stale webhook timestamp rejected with 400 (${staleRes.status})`);

        const goodSvixId = 'msg_deliv_ok_1';
        const goodSig = signSvix(goodSvixId, nowSec, deliveredBody, WEBHOOK_SECRET);
        const goodWh = await httpReq(port, {
            path: '/api/webhooks/resend',
            method: 'POST',
            headers: { 'svix-id': goodSvixId, 'svix-timestamp': String(nowSec), 'svix-signature': goodSig }
        }, deliveredBody);
        const dupWh = await httpReq(port, {
            path: '/api/webhooks/resend',
            method: 'POST',
            headers: { 'svix-id': goodSvixId, 'svix-timestamp': String(nowSec), 'svix-signature': goodSig }
        }, deliveredBody);
        const jobAfterWh = await firestoreService.getNotificationJob(`${ref1}__customer_booking_confirmed`);
        ok(goodWh.status === 200 && goodWh.body.matched === true && jobAfterWh.status === 'delivered', 'Verified email.delivered webhook transitions job to delivered');
        ok(dupWh.status === 200 && dupWh.body.duplicate === true, 'Duplicate webhook event deduplicated safely');

        // Bounce webhook updates provider_accepted -> failed
        const custReqJob = await firestoreService.getNotificationJob(`${ref1}__customer_request_received`);
        const bounceBody = JSON.stringify({ type: 'email.bounced', data: { email_id: custReqJob.provider_message_id, bounce: { message: 'Mailbox unavailable' } } });
        const bounceSvix = 'msg_bounce_1';
        const bounceRes = await httpReq(port, {
            path: '/api/webhooks/resend',
            method: 'POST',
            headers: {
                'svix-id': bounceSvix,
                'svix-timestamp': String(nowSec),
                'svix-signature': signSvix(bounceSvix, nowSec, bounceBody, WEBHOOK_SECRET)
            }
        }, bounceBody);
        const custReqAfterBounce = await firestoreService.getNotificationJob(`${ref1}__customer_request_received`);
        ok(bounceRes.status === 200 && custReqAfterBounce.status === 'failed' && custReqAfterBounce.last_error.includes('Mailbox unavailable'), 'Verified email.bounced webhook transitions job to failed');

        console.log('\n--- 5. Provider Failure Insulation & Recoverable Admin Retry Queue ---');
        mockMode = 'fail_503';
        const rBookFailEmail = await httpReq(port, {
            path: '/api/appointments',
            method: 'POST',
            headers: { Authorization: `Bearer ${studentToken}` }
        }, {
            name: 'Failure Safe Student',
            email: 'priya.student@example.com',
            phone: '9825011103',
            program: 'AutoCAD Training',
            branch: 'Bopal Branch',
            date: testDate,
            timeSlot: '06:00 PM',
            consent: true
        });
        ok(rBookFailEmail.status === 200 && rBookFailEmail.body.success, 'Booking persists and returns HTTP 200 even when Resend fails (503)');
        const ref2 = rBookFailEmail.body.appointment.bookingRef;
        const savedBooking2 = await firestoreService.getDocument('bookings', ref2);
        const failedJob2 = await firestoreService.getNotificationJob(`${ref2}__customer_request_received`);
        ok(Boolean(savedBooking2 && savedBooking2.status === 'Pending'), 'Booking record intact in Firestore after email failure');
        ok(failedJob2 && failedJob2.status === 'failed' && failedJob2.retryable === true && failedJob2.attempts >= 1, 'Failed notification persisted as retryable job with masked error');

        // Recover Resend and use secured Admin Retry API
        mockMode = 'ok';
        const unauthRetry = await httpReq(port, { path: `/api/admin/notifications/${failedJob2.id}/retry`, method: 'POST' });
        ok(unauthRetry.status === 401, 'Unauthenticated retry endpoint rejected (401)');

        const admRetry = await httpReq(port, {
            path: `/api/admin/notifications/${failedJob2.id}/retry`,
            method: 'POST',
            headers: { Authorization: `Bearer ${adminToken}` }
        });
        const recoveredJob2 = await firestoreService.getNotificationJob(failedJob2.id);
        ok(admRetry.status === 200 && recoveredJob2.status === 'provider_accepted', 'Admin retry delivers recoverable failed job cleanly');

        const dupRetry = await httpReq(port, {
            path: `/api/admin/notifications/${failedJob2.id}/retry`,
            method: 'POST',
            headers: { Authorization: `Bearer ${adminToken}` }
        });
        ok(dupRetry.status === 409, 'Retrying already provider_accepted job is rejected with 409 (no duplicate send)');

        console.log('\n--- 6. Cron Endpoint Protection & Admin Queue Inspection ---');
        const badCron = await httpReq(port, { path: '/api/cron/notifications', method: 'GET' });
        ok(badCron.status === 401, 'Unauthenticated cron endpoint blocked (401)');
        const goodCron = await httpReq(port, {
            path: '/api/cron/notifications',
            method: 'GET',
            headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` }
        });
        ok(goodCron.status === 200 && goodCron.body.success, 'Authorized CRON_SECRET triggers due-job retry processor cleanly');

        const admList = await httpReq(port, {
            path: '/api/admin/notifications',
            method: 'GET',
            headers: { Authorization: `Bearer ${adminToken}` }
        });
        const serializedList = JSON.stringify(admList.body);
        ok(admList.status === 200 && admList.body.config && !serializedList.includes('re_test_mock_key') && !serializedList.includes(WEBHOOK_SECRET), 'Admin notification API exposes readiness & masked jobs without leaking secrets');

        console.log('\n--- 7. Missing Credentials, Preview Safety & Restricted Test Sender ---');
        process.env.VERCEL_ENV = 'preview';
        process.env.EMAIL_PREVIEW_ALLOWLIST = 'qa-preview@example.com';
        const nsPrev = new notificationService.NotificationService();
        const prevBlocked = nsPrev.evaluateDeliveryPolicy('real-student@gmail.com');
        const prevAllowed = nsPrev.evaluateDeliveryPolicy('qa-preview@example.com');
        ok(!prevBlocked.allowed && prevBlocked.status === 'skipped_preview', 'Vercel Preview suppresses unsolicited student email');
        ok(prevAllowed.allowed === true, 'Vercel Preview allows explicit allowlisted QA recipient');
        delete process.env.VERCEL_ENV;
        delete process.env.EMAIL_PREVIEW_ALLOWLIST;

        process.env.EMAIL_FROM = 'Cube Cad <onboarding@resend.dev>';
        const nsTestSender = new notificationService.NotificationService();
        const restrictedRes = nsTestSender.evaluateDeliveryPolicy('student@gmail.com');
        ok(!restrictedRes.allowed && restrictedRes.code === 'RESTRICTED_TEST_SENDER', 'Blocks sending customer email from resend.dev restricted test sender');
        process.env.EMAIL_FROM = 'Cube Cad Center <noreply@cubecadcenter.co>';

        delete process.env.RESEND_API_KEY;
        const nsNoKey = new notificationService.NotificationService();
        const cfgMissing = nsNoKey.getConfigStatus();
        const missingPolicy = nsNoKey.evaluateDeliveryPolicy('student@gmail.com');
        ok(!cfgMissing.readyToSend && !cfgMissing.hasApiKey && missingPolicy.code === 'MISSING_RESEND_API_KEY', 'Missing RESEND_API_KEY accurately reported as not ready without fake sent state');

        console.log('\n================================================================');
        console.log(`RESEND WORKFLOW SUITE RESULT: ${passed} PASSED, ${failed} FAILED`);
        console.log('================================================================');
        if (failed > 0) process.exitCode = 1;
    } finally {
        await new Promise(resolve => server.close(resolve));
        for (const col of ['bookings', 'slot_locks', 'booking_idempotency', 'notification_jobs', 'webhook_events']) {
            const snap = await adminDb.collection(col).get();
            await Promise.all(snap.docs.map(d => d.ref.delete()));
        }
    }
})();
