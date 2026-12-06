import {
  uploadFileWithProgress,
  saveExtractedContent,
  upsertResourceRecord,
} from './firebase-client.js';
import { apiUrl } from './runtime-config.js';

export const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25MB

export const ALLOWED_EXTENSIONS = new Set([
  'pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'ods',
  'txt', 'md', 'markdown', 'csv', 'json', 'log', 'yaml', 'yml',
  'jpg', 'jpeg', 'png', 'webp', 'gif',
  'py', 'js', 'ts', 'html', 'css', 'xml', 'rtf', 'epub',
]);

export function getExtension(fileName = '') {
  const idx = fileName.lastIndexOf('.');
  return idx !== -1 ? fileName.slice(idx + 1).toLowerCase() : '';
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function inferResourceType(fileName = '', mimeType = '') {
  const ext = getExtension(fileName);
  const lower = (mimeType || '').toLowerCase();
  if (ext === 'pdf' || lower === 'application/pdf') return 'PDF';
  if (['ppt', 'pptx'].includes(ext) || lower.includes('presentation')) return 'Presentation';
  if (['xls', 'xlsx', 'ods', 'csv'].includes(ext) || lower.includes('spreadsheet')) return 'Spreadsheet';
  if (['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext) || lower.startsWith('image/')) return 'Image';
  if (['txt', 'md', 'markdown'].includes(ext)) return 'Note';
  return 'Document';
}

export function validateFile(file) {
  const ext = getExtension(file.name);
  if (!ext || !ALLOWED_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      reason: `Unsupported file type ".${ext || 'unknown'}".`,
    };
  }
  if (file.size > MAX_FILE_SIZE_BYTES) {
    return {
      valid: false,
      reason: `File exceeds 25 MB limit (${formatBytes(file.size)}).`,
    };
  }
  return { valid: true };
}

const PLAIN_TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'csv', 'json', 'log', 'yaml', 'yml', 'py', 'js', 'ts', 'html', 'css', 'xml',
]);

export async function extractFileViaServer(file) {
  const endpoint = apiUrl('/api/extract');
  const ext = getExtension(file.name);

  if (!endpoint) {
    if (PLAIN_TEXT_EXTS.has(ext) || (file.type || '').startsWith('text/')) {
      try {
        const text = (await file.text()).trim();
        return {
          status: text ? 'extracted' : 'downloaded',
          text: text.slice(0, 200000),
          error: text ? '' : 'Text file is empty.',
          meta: { charCount: text.length, clientExtracted: true },
        };
      } catch (err) {
        return { status: 'downloaded', text: '', error: err?.message || 'Could not read text file.', meta: {} };
      }
    }
    return {
      status: 'downloaded',
      text: '',
      error: 'Uploaded to Firebase Storage. PDF/Office text extraction requires a connected Node.js backend (server.js).',
      meta: {},
    };
  }

  const formData = new FormData();
  formData.append('file', file, file.name);
  const res = await fetch(endpoint, {
    method: 'POST',
    body: formData,
  });
  if (!res.ok) {
    const errPayload = await res.json().catch(() => ({}));
    return {
      status: 'failed',
      text: '',
      error: errPayload.error || `Server extraction returned HTTP ${res.status}`,
      meta: {},
    };
  }
  return await res.json();
}

export class UploadQueueManager {
  constructor({ getUid, getFolder, getExistingResources, onItemComplete, onQueueChange }) {
    this.getUid = getUid;
    this.getFolder = getFolder;
    this.getExistingResources = getExistingResources;
    this.onItemComplete = onItemComplete;
    this.onQueueChange = onQueueChange;
    this.items = [];
    this.activeCount = 0;
    this.maxConcurrent = 3;
  }

  enqueueFiles(fileList, options = {}) {
    const files = Array.from(fileList || []);
    const targetFolder = options.folder || this.getFolder();
    const tags = options.tags || [];
    const allowVersionDuplicates = Boolean(options.allowDuplicateVersion);
    const existing = this.getExistingResources() || [];

    const added = [];
    for (const file of files) {
      const validation = validateFile(file);
      const ext = getExtension(file.name);
      const duplicateMatch = existing.find(
        (r) =>
          (r.fileName || r.title || '').toLowerCase() === file.name.toLowerCase() &&
          (r.folderId === targetFolder.id || r.folderName === targetFolder.name)
      );
      const inQueueDuplicate = this.items.find(
        (item) =>
          item.file.name.toLowerCase() === file.name.toLowerCase() &&
          item.folder.id === targetFolder.id &&
          item.status !== 'failed' &&
          item.status !== 'cancelled'
      );

      let status = 'pending';
      let error = '';
      let isDuplicatePrompt = false;

      if (!validation.valid) {
        status = 'failed';
        error = validation.reason;
      } else if ((duplicateMatch || inQueueDuplicate) && !allowVersionDuplicates) {
        status = 'duplicate_hold';
        error = `Already exists in "${targetFolder.name}". Choose Upload as New Version or Skip.`;
        isDuplicatePrompt = true;
      }

      const id = `uq_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const item = {
        id,
        file,
        fileName: file.name,
        fileType: inferResourceType(file.name, file.type),
        mimeType: file.type || 'application/octet-stream',
        fileExtension: ext,
        sizeBytes: file.size,
        folder: targetFolder,
        tags,
        status, // pending | duplicate_hold | uploading | extracting | completed | failed | cancelled
        progress: 0,
        error,
        isDuplicatePrompt,
        resourceId: `res_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        storagePath: '',
        uploadTask: null,
        versionLabel: '',
      };
      this.items.push(item);
      added.push(item);
    }

    this.notify();
    this.processNext();
    return added;
  }

  approveDuplicateAsNewVersion(itemId) {
    const item = this.items.find((i) => i.id === itemId);
    if (!item || item.status !== 'duplicate_hold') return;
    const stamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    item.versionLabel = ` (v ${stamp})`;
    item.isDuplicatePrompt = false;
    item.error = '';
    item.status = 'pending';
    this.notify();
    this.processNext();
  }

  skipDuplicate(itemId) {
    this.items = this.items.filter((i) => i.id !== itemId);
    this.notify();
  }

  cancelItem(itemId) {
    const item = this.items.find((i) => i.id === itemId);
    if (!item) return;
    if (item.uploadTask) {
      try {
        item.uploadTask.cancel();
      } catch (e) {
        console.warn('Cancel upload task warning:', e);
      }
    }
    if (item.status === 'pending' || item.status === 'uploading' || item.status === 'duplicate_hold') {
      item.status = 'cancelled';
      item.error = 'Upload cancelled.';
      this.notify();
    }
  }

  retryItem(itemId) {
    const item = this.items.find((i) => i.id === itemId);
    if (!item || (item.status !== 'failed' && item.status !== 'cancelled')) return;
    const validation = validateFile(item.file);
    if (!validation.valid) {
      item.error = validation.reason;
      this.notify();
      return;
    }
    item.status = 'pending';
    item.progress = 0;
    item.error = '';
    this.notify();
    this.processNext();
  }

  clearCompleted() {
    this.items = this.items.filter((i) => i.status !== 'completed' && i.status !== 'cancelled');
    this.notify();
  }

  getSummary() {
    const total = this.items.length;
    const completed = this.items.filter((i) => i.status === 'completed').length;
    const failed = this.items.filter((i) => i.status === 'failed').length;
    const pending = this.items.filter(
      (i) => i.status === 'pending' || i.status === 'uploading' || i.status === 'extracting' || i.status === 'duplicate_hold'
    ).length;
    const overallProgress =
      total === 0
        ? 0
        : Math.round(
            this.items.reduce((acc, item) => acc + (item.status === 'completed' ? 100 : item.progress), 0) / total
          );
    return { total, completed, failed, pending, overallProgress };
  }

  notify() {
    this.onQueueChange?.(this.items, this.getSummary());
  }

  processNext() {
    while (this.activeCount < this.maxConcurrent) {
      const next = this.items.find((i) => i.status === 'pending');
      if (!next) break;
      this.startItem(next);
    }
  }

  async startItem(item) {
    const uid = this.getUid();
    if (!uid) {
      item.status = 'failed';
      item.error = 'Sign in with Google before uploading files to Firebase Storage.';
      this.notify();
      this.processNext();
      return;
    }

    this.activeCount++;
    item.status = 'uploading';
    item.progress = 0;
    this.notify();

    // Use deterministic storagePath per item.resourceId so retries never orphan or duplicate records
    const safeName = item.fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
    item.storagePath = `users/${uid}/resources/${item.resourceId}_${safeName}`;

    try {
      const { task, promise } = uploadFileWithProgress(uid, item.storagePath, item.file, (pct) => {
        item.progress = pct;
        this.notify();
      });
      item.uploadTask = task;

      const { downloadUrl } = await promise;
      item.uploadTask = null;
      item.progress = 100;
      item.status = 'extracting';
      this.notify();

      // Real server-side document extraction after binary upload succeeds
      let extractRes = { status: 'downloaded', text: '', error: '', meta: {} };
      try {
        extractRes = await extractFileViaServer(item.file);
      } catch (err) {
        extractRes = {
          status: 'downloaded',
          text: '',
          error: err?.message || 'Extraction request failed.',
          meta: {},
        };
      }

      if (extractRes.status === 'extracted' || extractRes.text) {
        await saveExtractedContent(uid, item.resourceId, extractRes).catch((e) => {
          console.warn('Could not save extracted text subcollection:', e);
        });
      }

      const now = Date.now();
      const baseTitle = item.fileName.replace(/\.[^.]+$/, '') || item.fileName;
      const newResource = {
        id: item.resourceId,
        title: baseTitle + item.versionLabel,
        fileName: item.fileName,
        resourceType: item.fileType,
        mimeType: item.mimeType,
        fileExtension: item.fileExtension,
        sizeBytes: item.sizeBytes,
        category: item.folder.name,
        folderId: item.folder.id,
        folderName: item.folder.name,
        tagsCsv: item.tags.join(','),
        tags: item.tags,
        urlOrUri: downloadUrl,
        storagePath: item.storagePath,
        summaryNotes:
          extractRes.status === 'extracted' && extractRes.text
            ? extractRes.text.slice(0, 220).replace(/\s+/g, ' ') + (extractRes.text.length > 220 ? '...' : '')
            : '',
        allowMimiAccess: true,
        isFavorite: false,
        createdAt: now,
        updatedAt: now,
        uploadStatus: 'completed',
        extractionStatus: extractRes.status || 'downloaded',
        extractionError: extractRes.error || '',
      };

      await upsertResourceRecord(uid, newResource);
      item.status = 'completed';
      item.error = '';
      await this.onItemComplete?.(newResource, extractRes.text || '');
    } catch (err) {
      item.uploadTask = null;
      if (err?.code === 'storage/canceled') {
        item.status = 'cancelled';
        item.error = 'Upload cancelled.';
      } else {
        item.status = 'failed';
        item.error = err?.message || 'Upload failed.';
      }
    } finally {
      this.activeCount--;
      this.notify();
      this.processNext();
    }
  }
}
