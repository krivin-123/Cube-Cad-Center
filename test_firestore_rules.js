/**
 * Firestore Security Rules Emulator Test Suite
 * Verifies access control for: anonymous, student owner, other student, caller, and admin.
 * Run under: firebase emulators:exec --only firestore "node test_firestore_rules.js"
 */
const fs = require('fs');
const path = require('path');
const { initializeTestEnvironment, assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');
const { doc, getDoc, setDoc, updateDoc, deleteDoc, collection, addDoc, serverTimestamp } = require('firebase/firestore');

const PROJECT_ID = 'cube-cad-center-rules-test';
const RULES_PATH = path.join(__dirname, 'firestore.rules');

let passed = 0;
let failed = 0;

async function check(name, promiseFn, expectPass) {
    try {
        if (expectPass) {
            await assertSucceeds(promiseFn());
            passed++;
            console.log(`  [PASS] ${name}`);
        } else {
            await assertFails(promiseFn());
            passed++;
            console.log(`  [PASS] ${name}`);
        }
    } catch (err) {
        failed++;
        console.error(`  [FAIL] ${name}: ${err.message}`);
    }
}

async function run() {
    console.log('================================================================');
    console.log('FIRESTORE SECURITY RULES TEST SUITE (@firebase/rules-unit-testing)');
    console.log('================================================================\n');

    const rules = fs.readFileSync(RULES_PATH, 'utf8');
    const emuHostPort = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080').split(':');
    const host = emuHostPort[0] || '127.0.0.1';
    const port = Number(emuHostPort[1] || 8080);

    const testEnv = await initializeTestEnvironment({
        projectId: PROJECT_ID,
        firestore: { rules, host, port }
    });

    try {
        await testEnv.clearFirestore();

        // Seed realistic records directly bypassing rules
        await testEnv.withSecurityRulesDisabled(async (ctx) => {
            const db = ctx.firestore();
            await setDoc(doc(db, 'users', 'userA'), {
                uid: 'userA',
                name: 'Student Alpha',
                email: 'alpha@example.com',
                phone: '9825000001',
                role: 'student',
                created_at_iso: '2026-12-01T10:00:00.000Z'
            });
            await setDoc(doc(db, 'bookings', 'CCC-OWNED-A'), {
                booking_ref: 'CCC-OWNED-A',
                user_id: 'userA',
                email: 'alpha@example.com',
                name: 'Student Alpha',
                program: 'AutoCAD',
                date: '2026-12-10',
                time_slot: '10:00 AM',
                status: 'Pending',
                assigned_caller_id: 'caller1',
                assigned_caller_email: 'caller1@cubecadcenter.com'
            });
            await setDoc(doc(db, 'bookings', 'CCC-COMPLETED-A'), {
                booking_ref: 'CCC-COMPLETED-A',
                user_id: 'userA',
                email: 'alpha@example.com',
                status: 'Completed'
            });
            await setDoc(doc(db, 'bookings', 'CCC-COLLISION-A'), {
                booking_ref: 'CCC-COLLISION-A',
                user_id: 'userA',
                email: 'beta@example.com', // contact email happens to match userB!
                status: 'Pending'
            });
            await setDoc(doc(db, 'bookings', 'CCC-LEGACY-UNOWNED'), {
                booking_ref: 'CCC-LEGACY-UNOWNED',
                user_id: '',
                email: 'legacy@example.com',
                status: 'Pending'
            });
            await setDoc(doc(db, 'customers', 'CUST-ASSIGNED-1'), {
                name: 'CRM Lead 1',
                assigned_caller_id: 'caller1',
                assigned_caller_email: 'caller1@cubecadcenter.com',
                status: 'Active'
            });
            await setDoc(doc(db, 'customers', 'CUST-OTHER-2'), {
                name: 'CRM Lead 2',
                assigned_caller_id: 'caller2',
                assigned_caller_email: 'caller2@cubecadcenter.com',
                status: 'Active'
            });
            await setDoc(doc(db, 'caller_activities', 'ACT-1'), { action: 'LOGIN' });
            await setDoc(doc(db, 'slot_locks', '2026-12-10__10-00-am'), { active_count: 1 });
        });

        const anonDb = testEnv.unauthenticatedContext().firestore();
        const userADb = testEnv.authenticatedContext('userA', { email: 'alpha@example.com', email_verified: true }).firestore();
        const userBDb = testEnv.authenticatedContext('userB', { email: 'beta@example.com', email_verified: true }).firestore();
        const unverifiedLegacyDb = testEnv.authenticatedContext('userLegacy', { email: 'legacy@example.com', email_verified: false }).firestore();
        const verifiedLegacyDb = testEnv.authenticatedContext('userLegacy', { email: 'legacy@example.com', email_verified: true }).firestore();
        const caller1Db = testEnv.authenticatedContext('caller1', { email: 'caller1@cubecadcenter.com', email_verified: true, role: 'caller', isCaller: true }).firestore();
        const adminDb = testEnv.authenticatedContext('admin1', { email: 'cubecadcenter0711@gmail.com', email_verified: true, role: 'admin', isAdmin: true }).firestore();

        console.log('--- 1. Anonymous Access ---');
        await check('Anon blocked from reading /users', () => getDoc(doc(anonDb, 'users', 'userA')), false);
        await check('Anon blocked from reading /bookings', () => getDoc(doc(anonDb, 'bookings', 'CCC-OWNED-A')), false);
        await check('Anon blocked from creating /bookings', () => addDoc(collection(anonDb, 'bookings'), { status: 'Pending' }), false);
        await check('Anon blocked from reading /customers', () => getDoc(doc(anonDb, 'customers', 'CUST-ASSIGNED-1')), false);
        await check('Anon blocked from reading /caller_activities', () => getDoc(doc(anonDb, 'caller_activities', 'ACT-1')), false);

        console.log('\n--- 2. User Profiles & Role/Timestamp Immutability ---');
        await check('User can read own /users profile', () => getDoc(doc(userADb, 'users', 'userA')), true);
        await check('Other user blocked from reading userA profile', () => getDoc(doc(userBDb, 'users', 'userA')), false);
        await check('User can create valid student profile with matching uid/email/request.time', () => setDoc(doc(userBDb, 'users', 'userB'), {
            uid: 'userB',
            name: 'Student Beta',
            email: 'beta@example.com',
            phone: '9825000002',
            role: 'student',
            created_at: serverTimestamp(),
            created_at_iso: new Date().toISOString(),
            updated_at: serverTimestamp()
        }), true);
        await check('User blocked from creating profile with escalated role=admin', () => setDoc(doc(testEnv.authenticatedContext('evil', { email: 'evil@example.com', email_verified: true }).firestore(), 'users', 'evil'), {
            uid: 'evil',
            name: 'Evil',
            email: 'evil@example.com',
            phone: '9825000009',
            role: 'admin',
            created_at: serverTimestamp(),
            updated_at: serverTimestamp()
        }), false);
        await check('User can update own name/phone/updated_at cleanly', () => updateDoc(doc(userADb, 'users', 'userA'), {
            name: 'Student Alpha Updated',
            phone: '9825999999',
            updated_at: serverTimestamp()
        }), true);
        await check('User blocked from rewriting created_at during profile update', () => updateDoc(doc(userADb, 'users', 'userA'), {
            name: 'Tamper Time',
            created_at: serverTimestamp(),
            updated_at: serverTimestamp()
        }), false);
        await check('User blocked from escalating own role to admin on update', () => updateDoc(doc(userADb, 'users', 'userA'), {
            role: 'admin',
            updated_at: serverTimestamp()
        }), false);
        await check('User blocked from changing uid/email on profile update', () => updateDoc(doc(userADb, 'users', 'userA'), {
            uid: 'someoneElse',
            updated_at: serverTimestamp()
        }), false);

        console.log('\n--- 3. Bookings Ownership, Cancellation & Blocking Direct Client Create ---');
        await check('Student blocked from direct client SDK /bookings create (must use server)', () => addDoc(collection(userADb, 'bookings'), {
            user_id: 'userA',
            email: 'alpha@example.com',
            status: 'Pending'
        }), false);
        await check('Owner can read own /bookings record', () => getDoc(doc(userADb, 'bookings', 'CCC-OWNED-A')), true);
        await check('Other user blocked from reading another user booking', () => getDoc(doc(userBDb, 'bookings', 'CCC-OWNED-A')), false);
        await check('Contact email collision CANNOT grant userB access to userA-owned booking', () => getDoc(doc(userBDb, 'bookings', 'CCC-COLLISION-A')), false);
        await check('Unverified email CANNOT claim legacy unowned booking', () => getDoc(doc(unverifiedLegacyDb, 'bookings', 'CCC-LEGACY-UNOWNED')), false);
        await check('Verified email CAN read legacy unowned booking', () => getDoc(doc(verifiedLegacyDb, 'bookings', 'CCC-LEGACY-UNOWNED')), true);
        await check('Owner blocked from approving own booking (status -> Confirmed)', () => updateDoc(doc(userADb, 'bookings', 'CCC-OWNED-A'), {
            status: 'Confirmed',
            updated_at: serverTimestamp()
        }), false);
        await check('Owner blocked from modifying program/slot fields', () => updateDoc(doc(userADb, 'bookings', 'CCC-OWNED-A'), {
            status: 'Cancelled',
            time_slot: '07:00 PM',
            updated_at: serverTimestamp()
        }), false);
        await check('Owner CAN cancel own Pending booking', () => updateDoc(doc(userADb, 'bookings', 'CCC-OWNED-A'), {
            status: 'Cancelled',
            updated_at: serverTimestamp()
        }), true);
        await check('Owner blocked from cancelling already Completed booking', () => updateDoc(doc(userADb, 'bookings', 'CCC-COMPLETED-A'), {
            status: 'Cancelled',
            updated_at: serverTimestamp()
        }), false);
        await check('Other user blocked from cancelling userA booking', () => updateDoc(doc(userBDb, 'bookings', 'CCC-COLLISION-A'), {
            status: 'Cancelled',
            updated_at: serverTimestamp()
        }), false);
        await check('Owner blocked from deleting /bookings document', () => deleteDoc(doc(userADb, 'bookings', 'CCC-COMPLETED-A')), false);

        console.log('\n--- 4. Caller & Admin Access Boundaries ---');
        await check('Caller CAN read assigned booking', () => getDoc(doc(caller1Db, 'bookings', 'CCC-OWNED-A')), true);
        await check('Caller blocked from updating /bookings directly via client SDK', () => updateDoc(doc(caller1Db, 'bookings', 'CCC-OWNED-A'), {
            call_status: 'Interested'
        }), false);
        await check('Caller CAN read assigned customer', () => getDoc(doc(caller1Db, 'customers', 'CUST-ASSIGNED-1')), true);
        await check('Caller blocked from reading unassigned customer', () => getDoc(doc(caller1Db, 'customers', 'CUST-OTHER-2')), false);
        await check('Caller blocked from modifying /customers directly via client SDK', () => updateDoc(doc(caller1Db, 'customers', 'CUST-ASSIGNED-1'), {
            notes: 'Unauthorized edit'
        }), false);
        await check('Caller blocked from reading /caller_activities', () => getDoc(doc(caller1Db, 'caller_activities', 'ACT-1')), false);
        await check('User/Caller blocked from /slot_locks', () => getDoc(doc(userADb, 'slot_locks', '2026-12-10__10-00-am')), false);
        await check('User/Admin blocked from reading /notification_jobs via client SDK', () => getDoc(doc(adminDb, 'notification_jobs', 'CCC-OWNED-A__customer_request_received')), false);
        await check('User blocked from writing /notification_jobs via client SDK', () => setDoc(doc(userADb, 'notification_jobs', 'forged-job'), { status: 'delivered' }), false);
        await check('User/Admin blocked from /webhook_events via client SDK', () => getDoc(doc(adminDb, 'webhook_events', 'msg_test_1')), false);
        await check('Admin CAN read & create bookings/activities cleanly', () => getDoc(doc(adminDb, 'bookings', 'CCC-OWNED-A')), true);
        await check('Admin CAN read caller_activities cleanly', () => getDoc(doc(adminDb, 'caller_activities', 'ACT-1')), true);
    } finally {
        await testEnv.cleanup();
    }

    console.log('\n================================================================');
    console.log(`FIRESTORE RULES RESULT: ${passed} PASSED, ${failed} FAILED`);
    console.log('================================================================');
    if (failed > 0) process.exit(1);
}

run().catch(err => {
    console.error('Rules test suite crashed:', err);
    process.exit(1);
});
