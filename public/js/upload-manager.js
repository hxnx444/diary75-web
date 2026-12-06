import {
  saveExtractedContent,
  upsertResourceRecord,
} from './firebase-client.js';
import {
  uploadFileToDriveResumable,
  hasValidDriveToken,
  DriveAuthExpiredError,
} from './drive-client.js';
import { extractDocumentContentClientFirst } from './browser-extractor.js';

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

export async function extractFileViaServer(file) {
  return await extractDocumentContentClientFirst(file);
}

export class UploadQueueManager {
  constructor({
    getUid,
    getFolder,
    getExistingResources,
    ensureDriveFolderReady,
    onDriveAuthRequired,
    onItemComplete,
    onQueueChange,
  }) {
    this.getUid = getUid;
    this.getFolder = getFolder;
    this.getExistingResources = getExistingResources;
    this.ensureDriveFolderReady = ensureDriveFolderReady;
    this.onDriveAuthRequired = onDriveAuthRequired;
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
        status, // pending | duplicate_hold | auth_paused | uploading | extracting | completed | failed | cancelled
        progress: 0,
        error,
        isDuplicatePrompt,
        resourceId: `res_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        driveFileId: '',
        driveFolderId: '',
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

  enqueueRepairUpload(file, existingResource, targetFolder) {
    if (!file || !existingResource?.id) return null;
    const validation = validateFile(file);
    const ext = getExtension(file.name);
    const folder = targetFolder || {
      id: existingResource.folderId || 'folder_general',
      name: existingResource.folderName || 'General',
    };

    const existingQueueItem = this.items.find(
      (i) => i.resourceId === existingResource.id && (i.status === 'pending' || i.status === 'uploading' || i.status === 'extracting')
    );
    if (existingQueueItem) return existingQueueItem;

    const item = {
      id: `uq_fix_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      file,
      fileName: file.name,
      fileType: existingResource.resourceType || inferResourceType(file.name, file.type),
      mimeType: file.type || existingResource.mimeType || 'application/octet-stream',
      fileExtension: ext || existingResource.fileExtension || '',
      sizeBytes: file.size,
      folder,
      tags: Array.isArray(existingResource.tags) ? existingResource.tags : [],
      status: validation.valid ? 'pending' : 'failed',
      progress: 0,
      error: validation.valid ? '' : validation.reason,
      isDuplicatePrompt: false,
      isRepair: true,
      existingResource,
      resourceId: existingResource.id,
      driveFileId: '',
      driveFolderId: '',
      uploadTask: null,
      versionLabel: '',
    };
    this.items.push(item);
    this.notify();
    this.processNext();
    return item;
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
    if (
      item.status === 'pending' ||
      item.status === 'uploading' ||
      item.status === 'duplicate_hold' ||
      item.status === 'auth_paused'
    ) {
      item.status = 'cancelled';
      item.error = 'Upload cancelled.';
      this.notify();
    }
  }

  retryItem(itemId) {
    const item = this.items.find((i) => i.id === itemId);
    if (!item || (item.status !== 'failed' && item.status !== 'cancelled' && item.status !== 'auth_paused')) return;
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

  retryAuthPaused() {
    let changed = false;
    for (const item of this.items) {
      if (item.status === 'auth_paused') {
        item.status = 'pending';
        item.progress = 0;
        item.error = '';
        changed = true;
      }
    }
    if (changed) {
      this.notify();
      this.processNext();
    }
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
      (i) =>
        i.status === 'pending' ||
        i.status === 'uploading' ||
        i.status === 'extracting' ||
        i.status === 'duplicate_hold' ||
        i.status === 'auth_paused'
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
      item.error = 'Sign in with Google first to save metadata to Firestore.';
      this.notify();
      this.processNext();
      return;
    }

    if (!hasValidDriveToken()) {
      item.status = 'auth_paused';
      item.error = 'Google Drive authorization required or expired. Connect Drive to resume this upload.';
      this.onDriveAuthRequired?.();
      this.notify();
      this.processNext();
      return;
    }

    this.activeCount++;
    item.status = 'uploading';
    item.progress = 0;
    this.notify();

    try {
      const targetDriveFolderId = await this.ensureDriveFolderReady(item.folder);
      const { cancel, promise } = uploadFileToDriveResumable({
        file: item.file,
        fileName: item.fileName,
        mimeType: item.mimeType,
        parentDriveId: targetDriveFolderId,
        resourceId: item.resourceId,
        onProgress: (pct) => {
          item.progress = pct;
          this.notify();
        },
      });
      item.uploadTask = { cancel };

      const driveResult = await promise;
      item.uploadTask = null;
      item.driveFileId = driveResult.driveFileId;
      item.driveFolderId = driveResult.driveFolderId || targetDriveFolderId;
      item.progress = 100;
      item.status = 'extracting';
      this.notify();

      let extractRes = { status: 'downloaded', text: '', error: '', meta: {} };
      try {
        extractRes = await extractDocumentContentClientFirst(item.file);
      } catch (err) {
        extractRes = {
          status: 'downloaded',
          text: '',
          error: err?.message || 'Document extraction failed.',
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
      const baseExisting = item.isRepair && item.existingResource ? item.existingResource : null;
      const extractedSnippet =
        extractRes.status === 'extracted' && extractRes.text
          ? extractRes.text.slice(0, 220).replace(/\s+/g, ' ') + (extractRes.text.length > 220 ? '...' : '')
          : '';

      const newResource = {
        ...(baseExisting || {}),
        id: item.resourceId,
        title: baseExisting ? baseExisting.title : baseTitle + item.versionLabel,
        fileName: item.fileName,
        resourceType: baseExisting ? baseExisting.resourceType || item.fileType : item.fileType,
        mimeType: item.mimeType,
        fileExtension: item.fileExtension,
        sizeBytes: driveResult.sizeBytes || item.sizeBytes,
        category: baseExisting ? baseExisting.category || item.folder.name : item.folder.name,
        folderId: item.folder.id,
        folderName: item.folder.name,
        tagsCsv: (baseExisting?.tags || item.tags).join(','),
        tags: baseExisting?.tags || item.tags,
        storageProvider: 'google_drive',
        driveFileId: driveResult.driveFileId,
        driveFolderId: item.driveFolderId,
        driveWebViewLink: driveResult.webViewLink || '',
        urlOrUri: driveResult.webViewLink || '',
        storagePath: '',
        summaryNotes: baseExisting?.summaryNotes || extractedSnippet,
        allowMimiAccess: baseExisting ? baseExisting.allowMimiAccess !== false : true,
        isFavorite: Boolean(baseExisting?.isFavorite),
        createdAt: baseExisting ? Number(baseExisting.createdAt) || now : now,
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
      if (err?.code === 'drive/canceled') {
        item.status = 'cancelled';
        item.error = 'Upload cancelled.';
      } else if (err instanceof DriveAuthExpiredError || err?.code === 'DRIVE_AUTH_EXPIRED') {
        item.status = 'auth_paused';
        item.error = err.message || 'Google Drive session expired. Reconnect Drive and resume.';
        this.onDriveAuthRequired?.();
      } else {
        item.status = 'failed';
        item.error = err?.message || 'Google Drive upload failed.';
      }
    } finally {
      this.activeCount--;
      this.notify();
      this.processNext();
    }
  }
}
