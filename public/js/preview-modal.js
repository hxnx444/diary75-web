import {
  downloadResourceBlob,
  fetchExtractedContent,
  saveExtractedContent,
  isWebDownloadUrl,
  isAndroidLocalUri,
  inferStorageProvider,
  hasCloudBinary,
  isResourceUploadFailedOrMissingBinary,
} from './firebase-client.js';
import { DriveAuthExpiredError } from './drive-client.js';
import { extractFileViaServer, formatBytes } from './upload-manager.js';

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatProviderLabel(provider) {
  if (provider === 'google_drive') return 'GOOGLE DRIVE';
  if (provider === 'firebase_storage') return 'FIREBASE LEGACY';
  if (provider === 'url') return 'WEB LINK';
  if (provider === 'android_local') return 'ANDROID LOCAL';
  return 'METADATA / NOTE';
}

export function createPreviewController({
  getUid,
  getFolders,
  onSaveResource,
  onAskMimiAboutResource,
  onReconnectDrive,
  onRepairUploadToDrive,
  onToast,
  extractedCache,
}) {
  let activeResource = null;
  let activeBlobUrl = null;
  let activeTab = 'preview'; // preview | extracted | details

  function cleanupBlobUrl() {
    if (activeBlobUrl) {
      URL.revokeObjectURL(activeBlobUrl);
      activeBlobUrl = null;
    }
  }

  function closePreview() {
    cleanupBlobUrl();
    activeResource = null;
    const modal = document.getElementById('preview-modal');
    if (modal) modal.style.display = 'none';
  }

  async function ensureExtractedForPreview(resource) {
    const uid = getUid();
    if (extractedCache.has(resource.id)) {
      return extractedCache.get(resource.id);
    }
    if (uid) {
      const docData = await fetchExtractedContent(uid, resource.id);
      if (docData && (docData.extractedText || docData.extractionStatus)) {
        extractedCache.set(resource.id, docData);
        return docData;
      }
    }
    return null;
  }

  async function runDownloadAndExtract(resource) {
    const uid = getUid();
    const provider = inferStorageProvider(resource);
    const statusEl = document.getElementById('preview-extract-action-status');
    if (statusEl) {
      statusEl.textContent = `Downloading binary from ${formatProviderLabel(provider)} and extracting content...`;
    }

    try {
      const blob = await downloadResourceBlob(resource);
      const file = new File([blob], resource.fileName || `${resource.title}.${resource.fileExtension || 'bin'}`, {
        type: resource.mimeType || blob.type || 'application/octet-stream',
      });
      const extractRes = await extractFileViaServer(file);
      const cacheEntry = {
        resourceId: resource.id,
        extractionStatus: extractRes.status || 'downloaded',
        extractionError: extractRes.error || '',
        extractedText: extractRes.text || '',
        meta: extractRes.meta || {},
        updatedAt: Date.now(),
      };
      extractedCache.set(resource.id, cacheEntry);
      if (uid) {
        await saveExtractedContent(uid, resource.id, extractRes).catch(() => {});
      }
      const updated = {
        ...resource,
        extractionStatus: cacheEntry.extractionStatus,
        extractionError: cacheEntry.extractionError,
        summaryNotes:
          resource.summaryNotes ||
          (cacheEntry.extractedText
            ? cacheEntry.extractedText.slice(0, 220).replace(/\s+/g, ' ') + '...'
            : ''),
        updatedAt: Date.now(),
      };
      await onSaveResource(updated);
      activeResource = updated;
      onToast?.(
        cacheEntry.extractionStatus === 'extracted'
          ? 'Document content extracted and indexed for Mimi!'
          : cacheEntry.extractionError || 'Binary downloaded.',
        cacheEntry.extractionStatus === 'extracted' ? 'success' : 'info'
      );
      await renderModalBody();
    } catch (err) {
      if (err instanceof DriveAuthExpiredError || err?.code === 'DRIVE_AUTH_EXPIRED') {
        if (statusEl) {
          statusEl.innerHTML = `${escapeHtml(err.message)} <button class="pixel-btn pixel-btn-pink" id="preview-reconnect-drive-inline" style="margin-left:6px; padding:2px 8px; font-size:11px;">RECONNECT DRIVE</button>`;
          document.getElementById('preview-reconnect-drive-inline')?.addEventListener('click', async () => {
            const ok = await onReconnectDrive?.();
            if (ok) await runDownloadAndExtract(resource);
          });
        }
        onToast?.(err.message, 'error');
        return;
      }
      if (statusEl) statusEl.textContent = `Could not download/extract: ${err?.message || 'Unknown error'}`;
      onToast?.(`Extraction failed: ${err?.message || 'Unable to access file'}`, 'error');
    }
  }

  async function triggerDownload(resource) {
    try {
      const blob = await downloadResourceBlob(resource);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = resource.fileName || `${resource.title || 'resource'}${resource.fileExtension ? '.' + resource.fileExtension : ''}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (err) {
      if (err instanceof DriveAuthExpiredError || err?.code === 'DRIVE_AUTH_EXPIRED') {
        onToast?.('Connect or reconnect Google Drive first to download Drive files.', 'error');
        await onReconnectDrive?.();
        return;
      }
      onToast?.(err?.message || 'Download unavailable for this resource.', 'error');
    }
  }

  function renderPipelineBadges(resource, cachedDoc) {
    const provider = inferStorageProvider(resource);
    const hasBinary = hasCloudBinary(resource);
    const extStatus = cachedDoc?.extractionStatus || resource.extractionStatus || (resource.resourceType === 'Note' ? 'extracted' : 'none');
    const extractedOk = extStatus === 'extracted';
    const mimiAvailable = resource.allowMimiAccess !== false && (extractedOk || resource.resourceType === 'Note' || resource.resourceType === 'Link');

    return `
      <div class="pipeline-strip">
        <span class="pipeline-step ok">1. Metadata OK</span>
        <span class="pipeline-step ${hasBinary ? 'ok' : 'warn'}">2. Storage: ${escapeHtml(formatProviderLabel(provider))}</span>
        <span class="pipeline-step ${extractedOk ? 'ok' : extStatus === 'failed' ? 'err' : 'warn'}">3. Content: ${escapeHtml(extStatus.toUpperCase())}</span>
        <span class="pipeline-step ${mimiAvailable ? 'ok' : 'warn'}">4. Mimi Access: ${mimiAvailable ? 'READY' : 'METADATA ONLY'}</span>
      </div>
    `;
  }

  async function renderModalBody() {
    if (!activeResource) return;
    const r = activeResource;
    const bodyEl = document.getElementById('preview-modal-body');
    const titleEl = document.getElementById('preview-modal-title');
    if (!bodyEl || !titleEl) return;

    titleEl.textContent = `${r.title} (${r.resourceType || 'Resource'})`;
    const cachedDoc = await ensureExtractedForPreview(r);
    const extStatus = cachedDoc?.extractionStatus || r.extractionStatus || 'none';
    const extractedText = cachedDoc?.extractedText || (r.resourceType === 'Note' ? r.summaryNotes || '' : '');
    const extError = cachedDoc?.extractionError || r.extractionError || '';
    const provider = inferStorageProvider(r);
    const canDownload = !['Note', 'Link'].includes(r.resourceType) && (r.driveFileId || r.storagePath || isWebDownloadUrl(r.urlOrUri));

    const ext = (r.fileExtension || '').toLowerCase();
    const mime = (r.mimeType || '').toLowerCase();
    const isPdf = r.resourceType === 'PDF' || ext === 'pdf' || mime === 'application/pdf';
    const isImage = r.resourceType === 'Image' || r.resourceType === 'Certificate' || mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext);
    const isNote = r.resourceType === 'Note';
    const isLink = r.resourceType === 'Link';
    const isTextLike = ['txt', 'md', 'markdown', 'csv', 'json', 'log', 'yaml', 'yml', 'py', 'js', 'ts'].includes(ext) || mime.startsWith('text/');
    const isOffice = ['docx', 'pptx', 'xlsx', 'xls', 'ods'].includes(ext) || r.resourceType === 'Presentation' || r.resourceType === 'Spreadsheet';

    const pipelineHtml = renderPipelineBadges(r, cachedDoc);

    let tabHtml = '';
    if (activeTab === 'preview') {
      if (isResourceUploadFailedOrMissingBinary(r)) {
        tabHtml = `
          <div class="preview-notice">
            <strong>Previous Upload Incomplete / Failed:</strong> All metadata (title, folder, tags, timestamps) has been safely preserved.<br>
            Re-upload this file to Google Drive to attach its binary without creating a duplicate record.
            <div style="margin-top:10px;">
              <button class="pixel-btn pixel-btn-pink" id="preview-repair-drive-btn">☁ RE-UPLOAD FILE TO GOOGLE DRIVE</button>
            </div>
          </div>
        `;
      } else if (isAndroidLocalUri(r.urlOrUri) && !r.storagePath && !r.driveFileId) {
        tabHtml = `
          <div class="preview-notice">
            <strong>Android Local URI Detected:</strong> <code>${escapeHtml(r.urlOrUri)}</code><br>
            This file resides on your Android device and has not been uploaded to cloud storage yet, so its binary cannot be previewed or read from the web.
          </div>
        `;
      } else if (isNote) {
        tabHtml = `
          <div class="form-group">
            <label>Note Content (Editable)</label>
            <textarea id="preview-note-editor" rows="12">${escapeHtml(extractedText || r.summaryNotes || '')}</textarea>
          </div>
          <div style="display:flex; justify-content:flex-end; margin-top:8px;">
            <button class="pixel-btn pixel-btn-pink" id="preview-save-note-btn">SAVE NOTE CHANGES</button>
          </div>
        `;
      } else if (isLink) {
        const safeHref = isWebDownloadUrl(r.urlOrUri) ? r.urlOrUri : '';
        tabHtml = `
          <div class="pixel-card" style="background:var(--cream);">
            <div style="font-family:var(--font-accent); font-size:10px; color:var(--deep-cherry); margin-bottom:6px;">WEB LINK</div>
            <div style="word-break:break-all; margin-bottom:10px;">${escapeHtml(r.urlOrUri || 'No URL saved')}</div>
            ${
              safeHref
                ? `<a class="pixel-btn pixel-btn-pink" href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">OPEN LINK IN NEW TAB ↗</a>`
                : `<span style="color:var(--danger);">Invalid or missing HTTP(S) URL.</span>`
            }
          </div>
          ${r.summaryNotes ? `<div class="pixel-card" style="margin-top:10px;"><strong>Notes:</strong><p style="margin-top:4px; white-space:pre-wrap;">${escapeHtml(r.summaryNotes)}</p></div>` : ''}
        `;
      } else if (isPdf) {
        cleanupBlobUrl();
        let pdfSrc = provider !== 'google_drive' && isWebDownloadUrl(r.urlOrUri) ? r.urlOrUri : '';
        let driveAuthNeeded = false;
        let loadError = '';
        try {
          if (r.driveFileId || r.storagePath) {
            const blob = await downloadResourceBlob(r);
            activeBlobUrl = URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));
            pdfSrc = activeBlobUrl;
          }
        } catch (err) {
          if (err instanceof DriveAuthExpiredError || err?.code === 'DRIVE_AUTH_EXPIRED') {
            driveAuthNeeded = true;
            loadError = err.message;
          } else {
            loadError = err?.message || 'Unable to load PDF binary.';
          }
        }
        tabHtml = driveAuthNeeded
          ? `<div class="preview-notice">
              <strong>Google Drive Authorization Needed:</strong> ${escapeHtml(loadError)}
              <div style="margin-top:10px;">
                <button class="pixel-btn pixel-btn-pink" id="preview-reconnect-drive-btn">CONNECT / RECONNECT DRIVE</button>
              </div>
            </div>`
          : pdfSrc
            ? `<iframe class="pdf-preview-frame" src="${escapeHtml(pdfSrc)}" title="${escapeHtml(r.title)}"></iframe>`
            : `<div class="preview-notice">
                PDF binary could not be loaded for inline preview.${loadError ? ` (${escapeHtml(loadError)})` : ''} Try downloading directly or re-uploading to Google Drive.
                <div style="margin-top:10px;">
                  <button class="pixel-btn pixel-btn-pink" id="preview-repair-drive-btn">☁ RE-UPLOAD FILE TO GOOGLE DRIVE</button>
                </div>
              </div>`;
      } else if (isImage) {
        cleanupBlobUrl();
        let imgSrc = provider !== 'google_drive' && isWebDownloadUrl(r.urlOrUri) ? r.urlOrUri : '';
        let driveAuthNeeded = false;
        let loadError = '';
        try {
          if (r.driveFileId || r.storagePath) {
            const blob = await downloadResourceBlob(r);
            activeBlobUrl = URL.createObjectURL(blob);
            imgSrc = activeBlobUrl;
          }
        } catch (err) {
          if (err instanceof DriveAuthExpiredError || err?.code === 'DRIVE_AUTH_EXPIRED') {
            driveAuthNeeded = true;
            loadError = err.message;
          } else {
            loadError = err?.message || 'Unable to load image binary.';
          }
        }
        tabHtml = driveAuthNeeded
          ? `<div class="preview-notice">
              <strong>Google Drive Authorization Needed:</strong> ${escapeHtml(loadError)}
              <div style="margin-top:10px;">
                <button class="pixel-btn pixel-btn-pink" id="preview-reconnect-drive-btn">CONNECT / RECONNECT DRIVE</button>
              </div>
            </div>`
          : imgSrc
            ? `<div class="image-preview-wrap"><img src="${escapeHtml(imgSrc)}" alt="${escapeHtml(r.title)}"></div>`
            : `<div class="preview-notice">Image binary unavailable for preview.${loadError ? ` (${escapeHtml(loadError)})` : ''}</div>`;
      } else if (isTextLike || isOffice) {
        if (extractedText) {
          tabHtml = `<pre class="extracted-text-box">${escapeHtml(extractedText)}</pre>`;
        } else {
          tabHtml = `
            <div class="preview-notice">
              <strong>Content not extracted yet.</strong> ${escapeHtml(extError || `Click below to download from ${formatProviderLabel(provider)} and extract readable text.`)}
              <div style="margin-top:10px;">
                <button class="pixel-btn pixel-btn-pink" id="preview-run-extract-btn">DOWNLOAD & EXTRACT TEXT</button>
                <div id="preview-extract-action-status" style="font-size:12px; margin-top:6px; color:var(--ink-secondary);"></div>
              </div>
            </div>
          `;
        }
      } else {
        tabHtml = `
          <div class="preview-notice">
            <strong>Preview not available for this file format (${escapeHtml(ext || mime || 'binary')}).</strong><br>
            ${escapeHtml(extError || 'Use Download below to open the original file on your device.')}
          </div>
        `;
      }
    } else if (activeTab === 'extracted') {
      tabHtml = `
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; gap:8px; flex-wrap:wrap;">
          <span style="font-size:12px; color:var(--ink-secondary);">Status: <strong>${escapeHtml(extStatus)}</strong>${extError ? ` — ${escapeHtml(extError)}` : ''}</span>
          ${
            canDownload
              ? `<button class="pixel-btn" id="preview-run-extract-btn">↻ RE-EXTRACT CONTENT</button>`
              : ''
          }
        </div>
        <div id="preview-extract-action-status" style="font-size:12px; margin-bottom:6px; color:var(--ink-secondary);"></div>
        ${
          extractedText
            ? `<pre class="extracted-text-box">${escapeHtml(extractedText)}</pre>`
            : `<div class="preview-notice">No extracted text is currently stored for this file.</div>`
        }
      `;
    } else {
      const folderOptions = getFolders()
        .map(
          (f) =>
            `<option value="${escapeHtml(f.id)}" ${f.id === r.folderId ? 'selected' : ''}>${escapeHtml(f.icon || '📁')} ${escapeHtml(f.name)}</option>`
        )
        .join('');
      tabHtml = `
        <div class="details-grid">
          <div class="form-group">
            <label>Title</label>
            <input type="text" id="edit-res-title" value="${escapeHtml(r.title)}">
          </div>
          <div class="form-group">
            <label>Folder</label>
            <select id="edit-res-folder">${folderOptions}</select>
          </div>
          <div class="form-group">
            <label>Category</label>
            <input type="text" id="edit-res-category" value="${escapeHtml(r.category || '')}">
          </div>
          <div class="form-group">
            <label>Tags (comma separated)</label>
            <input type="text" id="edit-res-tags" value="${escapeHtml(r.tagsCsv || '')}">
          </div>
          <div class="form-group" style="grid-column: 1 / -1;">
            <label>Summary / Notes</label>
            <textarea id="edit-res-notes" rows="3">${escapeHtml(r.summaryNotes || '')}</textarea>
          </div>
          <div class="form-group" style="grid-column: 1 / -1;">
            <label style="display:flex; align-items:center; gap:8px; cursor:pointer;">
              <input type="checkbox" id="edit-res-mimi" ${r.allowMimiAccess !== false ? 'checked' : ''} style="width:auto;">
              <span>Allow Mimi AI to index & search this resource</span>
            </label>
          </div>
        </div>
        <div style="font-size:11px; color:var(--ink-secondary); margin-top:8px; word-break:break-word;">
          ID: ${escapeHtml(r.id)} • Provider: ${escapeHtml(formatProviderLabel(provider))}
          ${r.driveFileId ? ` • Drive ID: ${escapeHtml(r.driveFileId)}` : ''}
          ${r.storagePath ? ` • Legacy Path: ${escapeHtml(r.storagePath)}` : ''}
          • File: ${escapeHtml(r.fileName || 'N/A')} • Size: ${formatBytes(r.sizeBytes)} • MIME: ${escapeHtml(r.mimeType || 'N/A')}
        </div>
        <div style="display:flex; justify-content:flex-end; margin-top:10px;">
          <button class="pixel-btn pixel-btn-pink" id="preview-save-meta-btn">SAVE METADATA</button>
        </div>
      `;
    }

    bodyEl.innerHTML = `
      ${pipelineHtml}
      <div class="preview-tabs">
        <button class="pixel-chip ${activeTab === 'preview' ? 'active' : ''}" data-ptab="preview">PREVIEW</button>
        <button class="pixel-chip ${activeTab === 'extracted' ? 'active' : ''}" data-ptab="extracted">EXTRACTED TEXT</button>
        <button class="pixel-chip ${activeTab === 'details' ? 'active' : ''}" data-ptab="details">METADATA & EDIT</button>
        <div style="flex:1"></div>
        ${
          canDownload
            ? `<button class="pixel-btn" id="preview-download-btn">⬇ DOWNLOAD</button>`
            : ''
        }
        <button class="pixel-btn pixel-btn-pink" id="preview-ask-mimi-btn">🤖 ASK MIMI</button>
      </div>
      <div class="preview-tab-panel">${tabHtml}</div>
    `;

    bodyEl.querySelectorAll('[data-ptab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.ptab;
        renderModalBody();
      });
    });

    document.getElementById('preview-download-btn')?.addEventListener('click', () => triggerDownload(r));
    document.getElementById('preview-run-extract-btn')?.addEventListener('click', () => runDownloadAndExtract(r));
    document.getElementById('preview-reconnect-drive-btn')?.addEventListener('click', async () => {
      const ok = await onReconnectDrive?.();
      if (ok) await renderModalBody();
    });
    document.getElementById('preview-repair-drive-btn')?.addEventListener('click', () => {
      closePreview();
      onRepairUploadToDrive?.(r);
    });
    document.getElementById('preview-ask-mimi-btn')?.addEventListener('click', () => {
      const target = activeResource;
      closePreview();
      onAskMimiAboutResource?.(target);
    });

    document.getElementById('preview-save-note-btn')?.addEventListener('click', async () => {
      const content = document.getElementById('preview-note-editor')?.value || '';
      const uid = getUid();
      const updated = {
        ...r,
        summaryNotes: content,
        extractionStatus: 'extracted',
        updatedAt: Date.now(),
      };
      extractedCache.set(r.id, {
        resourceId: r.id,
        extractionStatus: 'extracted',
        extractedText: content,
        updatedAt: Date.now(),
      });
      if (uid) {
        await saveExtractedContent(uid, r.id, { status: 'extracted', text: content, error: '', meta: {} }).catch(() => {});
      }
      await onSaveResource(updated);
      activeResource = updated;
      onToast?.('Note saved and synced!', 'success');
    });

    document.getElementById('preview-save-meta-btn')?.addEventListener('click', async () => {
      const folderId = document.getElementById('edit-res-folder')?.value || r.folderId;
      const folderObj = getFolders().find((f) => f.id === folderId);
      const tagsRaw = document.getElementById('edit-res-tags')?.value || '';
      const tagsArr = tagsRaw.split(',').map((t) => t.trim()).filter(Boolean);
      const updated = {
        ...r,
        title: document.getElementById('edit-res-title')?.value.trim() || r.title,
        folderId,
        folderName: folderObj ? folderObj.name : r.folderName,
        category: document.getElementById('edit-res-category')?.value.trim() || r.category,
        tags: tagsArr,
        tagsCsv: tagsArr.join(','),
        summaryNotes: document.getElementById('edit-res-notes')?.value || '',
        allowMimiAccess: Boolean(document.getElementById('edit-res-mimi')?.checked),
        updatedAt: Date.now(),
      };
      await onSaveResource(updated);
      activeResource = updated;
      onToast?.('Resource metadata updated!', 'success');
      await renderModalBody();
    });
  }

  async function openPreview(resource) {
    activeResource = resource;
    activeTab = 'preview';
    const modal = document.getElementById('preview-modal');
    if (modal) modal.style.display = 'flex';
    await renderModalBody();
  }

  return {
    openPreview,
    closePreview,
    triggerDownload,
    runDownloadAndExtract,
  };
}
