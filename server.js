import express from 'express';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { extractDocumentContent } from './lib/extractor.js';
import { getMimiStatus, runMimiTurn } from './lib/mimi-agent.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let appletOAuthClientId = '';
try {
  const appletCfgPath = path.join(__dirname, 'firebase-applet-config.json');
  if (fs.existsSync(appletCfgPath)) {
    const parsedCfg = JSON.parse(fs.readFileSync(appletCfgPath, 'utf-8'));
    appletOAuthClientId = String(parsedCfg?.oAuthClientId || '').trim();
  }
} catch (err) {
  console.warn('Could not read firebase-applet-config.json:', err?.message || err);
}

const app = express();
const PORT = 3000;
const HOST = '0.0.0.0';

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
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.get('/api/firebase-config', (_req, res) => {
  const apiKey = process.env.FIREBASE_API_KEY || '';
  const driveOAuthClientId = (process.env.DRIVE_OAUTH_CLIENT_ID || appletOAuthClientId || '').trim();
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

app.post('/api/extract', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file provided for extraction.' });
    }
    const result = await extractDocumentContent({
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
});

app.post('/api/mimi/chat', async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.toolContinuation && (!body.message || typeof body.message !== 'string')) {
      return res.status(400).json({ error: 'Message text is required.' });
    }

    const result = await runMimiTurn(body);
    if (result.status === 'not_configured') {
      return res.status(503).json(result);
    }
    return res.json(result);
  } catch (err) {
    console.error('Mimi Gemini API error:', err);
    const statusCode = Number(err?.status) || 500;
    let userMessage = err?.message || 'Mimi could not complete your request.';
    if (statusCode === 403 || statusCode === 400 && String(userMessage).includes('API_KEY')) {
      userMessage = 'Gemini API authentication failed. Please verify GEMINI_API_KEY in Settings > Secrets.';
    } else if (statusCode === 429) {
      userMessage = 'Gemini rate limit or quota reached. Please wait a moment and try again.';
    }
    return res.status(statusCode >= 400 && statusCode < 600 ? statusCode : 500).json({
      status: 'error',
      error: userMessage,
    });
  }
});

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

app.listen(PORT, HOST, () => {
  console.log(`Diary75 server listening on http://${HOST}:${PORT}`);
});
