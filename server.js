import express from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { extractDocumentContent } from './lib/extractor.js';
import {
  createFirebaseAuthMiddleware,
  createFixedWindowRateLimiter,
} from './lib/firebase-auth.js';
import { getMimiStatus, runMimiTurn } from './lib/mimi-agent.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function createApp({
  authMiddleware = createFirebaseAuthMiddleware(),
  mimiTurnFn = runMimiTurn,
  extractFn = extractDocumentContent,
  mimiRatePerMin = Number(process.env.MIMI_RATE_LIMIT_PER_MIN) || 25,
  extractRatePerMin = Number(process.env.EXTRACT_RATE_LIMIT_PER_MIN) || 30,
  ipRatePerMin = Number(process.env.IP_RATE_LIMIT_PER_MIN) || 60,
} = {}) {
  const app = express();
  app.set('trust proxy', 1);

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: 25 * 1024 * 1024, // 25MB max per file
    },
  });

  app.use(express.json({ limit: '15mb' }));

  // Origin-checked CORS so GitHub Pages static frontend can talk to a separately hosted Node backend
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const extraOrigin = process.env.ALLOWED_ORIGIN ? process.env.ALLOWED_ORIGIN.replace(/\/+$/, '') : '';
    const isAllowed =
      origin &&
      (origin === 'https://hxnx444.github.io' ||
        origin.endsWith('.run.app') ||
        origin.startsWith('http://localhost:') ||
        origin.startsWith('http://127.0.0.1:') ||
        (extraOrigin && origin === extraOrigin));

    if (isAllowed) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    next();
  });

  const ipRateLimiter = createFixedWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: ipRatePerMin,
    keyFn: (req) => req.ip || req.socket?.remoteAddress || 'unknown',
    label: 'IP',
  });

  const mimiUserRateLimiter = createFixedWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: mimiRatePerMin,
    keyFn: (req) => `mimi:${req.user?.uid || req.ip || 'unknown'}`,
    label: 'Mimi AI',
  });

  const extractUserRateLimiter = createFixedWindowRateLimiter({
    windowMs: 60_000,
    maxRequests: extractRatePerMin,
    keyFn: (req) => `extract:${req.user?.uid || req.ip || 'unknown'}`,
    label: 'Extraction',
  });

  app.get('/health', (_req, res) => {
    res.json({
      ok: true,
      status: 'healthy',
      service: 'diary75-backend',
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/firebase-config', (_req, res) => {
    const apiKey = process.env.FIREBASE_API_KEY || '';
    const driveOAuthClientId = (process.env.DRIVE_OAUTH_CLIENT_ID || '').trim();
    if (!apiKey) {
      return res.json({
        configured: false,
        driveOAuthClientId,
      });
    }
    return res.json({
      configured: true,
      config: {
        apiKey,
        authDomain: process.env.FIREBASE_AUTH_DOMAIN || '',
        projectId: process.env.FIREBASE_PROJECT_ID || '',
        storageBucket: process.env.FIREBASE_STORAGE_BUCKET || '',
        messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID || '',
        appId: process.env.FIREBASE_APP_ID || '',
      },
      databaseId: process.env.FIRESTORE_DATABASE_ID || '(default)',
      appCheckSiteKey: process.env.FIREBASE_APP_CHECK_SITE_KEY || '',
      driveOAuthClientId,
    });
  });

  app.get('/api/mimi/status', (_req, res) => {
    res.json(getMimiStatus());
  });

  app.post(
    '/api/extract',
    ipRateLimiter,
    authMiddleware,
    extractUserRateLimiter,
    upload.single('file'),
    async (req, res) => {
      try {
        if (!req.file) {
          return res.status(400).json({ error: 'No file provided for extraction.' });
        }
        const result = await extractFn({
          buffer: req.file.buffer,
          fileName: req.file.originalname,
          mimeType: req.file.mimetype,
        });
        return res.json(result);
      } catch (err) {
        console.error('Extraction endpoint error:', err);
        return res.status(500).json({
          status: 'failed',
          text: '',
          error: err?.message || 'Document extraction failed.',
        });
      }
    }
  );

  app.post(
    '/api/mimi/chat',
    ipRateLimiter,
    authMiddleware,
    mimiUserRateLimiter,
    async (req, res) => {
      try {
        const body = req.body || {};
        if (!body.toolContinuation && (!body.message || typeof body.message !== 'string')) {
          return res.status(400).json({ error: 'Message text is required.' });
        }

        const result = await mimiTurnFn(body);
        if (result.status === 'not_configured') {
          return res.status(503).json(result);
        }
        return res.json(result);
      } catch (err) {
        console.error('Mimi Gemini API error:', err?.message || err);
        const statusCode = Number(err?.status) || 500;
        let userMessage = 'Mimi could not complete your request.';
        if (statusCode === 403 || (statusCode === 400 && /API_KEY|PERMISSION_DENIED/i.test(String(err?.message || '')))) {
          userMessage = 'Gemini API authentication failed on the backend. Verify GEMINI_API_KEY in server environment variables.';
        } else if (statusCode === 404 || /NOT_FOUND|not found|unsupported/i.test(String(err?.message || ''))) {
          userMessage = 'Configured Gemini model was not found or is unsupported for this API key. Check GEMINI_MODEL on the backend.';
        } else if (statusCode === 429 || /RESOURCE_EXHAUSTED|quota|rate limit/i.test(String(err?.message || ''))) {
          userMessage = 'Gemini rate limit or quota reached. Please wait a moment and try again.';
        } else if (statusCode === 503) {
          userMessage = 'Gemini service is temporarily busy. Please try again shortly.';
        } else if (err?.message && !/AIzaSy/i.test(err.message)) {
          userMessage = err.message;
        }
        return res.status(statusCode >= 400 && statusCode < 600 ? statusCode : 500).json({
          status: 'error',
          error: userMessage,
        });
      }
    }
  );

  app.use('/public', express.static(path.join(__dirname, 'public')));
  app.use('/diary75-web/public', express.static(path.join(__dirname, 'public')));
  app.use('/css', express.static(path.join(__dirname, 'public', 'css')));
  app.use('/js', express.static(path.join(__dirname, 'public', 'js')));

  app.get(['/manifest.json', '/diary75-web/manifest.json'], (_req, res) => {
    res.sendFile(path.join(__dirname, 'manifest.json'));
  });

  app.get(['/firebase-applet-config.json', '/diary75-web/firebase-applet-config.json'], (_req, res) => {
    const cfgPath = path.join(__dirname, 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      return res.sendFile(cfgPath);
    }
    return res.status(404).json({ error: 'Not found' });
  });

  app.get(['/sw.js', '/diary75-web/sw.js'], (_req, res) => {
    res.sendFile(path.join(__dirname, 'sw.js'));
  });

  app.get(['/', '/index.html', '/Diary75_Web.html', '/diary75-web', '/diary75-web/', '/diary75-web/index.html'], (_req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
  });

  return app;
}

const isDirectEntry =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === __filename;

if (isDirectEntry) {
  const PORT = Number(process.env.PORT) || 3000;
  const HOST = '0.0.0.0';
  const app = createApp();
  app.listen(PORT, HOST, () => {
    console.log(`Diary75 server listening on http://${HOST}:${PORT}`);
  });
}

