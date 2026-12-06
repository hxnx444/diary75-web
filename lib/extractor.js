import mammoth from 'mammoth';
import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';

const MAX_EXTRACTED_CHARS = 200000;

function decodeXmlEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function getExtension(fileName = '') {
  const idx = fileName.lastIndexOf('.');
  return idx !== -1 ? fileName.slice(idx + 1).toLowerCase() : '';
}

function clampText(text) {
  const normalized = (text || '').replace(/\u0000/g, '').trim();
  if (normalized.length <= MAX_EXTRACTED_CHARS) {
    return { text: normalized, truncated: false };
  }
  return {
    text: normalized.slice(0, MAX_EXTRACTED_CHARS) + '\n\n[Truncated for index size limit]',
    truncated: true,
  };
}

async function extractPdf(buffer) {
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(buffer),
    useWorkerFetch: false,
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
      error: 'PDF binary downloaded, but no selectable text was found (it may be scanned or image-only).',
      meta: { pageCount, charCount: 0 },
    };
  }

  const { text, truncated } = clampText(joined);
  return {
    status: 'extracted',
    text,
    error: '',
    meta: { pageCount, charCount: text.length, truncated },
  };
}

async function extractDocx(buffer) {
  const result = await mammoth.extractRawText({ buffer });
  const raw = (result.value || '').trim();
  if (!raw) {
    return {
      status: 'downloaded',
      text: '',
      error: 'DOCX downloaded, but contained no extractable body text.',
      meta: { charCount: 0 },
    };
  }
  const { text, truncated } = clampText(raw);
  return {
    status: 'extracted',
    text,
    error: '',
    meta: { charCount: text.length, truncated },
  };
}

async function extractPptx(buffer) {
  const zip = await JSZip.loadAsync(buffer);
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
      error: 'PPTX downloaded, but no slide XML files were found.',
      meta: { slideCount: 0, charCount: 0 },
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
      meta: { slideCount: slideFiles.length, charCount: 0 },
    };
  }

  const { text, truncated } = clampText(joined);
  return {
    status: 'extracted',
    text,
    error: '',
    meta: { slideCount: slideFiles.length, charCount: text.length, truncated },
  };
}

function extractSpreadsheet(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const sheetNames = workbook.SheetNames || [];
  if (sheetNames.length === 0) {
    return {
      status: 'downloaded',
      text: '',
      error: 'Spreadsheet downloaded, but contains no sheets.',
      meta: { sheetNames: [], charCount: 0 },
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
      meta: { sheetNames, charCount: 0 },
    };
  }

  const { text, truncated } = clampText(joined);
  return {
    status: 'extracted',
    text,
    error: '',
    meta: { sheetNames, charCount: text.length, truncated },
  };
}

export async function extractDocumentContent({ buffer, fileName = '', mimeType = '' }) {
  const ext = getExtension(fileName);
  const lowerMime = (mimeType || '').toLowerCase();

  try {
    if (ext === 'pdf' || lowerMime === 'application/pdf') {
      return await extractPdf(buffer);
    }

    if (
      ext === 'docx' ||
      lowerMime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ) {
      return await extractDocx(buffer);
    }

    if (ext === 'doc' || lowerMime === 'application/msword') {
      return {
        status: 'downloaded',
        text: '',
        error: 'Legacy binary .doc files cannot be parsed directly; upload .docx or PDF for full text indexing.',
        meta: { charCount: 0 },
      };
    }

    if (
      ext === 'pptx' ||
      lowerMime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    ) {
      return await extractPptx(buffer);
    }

    if (ext === 'ppt' || lowerMime === 'application/vnd.ms-powerpoint') {
      return {
        status: 'downloaded',
        text: '',
        error: 'Legacy binary .ppt files cannot be parsed directly; upload .pptx or PDF for slide text extraction.',
        meta: { charCount: 0 },
      };
    }

    if (
      ext === 'xlsx' ||
      ext === 'xls' ||
      ext === 'ods' ||
      lowerMime.includes('spreadsheetml') ||
      lowerMime === 'application/vnd.ms-excel'
    ) {
      return extractSpreadsheet(buffer);
    }

    if (
      ['txt', 'md', 'markdown', 'csv', 'json', 'log', 'yaml', 'yml', 'py', 'js', 'ts', 'html', 'css', 'xml'].includes(ext) ||
      lowerMime.startsWith('text/') ||
      lowerMime === 'application/json'
    ) {
      const raw = buffer.toString('utf-8');
      const { text, truncated } = clampText(raw);
      return {
        status: text ? 'extracted' : 'downloaded',
        text,
        error: text ? '' : 'Text file is empty.',
        meta: { charCount: text.length, truncated },
      };
    }

    if (
      ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext) ||
      lowerMime.startsWith('image/')
    ) {
      return {
        status: 'extracted',
        text: `[Image file: ${fileName}, MIME: ${mimeType || `image/${ext}`}]`,
        error: '',
        meta: { isImage: true, charCount: 0 },
      };
    }

    return {
      status: 'downloaded',
      text: '',
      error: `Format (${ext || mimeType || 'unknown'}) is stored safely for download, but text extraction is not supported.`,
      meta: { charCount: 0 },
    };
  } catch (err) {
    return {
      status: 'failed',
      text: '',
      error: `Extraction failed: ${err?.message || 'Unable to parse document.'}`,
      meta: { charCount: 0 },
    };
  }
}
