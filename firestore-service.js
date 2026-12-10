/**
 * Server-Side Cloud Firestore Adapter (Firebase Admin SDK + REST Dual-Mode)
 * Cube CAD Center - Vercel Serverless & Local Dual-Mode Persistence
 *
 * Provides persistent CRUD operations for:
 * - users (students)
 * - bookings (appointments)
 * - customers (CRM leads)
 * - callers (telecaller management)
 * - caller_activity_logs (audit trails)
 * - settings / services / holidays / announcements
 *
 * Security:
 * - Uses dedicated server-side Firebase Admin SDK with service account credentials.
 * - Never makes Firestore public.
 * - Operates under Cloud Firestore Security Rules for client operations.
 * - Never exposes service account credentials or private keys to frontend.
 * - Safe fallback to local storage adapter when offline or in local dev.
 */

const https = require('https');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { AsyncLocalStorage } = require('async_hooks');

let firebaseAdminApp = null;
let firebaseAdminFirestore = null;
let firebaseAdminAuth = null;
let ExternalAccountClient = null;
let CloudFirestore = null;
try {
    firebaseAdminApp = require('firebase-admin/app');
    firebaseAdminFirestore = require('firebase-admin/firestore');
} catch (e) {
    console.warn('firebase-admin core/firestore package not loaded; operating in REST mode:', e.message);
}
try {
    firebaseAdminAuth = require('firebase-admin/auth');
} catch (e) {
    console.warn('firebase-admin/auth package not loaded; ID token verification will use REST lookup:', e.message);
}
try {
    ExternalAccountClient = require('google-auth-library').ExternalAccountClient;
    CloudFirestore = require('@google-cloud/firestore').Firestore;
} catch (e) {
    console.warn('Cloud Firestore WIF dependencies not loaded:', e.message);
}

const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'cube-cad-center';
const API_KEY = process.env.FIREBASE_API_KEY || 'AIzaSyDBdKpF_64kpxJ3JxBuRAMjRBCVnMisorI';

// --- Firestore REST Serialization Helpers (used if Admin SDK not connected) ---
function toFirestoreValue(val) {
    if (val === null || val === undefined) return { nullValue: null };
    if (typeof val === 'boolean') return { booleanValue: val };
    if (typeof val === 'number') {
        if (Number.isInteger(val)) return { integerValue: String(val) };
        return { doubleValue: val };
    }
    if (typeof val === 'string') return { stringValue: val };
    if (Array.isArray(val)) return { arrayValue: { values: val.map(toFirestoreValue) } };
    if (typeof val === 'object') {
        const fields = {};
        for (const [k, v] of Object.entries(val)) {
            if (v !== undefined) fields[k] = toFirestoreValue(v);
        }
        return { mapValue: { fields } };
    }
    return { stringValue: String(val) };
}

function toFirestoreFields(obj) {
    const fields = {};
    for (const [k, v] of Object.entries(obj)) {
        if (k !== 'id' && v !== undefined) {
            fields[k] = toFirestoreValue(v);
        }
    }
    return { fields };
}

function fromFirestoreValue(fieldVal) {
    if (!fieldVal) return null;
    if ('stringValue' in fieldVal) return fieldVal.stringValue;
    if ('integerValue' in fieldVal) {
        const num = Number(fieldVal.integerValue);
        return isNaN(num) ? fieldVal.integerValue : num;
    }
    if ('doubleValue' in fieldVal) return fieldVal.doubleValue;
    if ('booleanValue' in fieldVal) return fieldVal.booleanValue;
    if ('nullValue' in fieldVal) return null;
    if ('timestampValue' in fieldVal) return fieldVal.timestampValue;
    if ('arrayValue' in fieldVal) {
        return (fieldVal.arrayValue.values || []).map(fromFirestoreValue);
    }
    if ('mapValue' in fieldVal) {
        const res = {};
        for (const [k, v] of Object.entries(fieldVal.mapValue.fields || {})) {
            res[k] = fromFirestoreValue(v);
        }
        return res;
    }
    return null;
}

function fromFirestoreDoc(doc) {
    if (!doc || !doc.fields) return null;
    const data = {};
    for (const [k, v] of Object.entries(doc.fields)) {
        data[k] = fromFirestoreValue(v);
    }
    const docId = doc.name ? doc.name.split('/').pop() : '';
    return { id: docId, ...data };
}

// --- HTTPS Client Helper ---
function httpsRequest(urlStr, options = {}, body = null) {
    return new Promise((resolve, reject) => {
        try {
            const u = new URL(urlStr);
            const reqOpts = {
                hostname: u.hostname,
                port: 443,
                path: u.pathname + u.search,
                method: options.method || 'GET',
                headers: Object.assign({}, options.headers || {})
            };
            let bodyData = null;
            if (body !== null) {
                bodyData = typeof body === 'string' ? body : JSON.stringify(body);
                reqOpts.headers['Content-Type'] = reqOpts.headers['Content-Type'] || 'application/json';
                reqOpts.headers['Content-Length'] = Buffer.byteLength(bodyData);
            }
            const req = https.request(reqOpts, (res) => {
                let resBody = '';
                res.on('data', chunk => resBody += chunk);
                res.on('end', () => {
                    let parsed = null;
                    try { parsed = JSON.parse(resBody); } catch (e) { parsed = resBody; }
                    resolve({ status: res.statusCode, headers: res.headers, body: parsed });
                });
            });
            req.on('error', reject);
            if (bodyData) req.write(bodyData);
            req.end();
        } catch (e) {
            reject(e);
        }
    });
}

class FirestoreService {
    constructor() {
        this.projectId = PROJECT_ID;
        this.apiKey = API_KEY;
        this.accessToken = null;
        this.tokenExpiry = 0;
        this.serviceAccount = null;
        this.adminApp = null;
        this.adminDb = null;
        this.adminAuth = null;
        this.isEmulator = false;
        this.isWif = false;
        this.wifClient = null;
        this.oidcTokenStorage = new AsyncLocalStorage();

        this.initCredentials();
    }

    runWithOidcToken(oidcToken, fn) {
        return this.oidcTokenStorage.run(String(oidcToken || ''), fn);
    }

    initCredentials() {
        const isProductionRuntime = Boolean(
            process.env.VERCEL ||
            process.env.AWS_LAMBDA_FUNCTION_NAME ||
            process.env.NODE_ENV === 'production'
        );

        // 1. Check for Service Account JSON in environment
        const saEnv = process.env.FIREBASE_SERVICE_ACCOUNT || process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;
        if (saEnv) {
            try {
                const raw = saEnv.trim();
                if (raw.startsWith('{')) {
                    this.serviceAccount = JSON.parse(raw);
                } else {
                    const decoded = Buffer.from(raw, 'base64').toString('utf8');
                    this.serviceAccount = JSON.parse(decoded);
                }
                if (this.serviceAccount.project_id) {
                    this.projectId = this.serviceAccount.project_id;
                }
                if (this.serviceAccount.private_key && this.serviceAccount.private_key.includes('\\n')) {
                    this.serviceAccount.private_key = this.serviceAccount.private_key.replace(/\\n/g, '\n');
                }
            } catch (e) {
                console.warn('Failed to parse FIREBASE_SERVICE_ACCOUNT environment variable:', e.message);
            }
        } else if (process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
            const privateKey = process.env.FIREBASE_PRIVATE_KEY.includes('\\n')
                ? process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n')
                : process.env.FIREBASE_PRIVATE_KEY;
            this.serviceAccount = {
                project_id: this.projectId,
                client_email: process.env.FIREBASE_CLIENT_EMAIL,
                private_key: privateKey
            };
        }

        const useEmulator = !isProductionRuntime && Boolean(process.env.FIRESTORE_EMULATOR_HOST);
        const wifProvider = (process.env.GCP_WIF_PROVIDER || '').trim().replace(/^\/+/, '');
        const wifServiceAccount = (process.env.GCP_SERVICE_ACCOUNT_EMAIL || '').trim();
        const canUseWif = Boolean(
            !useEmulator &&
            !this.serviceAccount &&
            wifProvider &&
            wifServiceAccount &&
            ExternalAccountClient &&
            CloudFirestore &&
            ((isProductionRuntime && process.env.VERCEL) || process.env.VERCEL_OIDC_TOKEN)
        );

        // 2. Initialize Firebase Admin SDK / Firestore with Service Account, Emulator, or Keyless Vercel OIDC WIF
        try {
            if (useEmulator && firebaseAdminApp && firebaseAdminFirestore) {
                const existingApps = firebaseAdminApp.getApps();
                this.adminApp = existingApps.length > 0
                    ? firebaseAdminApp.getApp()
                    : firebaseAdminApp.initializeApp({ projectId: this.projectId });
                this.adminDb = firebaseAdminFirestore.getFirestore(this.adminApp);
                this.adminAuth = (firebaseAdminAuth && process.env.FIREBASE_AUTH_EMULATOR_HOST)
                    ? firebaseAdminAuth.getAuth(this.adminApp)
                    : null;
                this.isEmulator = true;
                console.log('Firebase Admin SDK initialized against Firestore Emulator:', process.env.FIRESTORE_EMULATOR_HOST);
            } else if ((this.serviceAccount || process.env.GOOGLE_APPLICATION_CREDENTIALS) && firebaseAdminApp && firebaseAdminFirestore) {
                const existingApps = firebaseAdminApp.getApps();
                const credential = this.serviceAccount
                    ? firebaseAdminApp.cert(this.serviceAccount)
                    : firebaseAdminApp.applicationDefault();
                this.adminApp = existingApps.length > 0
                    ? firebaseAdminApp.getApp()
                    : firebaseAdminApp.initializeApp({ credential, projectId: this.projectId });
                this.adminDb = firebaseAdminFirestore.getFirestore(this.adminApp);
                this.adminAuth = firebaseAdminAuth ? firebaseAdminAuth.getAuth(this.adminApp) : null;
                console.log('Firebase Admin SDK initialized successfully for Firestore.');
            } else if (canUseWif) {
                const wifClient = ExternalAccountClient.fromJSON({
                    type: 'external_account',
                    audience: `//iam.googleapis.com/${wifProvider}`,
                    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
                    token_url: 'https://sts.googleapis.com/v1/token',
                    service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(wifServiceAccount)}:generateAccessToken`,
                    subject_token_supplier: {
                        getSubjectToken: async () => {
                            const tok = this.oidcTokenStorage.getStore() || process.env.VERCEL_OIDC_TOKEN;
                            if (!tok) {
                                throw new Error('Missing Vercel OIDC token for Workload Identity Federation');
                            }
                            return tok;
                        }
                    }
                });
                wifClient.scopes = [
                    'https://www.googleapis.com/auth/datastore',
                    'https://www.googleapis.com/auth/cloud-platform'
                ];
                this.wifClient = wifClient;
                this.adminDb = new CloudFirestore({
                    projectId: this.projectId,
                    authClient: wifClient,
                    preferRest: Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME)
                });
                if (firebaseAdminApp && firebaseAdminAuth) {
                    try {
                        const existingApps = firebaseAdminApp.getApps();
                        const wifCred = {
                            getAccessToken: async () => {
                                const tokRes = await wifClient.getAccessToken();
                                return { access_token: tokRes.token, expires_in: 3000 };
                            }
                        };
                        this.adminApp = existingApps.length > 0
                            ? firebaseAdminApp.getApp()
                            : firebaseAdminApp.initializeApp({ credential: wifCred, projectId: this.projectId });
                        this.adminAuth = firebaseAdminAuth.getAuth(this.adminApp);
                    } catch (authErr) {
                        console.warn('Optional Firebase Admin Auth WIF setup skipped:', authErr.message);
                    }
                }
                this.isWif = true;
                console.log('Cloud Firestore initialized via keyless Vercel OIDC Workload Identity Federation.');
            }
        } catch (adminErr) {
            console.warn('Firebase Admin SDK initialization notice:', adminErr.message);
        }
    }

    get hasTrustedAuth() {
        return !!(this.serviceAccount || this.isWif || (this.adminDb && !this.isEmulator) || !!process.env.GOOGLE_APPLICATION_CREDENTIALS);
    }

    get isDurable() {
        return !!this.adminDb;
    }

    get isConfigured() {
        return !!(this.adminDb || (this.projectId && (this.serviceAccount || this.apiKey)));
    }

    get mode() {
        if (this.adminDb && this.isEmulator) return 'firestore-emulator';
        if (this.adminDb && this.isWif) return 'vercel-oidc-wif';
        if (this.adminDb) return 'firebase-admin';
        if (this.serviceAccount) return 'service-account-rest';
        if (this.apiKey) return 'api-key-rest';
        return 'unconfigured';
    }

    /**
     * Obtains valid OAuth2 access token for Google Cloud Datastore / Firestore (REST fallback)
     */
    async getAuthHeader() {
        const now = Math.floor(Date.now() / 1000);

        if (this.accessToken && this.tokenExpiry > now + 60) {
            return { 'Authorization': `Bearer ${this.accessToken}` };
        }

        if (this.serviceAccount && this.serviceAccount.private_key && this.serviceAccount.client_email) {
            try {
                const assertion = jwt.sign(
                    {
                        iss: this.serviceAccount.client_email,
                        sub: this.serviceAccount.client_email,
                        aud: 'https://oauth2.googleapis.com/token',
                        scope: 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/cloud-platform',
                        iat: now,
                        exp: now + 3600
                    },
                    this.serviceAccount.private_key,
                    { algorithm: 'RS256' }
                );

                const tokenRes = await httpsRequest('https://oauth2.googleapis.com/token', {
                    method: 'POST'
                }, new URLSearchParams({
                    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
                    assertion
                }).toString());

                if (tokenRes.status === 200 && tokenRes.body && tokenRes.body.access_token) {
                    this.accessToken = tokenRes.body.access_token;
                    this.tokenExpiry = now + (tokenRes.body.expires_in || 3600);
                    return { 'Authorization': `Bearer ${this.accessToken}` };
                }
            } catch (e) {
                console.warn('Service Account token exchange error:', e.message);
            }
        }

        return {};
    }

    getBasePath(collection) {
        return `https://firestore.googleapis.com/v1/projects/${this.projectId}/databases/(default)/documents/${collection}`;
    }

    // ─── CRUD OPERATIONS (Admin SDK with REST Fallback) ───

    async getDocument(collection, docId) {
        if (this.adminDb) {
            const snap = await this.adminDb.collection(collection).doc(String(docId)).get();
            if (snap.exists) {
                return { id: snap.id, ...snap.data() };
            }
            return null;
        }

        const headers = await this.getAuthHeader();
        const url = `${this.getBasePath(collection)}/${encodeURIComponent(String(docId))}`;
        const res = await httpsRequest(url, { method: 'GET', headers });
        if (res.status === 200 && res.body) {
            return fromFirestoreDoc(res.body);
        }
        return null;
    }

    async listDocuments(collection) {
        if (this.adminDb) {
            const snap = await this.adminDb.collection(collection).get();
            return snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        }

        const headers = await this.getAuthHeader();
        const url = `${this.getBasePath(collection)}?pageSize=300`;
        const res = await httpsRequest(url, { method: 'GET', headers });
        if (res.status === 200 && res.body && res.body.documents) {
            return res.body.documents.map(fromFirestoreDoc);
        }
        return [];
    }

    async setDocument(collection, docId, data) {
        if (this.adminDb) {
            await this.adminDb.collection(collection).doc(String(docId)).set(data, { merge: true });
            return { id: String(docId), ...data };
        }

        const headers = await this.getAuthHeader();
        const payload = toFirestoreFields(data);
        const url = `${this.getBasePath(collection)}/${encodeURIComponent(String(docId))}`;
        const res = await httpsRequest(url, { method: 'PATCH', headers }, payload);
        if (res.status === 200 && res.body) {
            return fromFirestoreDoc(res.body);
        }
        if (res.status >= 400) {
            throw new Error(`Firestore write failed (HTTP ${res.status}): ${JSON.stringify(res.body)}`);
        }
        return { id: docId, ...data };
    }

    async addDocument(collection, data) {
        if (this.adminDb) {
            const ref = await this.adminDb.collection(collection).add(data);
            return { id: ref.id, ...data };
        }

        const headers = await this.getAuthHeader();
        const payload = toFirestoreFields(data);
        const url = this.getBasePath(collection);
        const res = await httpsRequest(url, { method: 'POST', headers }, payload);
        if (res.status === 200 && res.body) {
            return fromFirestoreDoc(res.body);
        }
        if (res.status >= 400) {
            throw new Error(`Firestore create failed (HTTP ${res.status}): ${JSON.stringify(res.body)}`);
        }
        return data;
    }

    async updateDocument(collection, docId, data) {
        if (this.adminDb) {
            await this.adminDb.collection(collection).doc(String(docId)).update(data);
            return { id: String(docId), ...data };
        }

        const headers = await this.getAuthHeader();
        const payload = toFirestoreFields(data);
        const maskFields = Object.keys(data).filter(k => k !== 'id').map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
        const url = `${this.getBasePath(collection)}/${encodeURIComponent(String(docId))}?${maskFields}`;
        const res = await httpsRequest(url, { method: 'PATCH', headers }, payload);
        if (res.status === 200 && res.body) {
            return fromFirestoreDoc(res.body);
        }
        if (res.status >= 400) {
            throw new Error(`Firestore patch failed (HTTP ${res.status}): ${JSON.stringify(res.body)}`);
        }
        return { id: docId, ...data };
    }

    async deleteDocument(collection, docId) {
        if (this.adminDb) {
            await this.adminDb.collection(collection).doc(String(docId)).delete();
            return true;
        }

        const headers = await this.getAuthHeader();
        const url = `${this.getBasePath(collection)}/${encodeURIComponent(String(docId))}`;
        const res = await httpsRequest(url, { method: 'DELETE', headers });
        return res.status === 200 || res.status === 204;
    }

    // ─── TRANSACTIONAL BOOKINGS & OWNERSHIP QUERIES (Admin SDK) ───

    normalizePhoneDigits(rawPhone) {
        const digits = String(rawPhone || '').replace(/\D/g, '');
        return digits.length >= 10 ? digits.slice(-10) : digits;
    }

    makeSlotKey(dateStr, slotStr) {
        const slug = String(slotStr || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        return `${String(dateStr || '').trim()}__${slug}`;
    }

    async getBookingsByDate(dateStr) {
        if (!this.adminDb) throw new Error('Durable Firestore Admin SDK not initialized');
        const snap = await this.adminDb.collection('bookings').where('date', '==', String(dateStr)).get();
        return snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    }

    async getSlotAvailabilityCounts(dateStr, allowedSlots) {
        const docs = await this.getBookingsByDate(dateStr);
        const canonicalMap = new Map();
        (allowedSlots || []).forEach(slot => {
            canonicalMap.set(String(slot).trim().toLowerCase(), slot);
        });
        const counts = {};
        docs.forEach(doc => {
            if (String(doc.status || '').trim().toLowerCase() === 'cancelled') return;
            const rawSlot = String(doc.time_slot || doc.timeSlot || '').trim();
            const canonicalSlot = canonicalMap.get(rawSlot.toLowerCase()) || rawSlot;
            counts[canonicalSlot] = (counts[canonicalSlot] || 0) + 1;
        });
        return counts;
    }

    async createBookingTransactional(input) {
        if (!this.adminDb) throw new Error('Durable Firestore Admin SDK not initialized');
        const db = this.adminDb;
        const cleanDate = String(input.date || '').trim();
        const cleanSlot = String(input.time_slot || '').trim();
        const slotLower = cleanSlot.toLowerCase();
        const slotDocId = this.makeSlotKey(cleanDate, cleanSlot);
        const userIdStr = String(input.user_id || '').trim();
        const phoneDigits = this.normalizePhoneDigits(input.phoneDigits || input.phone);
        const idemKeyRaw = String(input.idempotencyKey || '').trim();
        const idemDocId = idemKeyRaw
            ? crypto.createHash('sha256').update(`${userIdStr}:${idemKeyRaw}`).digest('hex').slice(0, 48)
            : '';

        return db.runTransaction(async (tx) => {
            const idemRef = idemDocId ? db.collection('booking_idempotency').doc(idemDocId) : null;
            let idemSnap = null;
            if (idemRef) {
                idemSnap = await tx.get(idemRef);
            }

            const lockRef = db.collection('slot_locks').doc(slotDocId);
            const lockSnap = await tx.get(lockRef);
            const dayQuery = db.collection('bookings').where('date', '==', cleanDate);
            const daySnap = await tx.get(dayQuery);
            const dayDocs = daySnap.docs.map(d => ({ id: d.id, ...d.data() }));
            const activeInSlot = dayDocs.filter(b =>
                String(b.status || '').trim().toLowerCase() !== 'cancelled' &&
                String(b.time_slot || b.timeSlot || '').trim().toLowerCase() === slotLower
            );

            if (idemSnap && idemSnap.exists) {
                const meta = idemSnap.data() || {};
                if (
                    String(meta.user_id || '') !== userIdStr ||
                    String(meta.date || '') !== cleanDate ||
                    String(meta.time_slot || '').trim().toLowerCase() !== slotLower
                ) {
                    const conflictErr = new Error('Idempotency-Key cannot be reused for a different user or time slot.');
                    conflictErr.code = 'IDEMPOTENCY_CONFLICT';
                    throw conflictErr;
                }
                const existingRef = String(meta.booking_ref || '');
                const existingDoc = dayDocs.find(d => d.id === existingRef || d.booking_ref === existingRef) ||
                    (await tx.get(db.collection('bookings').doc(existingRef))).data();
                if (existingDoc) {
                    const remainingSlots = Math.max(0, 3 - activeInSlot.length);
                    return {
                        idempotentReplay: true,
                        appointment: {
                            ...existingDoc,
                            id: existingRef,
                            bookingRef: existingDoc.booking_ref || existingRef,
                            phone: input.phoneFormatted || existingDoc.phone,
                            timeSlot: existingDoc.time_slot || cleanSlot,
                            consentTimestamp: existingDoc.consent_timestamp || input.consentTimestamp
                        },
                        remainingSlots
                    };
                }
            }

            // Duplicate check: same phone OR same authenticated user on non-cancelled booking in same slot
            const duplicate = activeInSlot.find(b => {
                const bPhone = this.normalizePhoneDigits(b.phone);
                const samePhone = Boolean(phoneDigits && bPhone && bPhone === phoneDigits);
                const bUser = String(b.user_id || '').trim();
                const sameUser = Boolean(userIdStr && bUser && bUser !== '0' && bUser === userIdStr);
                return samePhone || sameUser;
            });
            if (duplicate) {
                const dupErr = new Error(`You already have an appointment booked for ${cleanDate} at ${cleanSlot}.`);
                dupErr.code = 'DUPLICATE_BOOKING';
                throw dupErr;
            }

            if (activeInSlot.length >= 3) {
                const fullErr = new Error(`The ${cleanSlot} time slot on ${cleanDate} is Fully Booked (maximum 3 appointments reached). Please choose another time slot.`);
                fullErr.code = 'SLOT_FULL';
                throw fullErr;
            }

            const bookingRef = input.bookingRefGenerator(cleanDate);
            const nowIso = new Date().toISOString();
            const bookingDoc = {
                id: bookingRef,
                booking_ref: bookingRef,
                user_id: userIdStr,
                account_email: String(input.account_email || '').toLowerCase().trim(),
                name: input.name,
                email: input.email || '',
                phone: phoneDigits,
                program: input.program,
                branch: input.branch,
                date: cleanDate,
                time_slot: cleanSlot,
                mode: input.mode || 'In-Person',
                notes: input.notes || '',
                status: 'Pending',
                assigned_caller_id: 0,
                assigned_caller_name: 'Unassigned',
                call_status: 'Not Called',
                consent_timestamp: input.consentTimestamp,
                idempotency_key: idemKeyRaw,
                created_at: nowIso,
                updated_at: nowIso
            };

            const bookingDocRef = db.collection('bookings').doc(bookingRef);
            tx.set(bookingDocRef, bookingDoc);

            const nextCount = activeInSlot.length + 1;
            tx.set(lockRef, {
                date: cleanDate,
                time_slot: cleanSlot,
                active_count: nextCount,
                updated_at: nowIso
            }, { merge: true });

            if (idemRef) {
                tx.set(idemRef, {
                    booking_ref: bookingRef,
                    user_id: userIdStr,
                    date: cleanDate,
                    time_slot: cleanSlot,
                    created_at: nowIso
                });
            }

            const appointmentPayload = {
                id: bookingRef,
                bookingRef,
                booking_ref: bookingRef,
                user_id: userIdStr,
                name: input.name,
                email: input.email || '',
                phone: input.phoneFormatted || phoneDigits,
                program: input.program,
                branch: input.branch,
                date: cleanDate,
                timeSlot: cleanSlot,
                time_slot: cleanSlot,
                mode: input.mode || 'In-Person',
                notes: input.notes || '',
                status: 'Pending',
                consentTimestamp: input.consentTimestamp
            };

            const createdJobs = [];
            if (typeof input.buildNotificationJobs === 'function') {
                const jobs = input.buildNotificationJobs(appointmentPayload) || [];
                for (const job of jobs) {
                    if (!job || !job.id) continue;
                    tx.set(db.collection('notification_jobs').doc(String(job.id)), job);
                    createdJobs.push(job);
                }
            }

            return {
                idempotentReplay: false,
                appointment: appointmentPayload,
                createdJobs,
                remainingSlots: Math.max(0, 3 - nextCount)
            };
        });
    }

    async updateBookingAdminTransactional(idOrRef, updates = {}, buildConfirmationJobsFn = null) {
        if (!this.adminDb) throw new Error('Durable Firestore Admin SDK not initialized');
        const found = await this.findBookingRefAndData(idOrRef);
        if (!found) return { notFound: true };

        const db = this.adminDb;
        return db.runTransaction(async (tx) => {
            const snap = await tx.get(found.ref);
            if (!snap.exists) return { notFound: true };
            const current = { id: snap.id, ...snap.data() };
            const prevStatus = String(current.status || 'Pending').trim();
            const nextStatus = updates.status ? String(updates.status).trim() : prevStatus;
            const prevLower = prevStatus.toLowerCase();
            const nextLower = nextStatus.toLowerCase();

            const nextDate = updates.date ? String(updates.date).trim() : String(current.date || '').trim();
            const nextSlot = updates.time_slot
                ? String(updates.time_slot).trim()
                : (updates.timeSlot ? String(updates.timeSlot).trim() : String(current.time_slot || current.timeSlot || '').trim());

            const bookingRef = String(current.booking_ref || snap.id);
            const nowIso = new Date().toISOString();
            const patch = {
                updated_at: nowIso
            };
            if (updates.status) patch.status = nextStatus;
            if (updates.date) patch.date = nextDate;
            if (updates.time_slot || updates.timeSlot) patch.time_slot = nextSlot;
            if (updates.notes !== undefined) patch.notes = String(updates.notes);

            // Keep slot_locks accurate when cancelling an active booking
            let lockRef = null;
            let lockSnap = null;
            if (prevLower !== 'cancelled' && nextLower === 'cancelled') {
                const curDate = String(current.date || '').trim();
                const curSlot = String(current.time_slot || current.timeSlot || '').trim();
                if (curDate && curSlot) {
                    lockRef = db.collection('slot_locks').doc(this.makeSlotKey(curDate, curSlot));
                    lockSnap = await tx.get(lockRef);
                }
            }

            const transitionedToConfirmed = prevLower === 'pending' && nextLower === 'confirmed';
            const transitionedToCancelled = prevLower !== 'cancelled' && nextLower === 'cancelled';

            const savedBooking = {
                ...current,
                ...patch,
                id: bookingRef,
                bookingRef,
                booking_ref: bookingRef,
                date: nextDate,
                time_slot: nextSlot,
                timeSlot: nextSlot,
                status: nextStatus
            };

            const candidateJobs = (transitionedToConfirmed && typeof buildConfirmationJobsFn === 'function')
                ? (buildConfirmationJobsFn(savedBooking) || [])
                : [];
            const jobSnaps = [];
            for (const job of candidateJobs) {
                if (!job || !job.id) continue;
                const jRef = db.collection('notification_jobs').doc(String(job.id));
                const jSnap = await tx.get(jRef);
                jobSnaps.push({ jRef, jSnap, job });
            }

            tx.update(found.ref, patch);

            if (lockRef && lockSnap && lockSnap.exists) {
                const curCount = Number(lockSnap.data()?.active_count || 0);
                tx.set(lockRef, { active_count: Math.max(0, curCount - 1), updated_at: nowIso }, { merge: true });
            }

            const createdJobs = [];
            for (const { jRef, jSnap, job } of jobSnaps) {
                if (!jSnap.exists) {
                    tx.set(jRef, job);
                    createdJobs.push(job);
                }
            }

            return {
                found: true,
                previousStatus: prevStatus,
                transitionedToConfirmed,
                transitionedToCancelled,
                booking: savedBooking,
                createdJobs
            };
        });
    }

    async getNotificationJob(jobId) {
        if (!this.adminDb) return null;
        const snap = await this.adminDb.collection('notification_jobs').doc(String(jobId)).get();
        return snap.exists ? { id: snap.id, ...snap.data() } : null;
    }

    async createNotificationJobIfAbsent(job) {
        if (!this.adminDb || !job || !job.id) return { created: false, job };
        const ref = this.adminDb.collection('notification_jobs').doc(String(job.id));
        return this.adminDb.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            if (snap.exists) {
                return { created: false, job: { id: snap.id, ...snap.data() } };
            }
            tx.set(ref, job);
            return { created: true, job };
        });
    }

    async claimNotificationJob(jobId, opts = {}) {
        if (!this.adminDb || !jobId) return { claimed: false, reason: 'unavailable' };
        const ref = this.adminDb.collection('notification_jobs').doc(String(jobId));
        return this.adminDb.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            if (!snap.exists) return { claimed: false, reason: 'not_found' };
            const job = { id: snap.id, ...snap.data() };
            const status = String(job.status || 'pending');
            if (status === 'delivered' || (status === 'provider_accepted' && !opts.allowResendAccepted)) {
                return { claimed: false, reason: 'already_sent', job };
            }
            const nowMs = Date.now();
            if (status === 'in_progress' && job.lease_until && Date.parse(job.lease_until) > nowMs) {
                return { claimed: false, reason: 'in_progress', job };
            }
            const attempts = Number(job.attempts || 0);
            const maxAttempts = Number(job.max_attempts || 3);
            if (!opts.force && attempts >= maxAttempts) {
                return { claimed: false, reason: 'max_attempts_reached', job };
            }
            const leaseUntil = new Date(nowMs + 30000).toISOString();
            const nowIso = new Date(nowMs).toISOString();
            const nextAttempts = attempts + 1;
            const patch = {
                status: 'in_progress',
                attempts: nextAttempts,
                lease_until: leaseUntil,
                last_attempt_at: nowIso,
                updated_at: nowIso
            };
            if (opts.force && nextAttempts > maxAttempts) {
                patch.max_attempts = nextAttempts;
            }
            tx.update(ref, patch);
            return { claimed: true, job: { ...job, ...patch } };
        });
    }

    async updateNotificationJob(jobId, patch) {
        if (!this.adminDb || !jobId) return null;
        const ref = this.adminDb.collection('notification_jobs').doc(String(jobId));
        const next = { ...patch, lease_until: '', updated_at: new Date().toISOString() };
        await ref.set(next, { merge: true });
        return { id: String(jobId), ...next };
    }

    async listNotificationJobs(limit = 60) {
        if (!this.adminDb) return [];
        const snap = await this.adminDb.collection('notification_jobs').get();
        const docs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        docs.sort((a, b) => String(b.updated_at || b.created_at || '').localeCompare(String(a.updated_at || a.created_at || '')));
        return docs.slice(0, limit);
    }

    async listDueNotificationJobs(limit = 10) {
        if (!this.adminDb) return [];
        const snap = await this.adminDb.collection('notification_jobs').where('retryable', '==', true).limit(40).get();
        const nowMs = Date.now();
        const due = snap.docs
            .map(d => ({ id: d.id, ...d.data() }))
            .filter(j => {
                const st = String(j.status || '');
                if (st !== 'pending' && st !== 'failed') return false;
                if (Number(j.attempts || 0) >= Number(j.max_attempts || 3)) return false;
                if (j.next_retry_at && Date.parse(j.next_retry_at) > nowMs) return false;
                return true;
            });
        due.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
        return due.slice(0, limit);
    }

    async findNotificationJobByProviderId(providerMessageId) {
        if (!this.adminDb || !providerMessageId) return null;
        const snap = await this.adminDb.collection('notification_jobs')
            .where('provider_message_id', '==', String(providerMessageId))
            .limit(1)
            .get();
        if (snap.empty) return null;
        const d = snap.docs[0];
        return { id: d.id, ...d.data() };
    }

    async recordWebhookEventOnce(svixId, meta = {}) {
        if (!this.adminDb || !svixId) return { duplicate: false };
        const ref = this.adminDb.collection('webhook_events').doc(String(svixId));
        return this.adminDb.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            if (snap.exists) return { duplicate: true };
            tx.set(ref, {
                svix_id: String(svixId),
                event_type: String(meta.event_type || ''),
                email_id: String(meta.email_id || ''),
                received_at: new Date().toISOString()
            });
            return { duplicate: false };
        });
    }

    async findBookingRefAndData(idOrRef) {
        if (!this.adminDb) throw new Error('Durable Firestore Admin SDK not initialized');
        const key = String(idOrRef || '').trim();
        if (!key) return null;

        const directRef = this.adminDb.collection('bookings').doc(key);
        const directSnap = await directRef.get();
        if (directSnap.exists) {
            return { ref: directRef, data: { id: directSnap.id, ...directSnap.data() } };
        }

        const byRefSnap = await this.adminDb.collection('bookings').where('booking_ref', '==', key).limit(1).get();
        if (!byRefSnap.empty) {
            const d = byRefSnap.docs[0];
            return { ref: d.ref, data: { id: d.id, ...d.data() } };
        }

        if (/^\d+$/.test(key)) {
            const byNumSnap = await this.adminDb.collection('bookings').where('id', '==', Number(key)).limit(1).get();
            if (!byNumSnap.empty) {
                const d = byNumSnap.docs[0];
                return { ref: d.ref, data: { id: d.id, ...d.data() } };
            }
        }
        return null;
    }

    async cancelBookingTransactional(idOrRef, authorizeFn) {
        if (!this.adminDb) throw new Error('Durable Firestore Admin SDK not initialized');
        const found = await this.findBookingRefAndData(idOrRef);
        if (!found) return { notFound: true };

        return this.adminDb.runTransaction(async (tx) => {
            const snap = await tx.get(found.ref);
            if (!snap.exists) return { notFound: true };
            const current = { id: snap.id, ...snap.data() };

            if (typeof authorizeFn === 'function' && !authorizeFn(current)) {
                return { forbidden: true };
            }

            const stLower = String(current.status || '').trim().toLowerCase();
            if (stLower === 'cancelled') {
                return { alreadyCancelled: true, appointment: current };
            }
            if (stLower === 'completed') {
                return { invalidState: true, message: 'Completed appointments cannot be cancelled.' };
            }

            const cleanDate = String(current.date || '').trim();
            const cleanSlot = String(current.time_slot || current.timeSlot || '').trim();
            let lockSnap = null;
            let lockRef = null;
            if (cleanDate && cleanSlot) {
                lockRef = this.adminDb.collection('slot_locks').doc(this.makeSlotKey(cleanDate, cleanSlot));
                lockSnap = await tx.get(lockRef);
            }

            const nowIso = new Date().toISOString();
            tx.update(found.ref, { status: 'Cancelled', updated_at: nowIso });
            if (lockRef && lockSnap && lockSnap.exists) {
                const curCount = Number(lockSnap.data()?.active_count || 0);
                tx.set(lockRef, { active_count: Math.max(0, curCount - 1), updated_at: nowIso }, { merge: true });
            }

            return { cancelled: true, appointment: { ...current, status: 'Cancelled', updated_at: nowIso } };
        });
    }

    async isIdempotencyReplay(userId, idempotencyKey) {
        if (!this.adminDb || !idempotencyKey) return false;
        const idemDocId = crypto.createHash('sha256').update(`${String(userId || '')}:${String(idempotencyKey)}`).digest('hex').slice(0, 48);
        const snap = await this.adminDb.collection('booking_idempotency').doc(idemDocId).get();
        return snap.exists;
    }

    async getBookingsForOwner(user, ownerMatchesFn) {
        if (!this.adminDb) throw new Error('Durable Firestore Admin SDK not initialized');
        const byDocId = new Map();
        const uidCandidates = new Set();
        if (user && user.uid) uidCandidates.add(String(user.uid));
        if (user && user.id !== undefined && user.id !== null) uidCandidates.add(String(user.id));

        for (const uid of uidCandidates) {
            if (!uid || uid === '0') continue;
            const snap = await this.adminDb.collection('bookings').where('user_id', '==', uid).get();
            snap.docs.forEach(d => byDocId.set(d.id, { id: d.id, ...d.data() }));
        }

        const verifiedEmail = String((user && user.email) || '').toLowerCase().trim();
        if (verifiedEmail && (user.emailVerified === true || !user.isFirebaseUser)) {
            const snapEmail = await this.adminDb.collection('bookings').where('email', '==', verifiedEmail).get();
            snapEmail.docs.forEach(d => byDocId.set(d.id, { id: d.id, ...d.data() }));
        }

        const results = [];
        for (const doc of byDocId.values()) {
            if (!ownerMatchesFn || ownerMatchesFn(user, doc)) {
                results.push(doc);
            }
        }
        results.sort((a, b) => String(b.created_at || b.date || '').localeCompare(String(a.created_at || a.date || '')));
        return results;
    }

    // ─── HIGH-LEVEL ENTITY WORKFLOWS ───

    // Users
    async findUserByEmail(email) {
        if (!email) return null;
        const clean = email.toLowerCase().trim();
        const all = await this.listDocuments('users');
        return all.find(u => (u.email || '').toLowerCase().trim() === clean) || null;
    }

    // Appointments
    async createBooking(booking) {
        const id = booking.id || `CCC-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;
        return this.setDocument('bookings', id, {
            ...booking,
            booking_ref: booking.booking_ref || id,
            created_at: booking.created_at || new Date().toISOString()
        });
    }

    async getBookingsForEmail(email) {
        if (!email) return [];
        const clean = email.toLowerCase().trim();
        const all = await this.listDocuments('bookings');
        return all.filter(b => (b.email || '').toLowerCase().trim() === clean);
    }

    // Callers
    async findCallerByEmail(email) {
        if (!email) return null;
        const clean = email.toLowerCase().trim();
        const all = await this.listDocuments('callers');
        return all.find(c => (c.email || '').toLowerCase().trim() === clean) || null;
    }

    // Customers
    async createCustomer(customer) {
        const id = customer.id || `CUST-${Date.now()}`;
        return this.setDocument('customers', id, {
            ...customer,
            created_at: customer.created_at || new Date().toISOString()
        });
    }

    // Activity Logs
    async logActivity(log) {
        const id = `ACT-${Date.now()}-${Math.floor(100 + Math.random() * 900)}`;
        return this.setDocument('caller_activities', id, {
            ...log,
            created_at: new Date().toISOString()
        });
    }
}

module.exports = new FirestoreService();
