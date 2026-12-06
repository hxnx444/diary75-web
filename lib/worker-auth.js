const FIREBASE_JWK_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const CACHE_KEY_URL = FIREBASE_JWK_URL;
const DEFAULT_FIREBASE_PROJECT_ID = 'gen-lang-client-0165446574';
const DEFAULT_ALLOWED_EMAIL = 'hanawaeltag12@gmail.com';

let memoryJwks = null;
let memoryJwksExpiresAtMs = 0;
const importedKeyCache = new Map();

function decodeBase64UrlToBytes(b64u) {
  const normalized = String(b64u || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeBase64UrlJson(b64u) {
  const bytes = decodeBase64UrlToBytes(b64u);
  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text);
}

function parseMaxAgeSeconds(cacheControl = '') {
  const match = String(cacheControl).match(/max-age=(\d+)/i);
  const seconds = match ? Number(match[1]) : 3600;
  return Math.max(60, Number.isFinite(seconds) ? seconds : 3600);
}

function mapJwksByKid(jwksPayload) {
  const keys = Array.isArray(jwksPayload?.keys) ? jwksPayload.keys : [];
  const byKid = {};
  for (const key of keys) {
    if (key && typeof key.kid === 'string' && key.kid) {
      byKid[key.kid] = key;
    }
  }
  return byKid;
}

export function clearWorkerAuthCache() {
  memoryJwks = null;
  memoryJwksExpiresAtMs = 0;
  importedKeyCache.clear();
}

export async function getFirebasePublicJwks({ forceRefresh = false, fetchImpl = fetch } = {}) {
  const now = Date.now();
  if (!forceRefresh && memoryJwks && now < memoryJwksExpiresAtMs) {
    return memoryJwks;
  }

  const edgeCache = typeof caches !== 'undefined' && caches?.default ? caches.default : null;
  if (!forceRefresh && edgeCache) {
    try {
      const cachedRes = await edgeCache.match(CACHE_KEY_URL);
      if (cachedRes) {
        const cachedPayload = await cachedRes.json();
        const byKid = mapJwksByKid(cachedPayload);
        if (Object.keys(byKid).length > 0) {
          memoryJwks = byKid;
          memoryJwksExpiresAtMs = now + 300_000;
          return memoryJwks;
        }
      }
    } catch {
      // Ignore edge cache read errors and fetch fresh JWKs
    }
  }

  const res = await fetchImpl(FIREBASE_JWK_URL);
  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase Auth JWK keys (HTTP ${res.status}).`);
  }

  const payload = await res.json();
  const byKid = mapJwksByKid(payload);
  if (Object.keys(byKid).length === 0) {
    throw new Error('Firebase Auth JWK response contained no signing keys.');
  }

  const maxAgeSec = parseMaxAgeSeconds(res.headers?.get?.('cache-control') || '');
  memoryJwks = byKid;
  memoryJwksExpiresAtMs = now + maxAgeSec * 1000;
  importedKeyCache.clear();

  if (edgeCache) {
    try {
      const cacheRes = new Response(JSON.stringify(payload), {
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': `public, max-age=${maxAgeSec}`,
        },
      });
      await edgeCache.put(CACHE_KEY_URL, cacheRes);
    } catch {
      // Ignore edge cache write errors in non-edge runtimes
    }
  }

  return memoryJwks;
}

async function importRsaVerifyKey(jwk, kid, useCache = true) {
  if (useCache && importedKeyCache.has(kid)) {
    return importedKeyCache.get(kid);
  }
  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
  if (useCache) {
    importedKeyCache.set(kid, cryptoKey);
  }
  return cryptoKey;
}

export function getAllowedEmailsConfig(env = {}) {
  const raw = env?.ALLOWED_USER_EMAIL || DEFAULT_ALLOWED_EMAIL;
  return String(raw)
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export function getAllowedUidsConfig(env = {}) {
  const raw = env?.ALLOWED_USER_UID || '';
  return String(raw)
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);
}

export async function verifyFirebaseIdTokenWorker(
  token,
  {
    env = {},
    projectId = env?.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID,
    nowSec = Math.floor(Date.now() / 1000),
    jwksOverride = null,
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
    header = decodeBase64UrlJson(headerB64);
    payload = decodeBase64UrlJson(payloadB64);
  } catch {
    const err = new Error('Could not decode Firebase ID token.');
    err.status = 401;
    throw err;
  }

  if (header?.alg !== 'RS256' || typeof header?.kid !== 'string' || !header.kid) {
    const err = new Error('Unsupported or missing Firebase ID token algorithm/key ID.');
    err.status = 401;
    throw err;
  }

  let jwks = jwksOverride ? (jwksOverride.keys ? mapJwksByKid(jwksOverride) : jwksOverride) : await getFirebasePublicJwks({ fetchImpl });
  let jwk = jwks[header.kid];
  if (!jwk && !jwksOverride) {
    jwks = await getFirebasePublicJwks({ forceRefresh: true, fetchImpl });
    jwk = jwks[header.kid];
  }

  if (!jwk) {
    const err = new Error('Firebase ID token signing key was not found.');
    err.status = 401;
    throw err;
  }

  let signatureValid = false;
  try {
    const cryptoKey = await importRsaVerifyKey(jwk, header.kid, !jwksOverride);
    const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
    const signatureBytes = decodeBase64UrlToBytes(sigB64);
    signatureValid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      cryptoKey,
      signatureBytes,
      signingInput
    );
  } catch {
    signatureValid = false;
  }

  if (!signatureValid) {
    const err = new Error('Invalid Firebase ID token signature.');
    err.status = 401;
    throw err;
  }

  const cleanProjectId = String(projectId || DEFAULT_FIREBASE_PROJECT_ID).trim();
  const expectedIssuer = `https://securetoken.google.com/${cleanProjectId}`;

  if (payload.aud !== cleanProjectId) {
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
  if (
    payload.auth_time !== undefined &&
    (typeof payload.auth_time !== 'number' || payload.auth_time > nowSec + 300)
  ) {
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

export function isAuthorizedWorkerUser(decodedUser, env = {}) {
  if (!decodedUser || !decodedUser.uid) return false;
  const allowedEmails = getAllowedEmailsConfig(env);
  const allowedUids = getAllowedUidsConfig(env);

  if (allowedUids.length > 0 && !allowedUids.includes(decodedUser.uid)) {
    return false;
  }

  if (allowedEmails.length > 0) {
    if (!decodedUser.email || !decodedUser.emailVerified) return false;
    if (!allowedEmails.includes(decodedUser.email.toLowerCase())) return false;
  }

  return true;
}

export async function authenticateWorkerRequest(request, env = {}, options = {}) {
  const authHeader = request.headers.get('Authorization') || '';
  const match = String(authHeader).match(/^Bearer\s+(.+)$/i);
  if (!match || !match[1]) {
    return {
      ok: false,
      status: 401,
      body: {
        status: 'unauthorized',
        error: 'Authentication required. Include a valid Firebase ID token in the Authorization header.',
      },
    };
  }

  try {
    const verifyFn = options.verifyTokenFn || verifyFirebaseIdTokenWorker;
    const isAllowedFn = options.isAllowedFn || isAuthorizedWorkerUser;
    const decoded = await verifyFn(match[1].trim(), { env, ...options });
    if (!isAllowedFn(decoded, env)) {
      return {
        ok: false,
        status: 403,
        body: {
          status: 'forbidden',
          error: 'This Diary75 backend is restricted to the authorized owner account.',
        },
      };
    }
    return { ok: true, user: decoded };
  } catch (err) {
    const status = Number(err?.status) === 403 ? 403 : 401;
    return {
      ok: false,
      status,
      body: {
        status: status === 403 ? 'forbidden' : 'unauthorized',
        error: err?.message || 'Invalid or expired Firebase authentication token.',
      },
    };
  }
}
