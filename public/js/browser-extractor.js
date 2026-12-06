import { apiUrl } from './runtime-config.js';
import { getFirebaseIdToken } from './firebase-client.js';

const MAX_EXTRACTED_CHARS = 200000;
const PDFJS_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs';
const PDFJS_WORKER_URL = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs';
const JSZIP_URL = 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/+esm';
const XLSX_URL = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs';

let pdfjsPromise = null;
let jszipPromise = null;
let xlsxPromise = null;

function getExtension(fileName = '') {
  const idx = fileName.lastIndexOf('.');
  return idx !== -1 ? fileName.slice(idx + 1).toLowerCase() : '';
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

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
}

async function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(PDFJS_URL).then((mod) => {
      if (mod?.GlobalWorkerOptions) {
        mod.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
      }
      return mod;
    });
  }
  return pdfjsPromise;
}

async function loadJSZip() {
  if (!jszipPromise) {
    jszipPromise = import(JSZIP_URL).then((mod) => mod.default || mod);
  }
  return jszipPromise;
}

async function loadXlsx() {
  if (!xlsxPromise) {
    xlsxPromise = import(XLSX_URL);
  }
  return xlsxPromise;
}

async function extractPdfInBrowser(blob) {
  const pdfjsLib = await loadPdfJs();
  const data = new Uint8Array(await blob.arrayBuffer());
  const loadingTask = pdfjsLib.getDocument({
    data,
    isEvalSupported: false,
    useSystemFonts: true,
    verbosity: 0,
  });
  const pdf = await loadingTask.promise;
  const pageCount = pdf.numPages;
  const pages = [];

  for (let i = 1; i <= pageCount; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    const strings = content.items
      .map((item) => ('str' in item ? item.str : ''))
      .filter(Boolean);
    const pageText = strings.join(' ').replace(/\s+/g, ' ').trim();
    if (pageText) {
      pages.push(`[Page ${i}]\n${pageText}`);
    }
  }

  const joined = pages.join('\n\n');
  if (!joined.trim()) {
    return {
      status: 'downloaded',
      text: '',
      error: 'PDF stored cleanly, but no selectable text was found (it may be scanned or image-only).',
      meta: { pageCount, charCount: 0, clientExtracted: true },
    };
  }

  const { text, truncated } = clampText(joined);
  return {
    status: 'extracted',
    text,
    error: '',
    meta: { pageCount, charCount: text.length, truncated, clientExtracted: true },
  };
}

async function extractDocxInBrowser(blob) {
  const JSZip = await loadJSZip();
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const docFile = zip.file('word/document.xml');
  if (!docFile) {
    return {
      status: 'downloaded',
      text: '',
      error: 'DOCX stored cleanly, but word/document.xml was not found.',
      meta: { charCount: 0, clientExtracted: true },
    };
  }

  const xml = await docFile.async('string');
  const paragraphs = xml.split(/<\/w:p>/i);
  const lines = [];
  for (const para of paragraphs) {
    const runs = [...para.matchAll(/<w:t[^>]*>([\s\S]*?)<\/w:t>/g)];
    const line = runs.map((m) => decodeXmlEntities(m[1])).join('').replace(/\s+/g, ' ').trim();
    if (line) lines.push(line);
  }

  const joined = lines.join('\n');
  if (!joined.trim()) {
    return {
      status: 'downloaded',
      text: '',
      error: 'DOCX stored cleanly, but contained no extractable body text.',
      meta: { charCount: 0, clientExtracted: true },
    };
  }

  const { text, truncated } = clampText(joined);
  return {
    status: 'extracted',
    text,
    error: '',
    meta: { charCount: text.length, truncated, clientExtracted: true },
  };
}

async function extractPptxInBrowser(blob) {
  const JSZip = await loadJSZip();
  const zip = await JSZip.loadAsync(await blob.arrayBuffer());
  const slideFiles = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const na = parseInt(a.match(/slide(\d+)\.xml/i)?.[1] || '0', 10);
      const nb = parseInt(b.match(/slide(\d+)\.xml/i)?.[1] || '0', 10);
      return na - nb;
    });

  if (slideFiles.length === 0) {
    return {
      status: 'downloaded',
      text: '',
      error: 'PPTX stored cleanly, but no slide XML files were found.',
      meta: { slideCount: 0, charCount: 0, clientExtracted: true },
    };
  }

  const slides = [];
  for (const slidePath of slideFiles) {
    const slideNum = slidePath.match(/slide(\d+)\.xml/i)?.[1] || '?';
    const xml = await zip.files[slidePath].async('string');
    const matches = [...xml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g)];
    const slideText = matches.map((m) => decodeXmlEntities(m[1])).join(' ').replace(/\s+/g, ' ').trim();
    if (slideText) {
      slides.push(`[Slide ${slideNum}]\n${slideText}`);
    }
  }

  const joined = slides.join('\n\n');
  if (!joined.trim()) {
    return {
      status: 'downloaded',
      text: '',
      error: 'PPTX slides contained no extractable text elements.',
      meta: { slideCount: slideFiles.length, charCount: 0, clientExtracted: true },
    };
  }

  const { text, truncated } = clampText(joined);
  return {
    status: 'extracted',
    text,
    error: '',
    meta: { slideCount: slideFiles.length, charCount: text.length, truncated, clientExtracted: true },
  };
}

async function extractSpreadsheetInBrowser(blob) {
  const XLSX = await loadXlsx();
  const workbook = XLSX.read(await blob.arrayBuffer(), { type: 'array' });
  const sheetNames = workbook.SheetNames || [];
  if (sheetNames.length === 0) {
    return {
      status: 'downloaded',
      text: '',
      error: 'Spreadsheet stored cleanly, but contains no sheets.',
      meta: { sheetNames: [], charCount: 0, clientExtracted: true },
    };
  }

  const parts = [];
  for (const name of sheetNames) {
    const sheet = workbook.Sheets[name];
    const csv = XLSX.utils.sheet_to_csv(sheet, { blankrows: false }).trim();
    if (csv) {
      parts.push(`[Sheet: ${name}]\n${csv}`);
    }
  }

  const joined = parts.join('\n\n');
  if (!joined.trim()) {
    return {
      status: 'downloaded',
      text: '',
      error: 'Spreadsheet sheets appear empty.',
      meta: { sheetNames, charCount: 0, clientExtracted: true },
    };
  }

  const { text, truncated } = clampText(joined);
  return {
    status: 'extracted',
    text,
    error: '',
    meta: { sheetNames, charCount: text.length, truncated, clientExtracted: true },
  };
}

const PLAIN_TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'csv', 'json', 'log', 'yaml', 'yml', 'py', 'js', 'ts', 'html', 'css', 'xml',
]);

export async function extractDocumentContentClientFirst(file) {
  const fileName = file?.name || '';
  const mimeType = file?.type || '';
  const ext = getExtension(fileName);
  const lowerMime = mimeType.toLowerCase();

  try {
    if (PLAIN_TEXT_EXTS.has(ext) || lowerMime.startsWith('text/') || lowerMime === 'application/json') {
      const raw = await file.text();
      const { text, truncated } = clampText(raw);
      return {
        status: text ? 'extracted' : 'downloaded',
        text,
        error: text ? '' : 'Text file is empty.',
        meta: { charCount: text.length, truncated, clientExtracted: true },
      };
    }

    if (['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext) || lowerMime.startsWith('image/')) {
      return {
        status: 'extracted',
        text: `[Image file: ${fileName}, MIME: ${mimeType || `image/${ext}`}]`,
        error: '',
        meta: { isImage: true, charCount: 0, clientExtracted: true },
      };
    }

    if (ext === 'pdf' || lowerMime === 'application/pdf') {
      return await extractPdfInBrowser(file);
    }

    if (ext === 'docx' || lowerMime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
      return await extractDocxInBrowser(file);
    }

    if (ext === 'pptx' || lowerMime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation') {
      return await extractPptxInBrowser(file);
    }

    if (
      ext === 'xlsx' ||
      ext === 'xls' ||
      ext === 'ods' ||
      lowerMime.includes('spreadsheetml') ||
      lowerMime === 'application/vnd.ms-excel'
    ) {
      return await extractSpreadsheetInBrowser(file);
    }

    if (ext === 'doc' || lowerMime === 'application/msword') {
      return {
        status: 'downloaded',
        text: '',
        error: 'Legacy binary .doc files cannot be parsed directly; upload .docx or PDF for full text indexing.',
        meta: { charCount: 0, clientExtracted: true },
      };
    }

    if (ext === 'ppt' || lowerMime === 'application/vnd.ms-powerpoint') {
      return {
        status: 'downloaded',
        text: '',
        error: 'Legacy binary .ppt files cannot be parsed directly; upload .pptx or PDF for slide text extraction.',
        meta: { charCount: 0, clientExtracted: true },
      };
    }
  } catch (browserErr) {
    // Fallback to Node backend /api/extract if configured & reachable
    const endpoint = apiUrl('/api/extract');
    if (endpoint) {
      try {
        const sendExtract = async (forceRefresh = false) => {
          const formData = new FormData();
          formData.append('file', file, fileName);
          const idToken = await getFirebaseIdToken(forceRefresh);
          const headers = idToken ? { Authorization: `Bearer ${idToken}` } : {};
          return await fetch(endpoint, { method: 'POST', headers, body: formData });
        };
        let res = await sendExtract(false);
        if (res.status === 401) {
          res = await sendExtract(true);
        }
        if (res.ok) {
          return await res.json();
        }
      } catch {
        // Ignore fallback failure and report original error below
      }
    }
    return {
      status: 'failed',
      text: '',
      error: `Extraction failed: ${browserErr?.message || 'Unable to parse document in browser.'}`,
      meta: { charCount: 0, clientExtracted: true },
    };
  }

  return {
    status: 'downloaded',
    text: '',
    error: `Format (${ext || mimeType || 'unknown'}) is stored safely in Google Drive, but text extraction is not supported.`,
    meta: { charCount: 0, clientExtracted: true },
  };
}
