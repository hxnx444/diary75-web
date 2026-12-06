import { getMimiStatus, runMimiTurn } from '../lib/mimi-agent.js';
import { authenticateWorkerRequest } from '../lib/worker-auth.js';
export { RateLimiterDO } from '../lib/rate-limiter-do.js';

const DEFAULT_ALLOWED_ORIGINS = ['https://hxnx444.github.io'];
const MAX_CHAT_BODY_BYTES = 15 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_EXTRACTED_CHARS = 200_000;

const PLAIN_TEXT_EXTS = new Set([
  'txt',
  'md',
  'markdown',
  'csv',
  'json',
  'log',
  'yaml',
  'yml',
  'py',
  'js',
  'ts',
  'html',
  'css',
  'xml',
]);

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);

const HEAVY_BINARY_EXTS = new Set(['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'ods']);

function getExtension(fileName = '') {
  const idx = String(fileName).lastIndexOf('.');
  return idx !== -1 ? String(fileName).slice(idx + 1).toLowerCase() : '';
}

function clampText(text) {
  const normalized = String(text || '').replace(/\u0000/g, '').trim();
  if (normalized.length <= MAX_EXTRACTED_CHARS) {
    return { text: normalized, truncated: false };
  }
  return {
    text: normalized.slice(0, MAX_EXTRACTED_CHARS) + '\n\n[Truncated for index size limit]',
    truncated: true,
  };
}

function getAllowedOrigins(env) {
  const set = new Set(DEFAULT_ALLOWED_ORIGINS);
  const rawExtra = String(env?.ALLOWED_ORIGIN || '').trim();
  if (rawExtra) {
    for (const part of rawExtra.split(',')) {
      const cleaned = part.trim().replace(/\/+$/, '');
      if (cleaned) set.add(cleaned);
    }
  }
  return set;
}

function buildCorsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  if (!origin) {
    // Non-browser clients (such as Android native requests) omit Origin
    return { allowed: true, hasOrigin: false, headers: {} };
  }

  const normalizedOrigin = origin.replace(/\/+$/, '');
  const allowedOrigins = getAllowedOrigins(env);
  if (!allowedOrigins.has(normalizedOrigin)) {
    return { allowed: false, hasOrigin: true, headers: {} };
  }

  return {
    allowed: true,
    hasOrigin: true,
    headers: {
      'Access-Control-Allow-Origin': origin,
      Vary: 'Origin',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400',
    },
  };
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

function getClientIp(request) {
  const cfIp = request.headers.get('CF-Connecting-IP');
  if (cfIp) return cfIp.trim();
  const forwarded = request.headers.get('X-Forwarded-For');
  if (forwarded) return forwarded.split(',')[0].trim();
  return 'unknown';
}

async function enforceRateLimit(env, { key, maxRequests, windowMs = 60_000, label = 'API' }) {
  if (!env?.RATE_LIMITER) {
    return {
      ok: false,
      status: 503,
      headers: {},
      body: {
        status: 'error',
        error: 'Rate limiter binding (RATE_LIMITER) is not configured on the Worker.',
      },
    };
  }

  const id = env.RATE_LIMITER.idFromName(key);
  const stub = env.RATE_LIMITER.get(id);
  const rl = await stub.consume({ key, maxRequests, windowMs });

  const headers = {
    'X-RateLimit-Limit': String(rl.limit),
    'X-RateLimit-Remaining': String(rl.remaining),
  };

  if (!rl.allowed) {
    headers['Retry-After'] = String(rl.retryAfterSec);
    return {
      ok: false,
      status: 429,
      headers,
      body: {
        status: 'rate_limited',
        error: `${label} rate limit exceeded. Please wait ${rl.retryAfterSec}s and try again.`,
      },
    };
  }

  return { ok: true, headers };
}

function handleFirebaseConfig(env, corsHeaders) {
  const apiKey = String(env?.FIREBASE_API_KEY || '').trim();
  const driveOAuthClientId = String(env?.DRIVE_OAUTH_CLIENT_ID || '').trim();

  if (!apiKey) {
    return jsonResponse(
      {
        configured: false,
        driveOAuthClientId,
      },
      200,
      corsHeaders
    );
  }

  return jsonResponse(
    {
      configured: true,
      config: {
        apiKey,
        authDomain: env.FIREBASE_AUTH_DOMAIN || '',
        projectId: env.FIREBASE_PROJECT_ID || '',
        storageBucket: env.FIREBASE_STORAGE_BUCKET || '',
        messagingSenderId: env.FIREBASE_MESSAGING_SENDER_ID || '',
        appId: env.FIREBASE_APP_ID || '',
      },
      databaseId: env.FIRESTORE_DATABASE_ID || '(default)',
      appCheckSiteKey: env.FIREBASE_APP_CHECK_SITE_KEY || '',
      driveOAuthClientId,
    },
    200,
    corsHeaders
  );
}

async function extractTextOnWorker(file) {
  const fileName = String(file?.name || '');
  const mimeType = String(file?.type || '');
  const ext = getExtension(fileName);
  const lowerMime = mimeType.toLowerCase();

  if (
    PLAIN_TEXT_EXTS.has(ext) ||
    lowerMime.startsWith('text/') ||
    lowerMime === 'application/json'
  ) {
    const raw = await file.text();
    const { text, truncated } = clampText(raw);
    return {
      httpStatus: 200,
      payload: {
        status: text ? 'extracted' : 'downloaded',
        text,
        error: text ? '' : 'Text file is empty.',
        meta: { charCount: text.length, truncated, workerExtracted: true },
      },
    };
  }

  if (IMAGE_EXTS.has(ext) || lowerMime.startsWith('image/')) {
    return {
      httpStatus: 200,
      payload: {
        status: 'extracted',
        text: `[Image file: ${fileName}, MIME: ${mimeType || `image/${ext}`}]`,
        error: '',
        meta: { isImage: true, charCount: 0, workerExtracted: true },
      },
    };
  }

  if (
    HEAVY_BINARY_EXTS.has(ext) ||
    lowerMime === 'application/pdf' ||
    lowerMime.includes('wordprocessingml') ||
    lowerMime.includes('presentationml') ||
    lowerMime.includes('spreadsheetml') ||
    lowerMime === 'application/msword' ||
    lowerMime === 'application/vnd.ms-powerpoint' ||
    lowerMime === 'application/vnd.ms-excel' ||
    lowerMime === 'application/vnd.oasis.opendocument.spreadsheet'
  ) {
    return {
      httpStatus: 422,
      payload: {
        status: 'unsupported_binary',
        supportedByClient: true,
        fileName,
        mimeType,
        extension: ext,
        text: '',
        error:
          'Binary document extraction (PDF/DOCX/PPTX/XLSX/ODS) is handled client-side in Diary75 Web or by the Node.js backend to stay within Cloudflare Workers Free CPU and memory limits. The uploaded file should be kept safely in Google Drive.',
        meta: {
          charCount: 0,
          sizeBytes: Number(file?.size) || 0,
          workerBinaryUnsupported: true,
          recommendedExtractor: 'client_browser_or_node',
        },
      },
    };
  }

  return {
    httpStatus: 200,
    payload: {
      status: 'downloaded',
      text: '',
      error: `Format (${ext || mimeType || 'unknown'}) is stored safely for download, but text extraction is not supported.`,
      meta: { charCount: 0, workerExtracted: true },
    },
  };
}

export function createWorkerHandler({
  mimiTurnFn = runMimiTurn,
  authFn = authenticateWorkerRequest,
} = {}) {
  return {
    async fetch(request, env = {}) {
      const url = new URL(request.url);
      const pathname = url.pathname;
      const cors = buildCorsHeaders(request, env);

      if (request.method === 'OPTIONS') {
        if (!cors.allowed) {
          return jsonResponse({ status: 'forbidden', error: 'Origin not allowed by CORS policy.' }, 403);
        }
        return new Response(null, { status: 204, headers: cors.headers });
      }

      if (cors.hasOrigin && !cors.allowed) {
        return jsonResponse({ status: 'forbidden', error: 'Origin not allowed by CORS policy.' }, 403);
      }

      if (request.method === 'GET' && pathname === '/health') {
        return jsonResponse(
          {
            ok: true,
            status: 'healthy',
            service: 'diary75-backend',
            runtime: 'cloudflare-worker',
            timestamp: new Date().toISOString(),
          },
          200,
          cors.headers
        );
      }

      if (request.method === 'GET' && pathname === '/api/mimi/status') {
        return jsonResponse(getMimiStatus(env, { runtime: 'cloudflare-worker' }), 200, cors.headers);
      }

      if (request.method === 'GET' && pathname === '/api/firebase-config') {
        return handleFirebaseConfig(env, cors.headers);
      }

      if (request.method === 'POST' && pathname === '/api/extract') {
        const ipLimit = await enforceRateLimit(env, {
          key: `ip:${getClientIp(request)}`,
          maxRequests: Number(env?.IP_RATE_LIMIT_PER_MIN) || 60,
          label: 'IP',
        });
        if (!ipLimit.ok) {
          return jsonResponse(ipLimit.body, ipLimit.status, { ...cors.headers, ...ipLimit.headers });
        }

        const auth = await authFn(request, env);
        if (!auth.ok) {
          return jsonResponse(auth.body, auth.status, { ...cors.headers, ...ipLimit.headers });
        }

        const userLimit = await enforceRateLimit(env, {
          key: `extract:${auth.user.uid}`,
          maxRequests: Number(env?.EXTRACT_RATE_LIMIT_PER_MIN) || 30,
          label: 'Extraction',
        });
        if (!userLimit.ok) {
          return jsonResponse(userLimit.body, userLimit.status, { ...cors.headers, ...userLimit.headers });
        }

        const contentLength = Number(request.headers.get('Content-Length') || 0);
        if (contentLength > MAX_UPLOAD_BYTES) {
          return jsonResponse(
            { status: 'failed', text: '', error: 'File exceeds 25 MB limit.' },
            413,
            { ...cors.headers, ...userLimit.headers }
          );
        }

        let formData;
        try {
          formData = await request.formData();
        } catch {
          return jsonResponse(
            { status: 'error', error: 'Expected multipart/form-data upload.' },
            400,
            { ...cors.headers, ...userLimit.headers }
          );
        }

        const file = formData.get('file');
        if (!file || typeof file.text !== 'function') {
          return jsonResponse(
            { error: 'No file provided for extraction.' },
            400,
            { ...cors.headers, ...userLimit.headers }
          );
        }

        if (Number(file.size) > MAX_UPLOAD_BYTES) {
          return jsonResponse(
            { status: 'failed', text: '', error: 'File exceeds 25 MB limit.' },
            413,
            { ...cors.headers, ...userLimit.headers }
          );
        }

        try {
          const { httpStatus, payload } = await extractTextOnWorker(file);
          return jsonResponse(payload, httpStatus, { ...cors.headers, ...userLimit.headers });
        } catch (err) {
          return jsonResponse(
            {
              status: 'failed',
              text: '',
              error: err?.message || 'Document extraction failed.',
            },
            500,
            { ...cors.headers, ...userLimit.headers }
          );
        }
      }

      if (request.method === 'POST' && pathname === '/api/mimi/chat') {
        const ipLimit = await enforceRateLimit(env, {
          key: `ip:${getClientIp(request)}`,
          maxRequests: Number(env?.IP_RATE_LIMIT_PER_MIN) || 60,
          label: 'IP',
        });
        if (!ipLimit.ok) {
          return jsonResponse(ipLimit.body, ipLimit.status, { ...cors.headers, ...ipLimit.headers });
        }

        const auth = await authFn(request, env);
        if (!auth.ok) {
          return jsonResponse(auth.body, auth.status, { ...cors.headers, ...ipLimit.headers });
        }

        const userLimit = await enforceRateLimit(env, {
          key: `mimi:${auth.user.uid}`,
          maxRequests: Number(env?.MIMI_RATE_LIMIT_PER_MIN) || 25,
          label: 'Mimi AI',
        });
        if (!userLimit.ok) {
          return jsonResponse(userLimit.body, userLimit.status, { ...cors.headers, ...userLimit.headers });
        }

        const contentLength = Number(request.headers.get('Content-Length') || 0);
        if (contentLength > MAX_CHAT_BODY_BYTES) {
          return jsonResponse(
            { status: 'error', error: 'Request payload exceeds 15 MB limit.' },
            413,
            { ...cors.headers, ...userLimit.headers }
          );
        }

        let body;
        try {
          const rawText = await request.text();
          if (new TextEncoder().encode(rawText).byteLength > MAX_CHAT_BODY_BYTES) {
            return jsonResponse(
              { status: 'error', error: 'Request payload exceeds 15 MB limit.' },
              413,
              { ...cors.headers, ...userLimit.headers }
            );
          }
          body = rawText ? JSON.parse(rawText) : {};
        } catch {
          return jsonResponse(
            { status: 'error', error: 'Invalid JSON request body.' },
            400,
            { ...cors.headers, ...userLimit.headers }
          );
        }

        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return jsonResponse(
            { error: 'Invalid request payload.' },
            400,
            { ...cors.headers, ...userLimit.headers }
          );
        }

        if (!body.toolContinuation && (!body.message || typeof body.message !== 'string')) {
          return jsonResponse(
            { error: 'Message text is required.' },
            400,
            { ...cors.headers, ...userLimit.headers }
          );
        }

        if (body.toolContinuation && !Array.isArray(body.toolContinuation.contents)) {
          return jsonResponse(
            { error: 'Invalid toolContinuation payload.' },
            400,
            { ...cors.headers, ...userLimit.headers }
          );
        }

        try {
          const result = await mimiTurnFn(body, env, { runtime: 'cloudflare-worker' });
          if (result.status === 'not_configured') {
            return jsonResponse(result, 503, { ...cors.headers, ...userLimit.headers });
          }
          return jsonResponse(result, 200, { ...cors.headers, ...userLimit.headers });
        } catch (err) {
          console.error('Mimi Worker Gemini API error:', err?.message || err);
          const statusCode = Number(err?.status) || 500;
          let userMessage = 'Mimi could not complete your request.';
          if (
            statusCode === 403 ||
            (statusCode === 400 && /API_KEY|PERMISSION_DENIED/i.test(String(err?.message || '')))
          ) {
            userMessage =
              'Gemini API authentication failed on the backend. Verify GEMINI_API_KEY in Worker secrets.';
          } else if (
            statusCode === 404 ||
            /NOT_FOUND|not found|unsupported/i.test(String(err?.message || ''))
          ) {
            userMessage =
              'Configured Gemini model was not found or is unsupported for this API key. Check GEMINI_MODEL in Worker settings.';
          } else if (
            statusCode === 429 ||
            /RESOURCE_EXHAUSTED|quota|rate limit/i.test(String(err?.message || ''))
          ) {
            userMessage = 'Gemini rate limit or quota reached. Please wait a moment and try again.';
          } else if (statusCode === 503) {
            userMessage = 'Gemini service is temporarily busy. Please try again shortly.';
          } else if (err?.message && !/AIzaSy/i.test(err.message)) {
            userMessage = err.message;
          }
          return jsonResponse(
            {
              status: 'error',
              error: userMessage,
            },
            statusCode >= 400 && statusCode < 600 ? statusCode : 500,
            { ...cors.headers, ...userLimit.headers }
          );
        }
      }

      return jsonResponse(
        { status: 'not_found', error: 'Endpoint not found on Diary75 Worker.' },
        404,
        cors.headers
      );
    },
  };
}

export default createWorkerHandler();
