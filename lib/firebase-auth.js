import crypto from 'node:crypto';

const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const DEFAULT_FIREBASE_PROJECT_ID = 'gen-lang-client-0165446574';
const DEFAULT_ALLOWED_EMAIL = 'hanawaeltag12@gmail.com';

let cachedCerts = null;
let certsExpiresAtMs = 0;

function decodeBase64Url(str) {
  const normalized = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, 'base64');
}

function parseMaxAgeMs(cacheControl = '') {
  const match = String(cacheControl).match(/max-age=(\d+)/i);
  const seconds = match ? Number(match[1]) : 3600;
  return Math.max(60, Number.isFinite(seconds) ? seconds : 3600) * 1000;
}

export async function getFirebasePublicCerts({ forceRefresh = false, fetchImpl = fetch } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedCerts && now < certsExpiresAtMs) {
    return cachedCerts;
  }

  const res = await fetchImpl(FIREBASE_CERTS_URL);
  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase Auth public certificates (HTTP ${res.status}).`);
  }

  const certs = await res.json();
  if (!certs || typeof certs !== 'object' || Object.keys(certs).length === 0) {
    throw new Error('Firebase Auth public certificates response was empty.');
  }

  const cacheControl = res.headers?.get?.('cache-control') || '';
  cachedCerts = certs;
  certsExpiresAtMs = now + parseMaxAgeMs(cacheControl);
  return cachedCerts;
}

export function clearFirebaseCertCache() {
  cachedCerts = null;
  certsExpiresAtMs = 0;
}

export function getAllowedEmailsConfig() {
  const raw = process.env.ALLOWED_USER_EMAIL || DEFAULT_ALLOWED_EMAIL;
  return raw
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export function getAllowedUidsConfig() {
  const raw = process.env.ALLOWED_USER_UID || '';
  return raw
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);
}

export async function verifyFirebaseIdToken(
  token,
  {
    projectId = process.env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID,
    nowSec = Math.floor(Date.now() / 1000),
    certsOverride = null,
    fetchImpl = fetch,
  } = {}
) {
  if (!token || typeof token !== 'string') {
    const err = new Error('Missing Firebase ID token.');
    err.status = 401;
    throw err;
  }

  const parts = token.trim().split('.');
  if (parts.length !== 3) {
    const err = new Error('Malformed Firebase ID token.');
    err.status = 401;
    throw err;
  }

  const [headerB64, payloadB64, sigB64] = parts;
  let header;
  let payload;
  try {
    header = JSON.parse(decodeBase64Url(headerB64).toString('utf8'));
    payload = JSON.parse(decodeBase64Url(payloadB64).toString('utf8'));
  } catch {
    const err = new Error('Could not decode Firebase ID token.');
    err.status = 401;
    throw err;
  }

  if (header?.alg !== 'RS256' || !header?.kid) {
    const err = new Error('Unsupported or missing Firebase ID token algorithm/key ID.');
    err.status = 401;
    throw err;
  }

  let certs = certsOverride || (await getFirebasePublicCerts({ fetchImpl }));
  let certPem = certs[header.kid];
  if (!certPem && !certsOverride) {
    certs = await getFirebasePublicCerts({ forceRefresh: true, fetchImpl });
    certPem = certs[header.kid];
  }

  if (!certPem) {
    const err = new Error('Firebase ID token signing key was not found.');
    err.status = 401;
    throw err;
  }

  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'utf8');
  const signature = decodeBase64Url(sigB64);

  let signatureValid = false;
  try {
    signatureValid = crypto.verify('RSA-SHA256', signingInput, certPem, signature);
  } catch {
    signatureValid = false;
  }

  if (!signatureValid) {
    const err = new Error('Invalid Firebase ID token signature.');
    err.status = 401;
    throw err;
  }

  const expectedIssuer = `https://securetoken.google.com/${projectId}`;
  if (payload.aud !== projectId) {
    const err = new Error('Firebase ID token audience mismatch.');
    err.status = 401;
    throw err;
  }
  if (payload.iss !== expectedIssuer) {
    const err = new Error('Firebase ID token issuer mismatch.');
    err.status = 401;
    throw err;
  }
  if (!payload.sub || typeof payload.sub !== 'string' || payload.sub.length > 128) {
    const err = new Error('Firebase ID token subject (uid) is invalid.');
    err.status = 401;
    throw err;
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    const err = new Error('Firebase ID token has expired. Refresh your session and try again.');
    err.status = 401;
    throw err;
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    const err = new Error('Firebase ID token issued-at timestamp is invalid.');
    err.status = 401;
    throw err;
  }
  if (payload.auth_time !== undefined && (typeof payload.auth_time !== 'number' || payload.auth_time > nowSec + 300)) {
    const err = new Error('Firebase ID token auth_time timestamp is invalid.');
    err.status = 401;
    throw err;
  }

  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '',
    emailVerified: payload.email_verified === true,
    name: typeof payload.name === 'string' ? payload.name : '',
    claims: payload,
  };
}

export function isAuthorizedUser(decodedUser) {
  if (!decodedUser || !decodedUser.uid) return false;
  const allowedEmails = getAllowedEmailsConfig();
  const allowedUids = getAllowedUidsConfig();

  if (allowedUids.length > 0 && !allowedUids.includes(decodedUser.uid)) {
    return false;
  }

  if (allowedEmails.length > 0) {
    if (!decodedUser.email || !decodedUser.emailVerified) return false;
    if (!allowedEmails.includes(decodedUser.email.toLowerCase())) return false;
  }

  return true;
}

export function createFirebaseAuthMiddleware({
  verifyTokenFn = verifyFirebaseIdToken,
  isAllowedFn = isAuthorizedUser,
} = {}) {
  return async (req, res, next) => {
    const authHeader = req.headers?.authorization || '';
    const match = String(authHeader).match(/^Bearer\s+(.+)$/i);
    if (!match || !match[1]) {
      return res.status(401).json({
        status: 'unauthorized',
        error: 'Authentication required. Include a valid Firebase ID token in the Authorization header.',
      });
    }

    try {
      const decoded = await verifyTokenFn(match[1].trim());
      if (!isAllowedFn(decoded)) {
        return res.status(403).json({
          status: 'forbidden',
          error: 'This Diary75 backend is restricted to the authorized owner account.',
        });
      }
      req.user = decoded;
      return next();
    } catch (err) {
      const status = Number(err?.status) === 403 ? 403 : 401;
      return res.status(status).json({
        status: status === 403 ? 'forbidden' : 'unauthorized',
        error: err?.message || 'Invalid or expired Firebase authentication token.',
      });
    }
  };
}

export function createFixedWindowRateLimiter({
  windowMs = 60_000,
  maxRequests = 30,
  keyFn = (req) => req.ip || 'unknown',
  label = 'API',
} = {}) {
  const buckets = new Map();
  let lastPrune = Date.now();

  return (req, res, next) => {
    const now = Date.now();
    if (now - lastPrune > windowMs * 2) {
      for (const [k, entry] of buckets.entries()) {
        if (now >= entry.resetAt) buckets.delete(k);
      }
      lastPrune = now;
    }

    const key = String(keyFn(req) || 'unknown');
    let entry = buckets.get(key);
    if (!entry || now >= entry.resetAt) {
      entry = { count: 0, resetAt: now + windowMs };
      buckets.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, maxRequests - entry.count);
    res.setHeader('X-RateLimit-Limit', String(maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(remaining));

    if (entry.count > maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        status: 'rate_limited',
        error: `${label} rate limit exceeded. Please wait ${retryAfterSec}s and try again.`,
      });
    }

    return next();
  };
}
