import {
  listConversationsPage,
  saveConversationMeta,
  deleteConversationThread,
  loadConversationMessages,
  saveConversationMessage,
  clearConversationMessages,
  listMemories,
  saveMemoryRecord,
  deleteMemoryRecord,
  fetchExtractedContent,
  fetchExtractedContentPage,
  downloadResourceBlob,
  saveExtractedContent,
  getFirebaseIdToken,
  isWebDownloadUrl,
  hasCloudBinary,
  inferStorageProvider,
  getActivityRecord,
  listActivityHistory,
  fetchAuthoritativeVault,
} from './firebase-client.js';
import { DriveAuthExpiredError } from './drive-client.js';
import { extractFileViaServer } from './upload-manager.js';
import { findFolderByNameOrId } from './folder-tree.js';
import { apiUrl, isGitHubPages } from './runtime-config.js';
import {
  buildOrganizationPlan,
  resolveTargetFolder,
  verifyLibraryIntegrity,
} from './mimi-organization.js';

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderSafeMarkdown(text = '') {
  let html = escapeHtml(text);
  // Bold **...**
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  // Inline code `...`
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
  // Italic *...*
  html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  // Line breaks
  html = html.replace(/\n/g, '<br>');
  return html;
}

export function createMimiController({
  getUid,
  getResources,
  getFolders,
  extractedCache,
  onCreateFolder,
  onMoveResource,
  onOrganizeResources,
  onUndoOrganization,
  onCreateNote,
  onAddTags,
  onToggleFavorite,
  onSaveResource,
  onPrepareDeleteConfirmation,
  onCancelDeleteConfirmation,
  onDeleteResourceConfirmed,
  onDeleteFolderConfirmed,
  onRecoverInterruptedOperations,
  onOpenPreviewById,
  onPromptInput,
  onToast,
}) {
  let mimiStatus = { configured: false, checklist: [], model: 'gemini-2.5-flash' };
  let conversations = [];
  let convLastDoc = null;
  let activeConvId = null;
  let activeMessages = [];
  let memories = [];
  let recentActivities = [];
  let attachedResourceIds = [];
  let convSearchQuery = '';
  let isSending = false;
  let lastError = '';

  async function checkServerStatus() {
    const statusEndpoint = apiUrl('/api/mimi/status');
    if (!statusEndpoint) {
      mimiStatus = {
        configured: false,
        reason: 'STATIC_HOSTING',
        model: 'gemini-2.5-flash',
        runtime: isGitHubPages() ? 'github-pages-static' : 'static',
        appCheckConfigured: false,
        checklist: [
          {
            id: 'static_pages',
            label: 'Static Frontend Mode (GitHub Pages)',
            ok: true,
            detail: 'Firebase Auth, Firestore sync, Google Drive uploads/downloads, browser document extraction, folders, and previews run directly in your browser.',
          },
          {
            id: 'node_backend',
            label: 'Mimi AI Backend Required (Cloudflare Worker or Node.js)',
            ok: false,
            detail: 'GitHub Pages cannot run server-side code or protect GEMINI_API_KEY. Deploy the Cloudflare Worker (or Node.js server.js) with GEMINI_API_KEY, then enter its URL in Settings (⚙️).',
          },
        ],
      };
      renderStatusBanner();
      return;
    }

    try {
      const res = await fetch(statusEndpoint);
      if (res.ok) {
        mimiStatus = await res.json();
      }
    } catch (err) {
      mimiStatus = {
        configured: false,
        reason: 'SERVER_UNREACHABLE',
        checklist: [{ id: 'server', label: 'Server Connection', ok: false, detail: err?.message || 'Cannot reach backend /api/mimi/status' }],
      };
    }
    renderStatusBanner();
  }

  async function warmExtractedCache(uid) {
    if (!uid) return;
    try {
      let cursor = null;
      for (let page = 0; page < 2; page++) {
        const res = await fetchExtractedContentPage(uid, 50, cursor);
        for (const docItem of res.items || []) {
          if (docItem?.resourceId && !extractedCache.has(docItem.resourceId)) {
            extractedCache.set(docItem.resourceId, docItem);
          }
        }
        if (!res.lastDoc) break;
        cursor = res.lastDoc;
      }
    } catch (err) {
      console.warn('Extracted content cache warm notice:', err?.message || err);
    }
  }

  async function loadUserMimiState() {
    const uid = getUid();
    if (!uid) {
      conversations = [];
      activeConvId = null;
      activeMessages = [];
      memories = [];
      recentActivities = [];
      renderSidebar();
      renderMessages();
      return;
    }

    if (typeof onRecoverInterruptedOperations === 'function') {
      await onRecoverInterruptedOperations().catch((err) => {
        console.warn('Startup recovery check notice:', err?.message || err);
      });
    }

    const [convPage, memList, actList] = await Promise.all([
      listConversationsPage(uid, 25, null),
      listMemories(uid, 60),
      listActivityHistory(uid, { maxItems: 10 }),
      warmExtractedCache(uid),
    ]);

    conversations = convPage.items || [];
    convLastDoc = convPage.lastDoc || null;
    memories = memList || [];
    recentActivities = actList || [];

    if (conversations.length > 0) {
      await selectConversation(conversations[0].id);
    } else {
      activeConvId = null;
      activeMessages = [];
      renderSidebar();
      renderMessages();
    }
    renderMemoryList();
  }

  async function createNewConversation(initialTitle = 'New Chat with Mimi') {
    const uid = getUid();
    const now = Date.now();
    const conv = {
      id: `conv_${now}_${Math.random().toString(36).slice(2, 6)}`,
      title: initialTitle,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      lastMessagePreview: '',
    };
    conversations.unshift(conv);
    activeConvId = conv.id;
    activeMessages = [];
    if (uid) {
      await saveConversationMeta(uid, conv).catch((err) => {
        onToast?.(`Conversation saved locally (Firestore notice: ${err?.message || 'permission check'})`, 'info');
      });
    }
    renderSidebar();
    renderMessages();
    return conv;
  }

  async function selectConversation(convId) {
    activeConvId = convId;
    const uid = getUid();
    if (uid) {
      activeMessages = await loadConversationMessages(uid, convId, 60);
    }
    renderSidebar();
    renderMessages();
  }

  async function renameActiveConversation(newTitle) {
    const conv = conversations.find((c) => c.id === activeConvId);
    if (!conv || !newTitle.trim()) return;
    conv.title = newTitle.trim();
    conv.updatedAt = Date.now();
    const uid = getUid();
    if (uid) await saveConversationMeta(uid, conv).catch(() => {});
    renderSidebar();
  }

  async function deleteConversation(convId) {
    const uid = getUid();
    conversations = conversations.filter((c) => c.id !== convId);
    if (uid) await deleteConversationThread(uid, convId).catch(() => {});
    if (activeConvId === convId) {
      if (conversations.length > 0) {
        await selectConversation(conversations[0].id);
      } else {
        activeConvId = null;
        activeMessages = [];
      }
    }
    renderSidebar();
    renderMessages();
  }

  async function clearActiveHistory() {
    if (!activeConvId) return;
    const uid = getUid();
    activeMessages = [];
    const conv = conversations.find((c) => c.id === activeConvId);
    if (conv) {
      conv.messageCount = 0;
      conv.lastMessagePreview = '';
      conv.updatedAt = Date.now();
      if (uid) await saveConversationMeta(uid, conv).catch(() => {});
    }
    if (uid) await clearConversationMessages(uid, activeConvId).catch(() => {});
    renderMessages();
    onToast?.('Conversation messages cleared.', 'info');
  }

  function attachResource(resourceId) {
    if (!attachedResourceIds.includes(resourceId) && attachedResourceIds.length < 5) {
      attachedResourceIds.push(resourceId);
      renderAttachedChips();
    }
  }

  function detachResource(resourceId) {
    attachedResourceIds = attachedResourceIds.filter((id) => id !== resourceId);
    renderAttachedChips();
  }

  async function ensureContentForResource(resource) {
    const uid = getUid();
    if (resource.resourceType === 'Note') {
      return {
        extractionStatus: 'extracted',
        extractedText: resource.summaryNotes || '',
      };
    }
    if (extractedCache.has(resource.id)) {
      return extractedCache.get(resource.id);
    }
    if (uid) {
      const fromDb = await fetchExtractedContent(uid, resource.id);
      if (fromDb && (fromDb.extractedText || fromDb.extractionStatus === 'extracted')) {
        extractedCache.set(resource.id, fromDb);
        return fromDb;
      }
    }
    // On-demand retrieval from Google Drive or legacy Firebase Storage -> browser/server extractor
    if (hasCloudBinary(resource) && resource.resourceType !== 'Link' && resource.resourceType !== 'Note') {
      const ext = (resource.fileExtension || '').toLowerCase();
      const extractable = ['pdf', 'docx', 'pptx', 'xlsx', 'xls', 'ods', 'txt', 'md', 'markdown', 'csv', 'json'].includes(ext)
        || ['PDF', 'Document', 'Presentation', 'Spreadsheet', 'Note'].includes(resource.resourceType);
      if (extractable) {
        try {
          const blob = await downloadResourceBlob(resource);
          const file = new File(
            [blob],
            resource.fileName || `${resource.title}.${ext || 'bin'}`,
            { type: resource.mimeType || blob.type || 'application/octet-stream' }
          );
          const extracted = await extractFileViaServer(file);
          const entry = {
            resourceId: resource.id,
            extractionStatus: extracted.status || 'downloaded',
            extractionError: extracted.error || '',
            extractedText: extracted.text || '',
            meta: extracted.meta || {},
            updatedAt: Date.now(),
          };
          extractedCache.set(resource.id, entry);
          if (uid) {
            await saveExtractedContent(uid, resource.id, extracted).catch(() => {});
          }
          await onSaveResource({
            ...resource,
            extractionStatus: entry.extractionStatus,
            extractionError: entry.extractionError,
            updatedAt: Date.now(),
          }).catch(() => {});
          return entry;
        } catch (err) {
          const msg =
            err instanceof DriveAuthExpiredError || err?.code === 'DRIVE_AUTH_EXPIRED'
              ? 'Google Drive authorization is needed or expired to read this file. Click Connect/Reconnect Drive in the sidebar.'
              : err?.message || 'Could not download file for extraction.';
          return {
            extractionStatus: resource.extractionStatus || 'metadata_only',
            extractionError: msg,
            extractedText: '',
          };
        }
      }
    }
    return {
      extractionStatus: resource.extractionStatus || 'metadata_only',
      extractionError: resource.extractionError || 'Content has not been extracted for this resource.',
      extractedText: '',
    };
  }

  async function buildGroundedContext(promptText) {
    const resources = getResources().filter((r) => r.allowMimiAccess !== false);
    const terms = promptText
      .toLowerCase()
      .split(/\W+/)
      .filter((w) => w.length >= 2);

    const scored = resources.map((r) => {
      let score = 0;
      if (attachedResourceIds.includes(r.id)) score += 100;
      const hay = `${r.title || ''} ${r.folderName || ''} ${r.category || ''} ${r.tagsCsv || ''} ${r.summaryNotes || ''}`.toLowerCase();
      for (const t of terms) {
        if (hay.includes(t)) score += 5;
      }
      const cached = extractedCache.get(r.id);
      if (cached?.extractedText) {
        const lowText = cached.extractedText.toLowerCase();
        for (const t of terms) {
          if (lowText.includes(t)) score += 3;
        }
      }
      return { resource: r, score };
    });

    scored.sort((a, b) => b.score - a.score);
    const candidates = scored
      .filter((s) => s.score > 0)
      .slice(0, 5)
      .map((s) => s.resource);

    const retrievedContexts = [];
    const attachedImages = [];

    for (const r of candidates) {
      const content = await ensureContentForResource(r);
      const isImg = r.resourceType === 'Image' || (r.mimeType || '').startsWith('image/');
      if (isImg && attachedResourceIds.includes(r.id) && (r.driveFileId || r.storagePath || isWebDownloadUrl(r.urlOrUri))) {
        try {
          const blob = await downloadResourceBlob(r);
          if (blob.size <= 3.5 * 1024 * 1024) {
            const base64 = await blobToBase64(blob);
            attachedImages.push({ mimeType: r.mimeType || blob.type || 'image/png', base64 });
          }
        } catch (err) {
          console.warn('Could not load attached image:', err);
        }
      }

      const rawText = content?.extractedText || '';
      const excerpt = rawText
        ? rawText.slice(0, 5500) + (rawText.length > 5500 ? '\n[Excerpt truncated]' : '')
        : content?.extractionError || '[No extracted text available]';

      retrievedContexts.push({
        id: r.id,
        title: r.title,
        folderName: r.folderName || 'General',
        resourceType: r.resourceType,
        extractionStatus: content?.extractionStatus || r.extractionStatus || 'metadata_only',
        excerpt,
      });
    }

    return { retrievedContexts, attachedImages };
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || '');
        resolve(res.split(',')[1] || '');
      };
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  async function executeMimiTool(toolCall, pendingConfirmations, citedSourceMap, turnScopeId = '') {
    const { name, args = {} } = toolCall;
    const uid = getUid();
    const resources = getResources();
    const folders = getFolders();
    const logicalOpId = toolCall.id
      ? `op_${String(toolCall.id).replace(/[^a-zA-Z0-9_-]/g, '_')}`
      : turnScopeId
        ? `op_${turnScopeId}_${name}`
        : null;

    try {
      if (name === 'search_resources') {
        const q = String(args.query || '').toLowerCase().trim();
        const fName = String(args.folderName || '').toLowerCase().trim();
        const rType = String(args.resourceType || '').toLowerCase().trim();

        const matches = resources.filter((r) => {
          if (r.allowMimiAccess === false) return false;
          if (fName && (r.folderName || '').toLowerCase() !== fName) return false;
          if (rType && (r.resourceType || '').toLowerCase() !== rType) return false;
          if (!q) return true;
          const cached = extractedCache.get(r.id)?.extractedText || '';
          const hay = `${r.title} ${r.folderName} ${r.category} ${r.tagsCsv} ${r.summaryNotes} ${cached.slice(0, 4000)}`.toLowerCase();
          return q.split(/\s+/).every((word) => hay.includes(word));
        });

        return {
          ok: true,
          count: matches.length,
          results: matches.slice(0, 20).map((r) => ({
            id: r.id,
            title: r.title,
            resourceType: r.resourceType,
            folderName: r.folderName,
            tagsCsv: r.tagsCsv,
            isFavorite: r.isFavorite,
            extractionStatus: r.extractionStatus || 'none',
            createdAt: r.createdAt,
          })),
        };
      }

      if (name === 'get_resource_content') {
        const ids = Array.isArray(args.resourceIds) ? args.resourceIds.slice(0, 5) : [];
        const contents = [];
        for (const id of ids) {
          const r = resources.find((item) => item.id === id);
          if (!r) {
            contents.push({ id, found: false, error: 'Resource ID not found in library.' });
            continue;
          }
          if (r.allowMimiAccess === false) {
            contents.push({ id, title: r.title, found: true, accessible: false, error: 'Mimi access is disabled for this resource.' });
            continue;
          }
          const c = await ensureContentForResource(r);
          citedSourceMap.set(r.id, { id: r.id, title: r.title, resourceType: r.resourceType, extractionStatus: c.extractionStatus });
          contents.push({
            id: r.id,
            title: r.title,
            folderName: r.folderName,
            resourceType: r.resourceType,
            extractionStatus: c.extractionStatus,
            extractionError: c.extractionError || '',
            content: c.extractedText ? c.extractedText.slice(0, 8000) : '',
          });
        }
        return { ok: true, documents: contents };
      }

      if (name === 'organize_resources') {
        if (!uid) return { ok: false, error: 'Sign in with Google is required to organize resources.' };
        const foldersToCreate = Array.isArray(args.foldersToCreate) ? args.foldersToCreate : [];
        const moves = Array.isArray(args.moves) ? args.moves : [];
        const planSummary = String(args.planSummary || 'Bulk organization plan').trim();

        const plan = buildOrganizationPlan({
          existingResources: getResources(),
          existingFolders: getFolders(),
          foldersToCreate,
          moves,
          planSummary,
        });

        if (!plan.valid) {
          return {
            ok: false,
            error: `Organization plan validation failed: ${plan.errors.join('; ')}`,
            planErrors: plan.errors,
          };
        }

        const orgResult = await onOrganizeResources(plan, activeConvId, logicalOpId);
        if (orgResult?.activity) {
          recentActivities.unshift(orgResult.activity);
        }
        return {
          ok: Boolean(orgResult.ok && orgResult.verificationResults?.verified),
          status: orgResult.status || (orgResult.ok ? 'COMPLETED' : 'FAILED'),
          activityId: orgResult.activityId,
          operationId: orgResult.operationId || orgResult.activityId,
          summary: plan.planSummary,
          foldersCreated: orgResult.executedFolders?.map((f) => f.name) || [],
          resourcesMoved: orgResult.executedMoves?.map((m) => ({ title: m.title, to: m.toFolderName })) || [],
          verificationResults: orgResult.verificationResults,
          recoveryRequired: Boolean(orgResult.recoveryRequired),
          error: orgResult.error || '',
        };
      }

      if (name === 'search_activity_history') {
        if (!uid) return { ok: false, error: 'Sign in with Google to view activity history.' };
        const q = String(args.query || '').toLowerCase().trim();
        const opType = args.operationType || null;
        const limitNum = Math.min(20, Math.max(1, Number(args.limit) || 5));

        const history = await listActivityHistory(uid, { maxItems: 25, operationType: opType });
        const filtered = history.filter((a) => {
          if (!q) return true;
          const hay = `${a.summary || ''} ${a.operationType || ''} ${(a.failedOperations || []).join(' ')} ${(a.successfulOperations || []).map((o) => o.name || o.title || '').join(' ')}`.toLowerCase();
          return hay.includes(q);
        });

        return {
          ok: true,
          count: filtered.length,
          activities: filtered.slice(0, limitNum).map((a) => ({
            activityId: a.activityId,
            operationId: a.operationId || a.activityId,
            timestamp: a.timestamp,
            date: new Date(a.timestamp).toLocaleString(),
            operationType: a.operationType,
            status: a.status,
            lifecycleState: a.lifecycleState || a.status,
            firestoreStatus: a.firestoreStatus,
            driveStatus: a.driveStatus,
            recoveryRequired: Boolean(a.recoveryRequired),
            recoveryReason: a.recoveryReason || '',
            summary: a.summary,
            affectedResourceCount: (a.affectedResourceIds || []).length,
            affectedFolderCount: (a.affectedFolderIds || []).length,
            successfulOperations: a.successfulOperations,
            failedOperations: a.failedOperations,
            verificationResults: a.verificationResults,
          })),
        };
      }

      if (name === 'get_activity_details') {
        if (!uid) return { ok: false, error: 'Sign in with Google to view activity details.' };
        const act = await getActivityRecord(uid, args.activityId);
        if (!act) return { ok: false, error: `Activity record "${args.activityId}" not found.` };
        return {
          ok: true,
          activity: {
            activityId: act.activityId,
            operationId: act.operationId || act.activityId,
            timestamp: act.timestamp,
            date: new Date(act.timestamp).toLocaleString(),
            operationType: act.operationType,
            status: act.status,
            lifecycleState: act.lifecycleState || act.status,
            firestoreStatus: act.firestoreStatus,
            driveStatus: act.driveStatus,
            intendedSteps: act.intendedSteps,
            executedSteps: act.executedSteps,
            recoveryRequired: Boolean(act.recoveryRequired),
            recoveryStatus: act.recoveryStatus || '',
            recoveryReason: act.recoveryReason || '',
            summary: act.summary,
            beforeState: act.beforeState,
            afterState: act.afterState,
            successfulOperations: act.successfulOperations,
            failedOperations: act.failedOperations,
            verificationResults: act.verificationResults,
            errorDetails: act.errorDetails,
          },
        };
      }

      if (name === 'verify_library_state') {
        if (!uid) return { ok: false, error: 'Sign in with Google to verify library state.' };
        const vault = await fetchAuthoritativeVault(uid);
        const report = verifyLibraryIntegrity({ authoritativeVault: vault });
        return {
          ok: true,
          libraryHealth: report,
          totalResources: report.totalResources,
          totalFolders: report.totalFolders,
          orphanResources: report.orphanResources,
          missingBinaryCount: report.missingBinaryCount,
          status: report.healthy
            ? 'Library is in a healthy, verified state.'
            : 'Library has orphan or unassigned resources.',
        };
      }

      if (name === 'undo_organization') {
        if (!uid) return { ok: false, error: 'Sign in with Google to undo an activity.' };
        const actId = String(args.activityId || '').trim();
        if (!actId) return { ok: false, error: 'activityId is required for undo.' };
        const undoResult = await onUndoOrganization(actId, activeConvId, logicalOpId);
        if (undoResult?.undoRecord || undoResult?.activity) {
          recentActivities.unshift(undoResult.undoRecord || undoResult.activity);
        }
        return {
          ok: Boolean(undoResult.ok),
          status: undoResult.status,
          message: undoResult.ok
            ? `Reverted ${undoResult.revertedCount} resource(s) back to their prior folders.`
            : `Undo failed verification: ${undoResult.error || 'Unknown error'}`,
          revertedCount: undoResult.revertedCount || 0,
          failedCount: undoResult.failedCount || 0,
          undoActivityId: undoResult.undoActivityId || undoResult.activityId,
          verificationResults: undoResult.verificationResults,
          error: undoResult.error || '',
        };
      }

      if (name === 'create_folder') {
        if (!uid) return { ok: false, error: 'Sign in with Google is required to create folders.' };
        let parentId = null;
        if (args.parentFolderNameOrId) {
          const parent = resolveTargetFolder(folders, args.parentFolderNameOrId);
          if (parent) {
            parentId = parent.id;
          } else {
            return {
              ok: false,
              error: `Parent folder "${args.parentFolderNameOrId}" not found. Creation aborted to prevent misplaced root folders.`,
            };
          }
        }
        const res = await onCreateFolder({
          name: args.name,
          parentId,
          description: args.description || '',
          icon: args.icon || '📁',
          opId: logicalOpId,
          conversationId: activeConvId || '',
        });
        if (res?.activity) {
          recentActivities.unshift(res.activity);
        }
        return {
          ok: Boolean(res?.ok && res?.verificationResults?.verified),
          activityId: res?.activityId,
          folder: res?.createdFolder,
          verificationResults: res?.verificationResults,
          error: res?.error || '',
        };
      }

      if (name === 'move_resource') {
        if (!uid) return { ok: false, error: 'Sign in with Google is required to move resources.' };
        const rawTarget = String(args.resourceId || '').trim();
        if (!rawTarget) return { ok: false, error: 'resourceId is required.' };
        const idMatch = resources.find((r) => r.id === rawTarget);
        let resObj = idMatch;
        if (!resObj) {
          const titleMatches = resources.filter((r) => (r.title || '').toLowerCase() === rawTarget.toLowerCase());
          if (titleMatches.length > 1) {
            return {
              ok: false,
              error: `Ambiguous resource "${rawTarget}" (${titleMatches.length} matches). Provide exact resourceId.`,
            };
          }
          resObj = titleMatches[0] || null;
        }
        if (!resObj) return { ok: false, error: `Resource "${rawTarget}" not found.` };
        const folderObj = resolveTargetFolder(folders, args.targetFolderIdOrName);
        if (!folderObj) return { ok: false, error: `Target folder "${args.targetFolderIdOrName}" not found.` };

        const moveResult = await onMoveResource(resObj.id, folderObj.id, {
          opId: logicalOpId,
          conversationId: activeConvId || '',
        });
        if (moveResult?.activity) {
          recentActivities.unshift(moveResult.activity);
        }
        return {
          ok: Boolean(moveResult?.ok && moveResult?.verificationResults?.verified),
          activityId: moveResult?.activityId,
          resourceId: resObj.id,
          movedToFolder: folderObj.name,
          verificationResults: moveResult?.verificationResults,
          error: moveResult?.error || '',
        };
      }

      if (name === 'create_note' || name === 'save_study_summary') {
        if (!uid) return { ok: false, error: 'Sign in with Google is required to save notes.' };
        const folderObj = args.folderIdOrName ? findFolderByNameOrId(folders, args.folderIdOrName) : findFolderByNameOrId(folders, 'General');
        const noteText = name === 'save_study_summary' ? args.summaryContent : args.content;
        const noteRes = await onCreateNote({
          title: args.title,
          content: noteText,
          folderId: folderObj?.id || 'folder_general',
          tags: Array.isArray(args.tags) ? args.tags : name === 'save_study_summary' ? ['study-summary', 'mimi'] : ['note'],
          sourceResourceIds: Array.isArray(args.sourceResourceIds) ? args.sourceResourceIds : [],
          isStudySummary: name === 'save_study_summary',
          opId: logicalOpId,
          conversationId: activeConvId || '',
        });
        if (noteRes?.activity) {
          recentActivities.unshift(noteRes.activity);
        }
        const created = noteRes?.createdNote;
        if (noteRes?.ok && created) {
          citedSourceMap.set(created.id, { id: created.id, title: created.title, resourceType: 'Note', extractionStatus: 'extracted' });
        }
        return {
          ok: Boolean(noteRes?.ok && noteRes?.verificationResults?.verified),
          activityId: noteRes?.activityId,
          noteId: created?.id,
          title: created?.title,
          folderName: created?.folderName,
          verificationResults: noteRes?.verificationResults,
          error: noteRes?.error || '',
        };
      }

      if (name === 'add_tags') {
        if (!uid) return { ok: false, error: 'Sign in with Google is required to add tags.' };
        const resObj = resources.find((r) => r.id === args.resourceId);
        if (!resObj) return { ok: false, error: `Resource "${args.resourceId}" not found.` };
        const tagRes = await onAddTags({
          resourceId: resObj.id,
          tags: Array.isArray(args.tags) ? args.tags : [],
          opId: logicalOpId,
          conversationId: activeConvId || '',
        });
        if (tagRes?.activity) recentActivities.unshift(tagRes.activity);
        const updatedRes = tagRes?.updatedResources?.[0];
        return {
          ok: Boolean(tagRes?.ok),
          activityId: tagRes?.activityId,
          resourceId: resObj.id,
          tags: updatedRes?.tags || [],
          verificationResults: tagRes?.verificationResults,
          error: tagRes?.error || '',
        };
      }

      if (name === 'toggle_favorite') {
        if (!uid) return { ok: false, error: 'Sign in with Google is required to update favorites.' };
        const resObj = resources.find((r) => r.id === args.resourceId);
        if (!resObj) return { ok: false, error: `Resource "${args.resourceId}" not found.` };
        const favRes = await onToggleFavorite({
          resourceId: resObj.id,
          isFavorite: Boolean(args.isFavorite),
          opId: logicalOpId,
          conversationId: activeConvId || '',
        });
        if (favRes?.activity) recentActivities.unshift(favRes.activity);
        return {
          ok: Boolean(favRes?.ok),
          activityId: favRes?.activityId,
          resourceId: resObj.id,
          isFavorite: Boolean(args.isFavorite),
          verificationResults: favRes?.verificationResults,
          error: favRes?.error || '',
        };
      }

      if (name === 'save_memory') {
        const content = String(args.content || '').trim();
        if (!content) return { ok: false, error: 'Empty memory content.' };
        if (!uid) {
          return { ok: false, error: 'Sign in with Google is required to save persistent memories.' };
        }
        const mem = {
          id: `mem_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          content,
          category: String(args.category || 'context').trim(),
          sourceConversationId: activeConvId || '',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        try {
          await saveMemoryRecord(uid, mem);
          memories.unshift(mem);
          renderMemoryList();
          return { ok: true, memoryId: mem.id, content: mem.content, verified: true };
        } catch (err) {
          memories = memories.filter((m) => m.id !== mem.id);
          renderMemoryList();
          return {
            ok: false,
            error: `Failed to persist memory to Firestore: ${err?.message || 'Write failed'}. Memory was not saved.`,
          };
        }
      }

      if (name === 'request_delete_confirmation') {
        if (!uid) return { ok: false, error: 'Sign in with Google is required for deletion confirmation.' };
        if (typeof onPrepareDeleteConfirmation !== 'function') {
          return { ok: false, error: 'Fail-closed: Confirmation system unavailable.' };
        }
        const conf = await onPrepareDeleteConfirmation({
          targetType: args.targetType,
          targetId: args.targetId,
          targetName: args.targetName,
          reason: args.reason || 'Requested via Mimi assistant',
          conversationId: activeConvId || '',
        });
        pendingConfirmations.push({
          id: conf.opId,
          opId: conf.opId,
          actionType: conf.actionType,
          targetType: conf.targetType,
          targetId: conf.targetId,
          targetName: conf.targetName,
          stateHash: conf.stateHash,
          expiresAt: conf.expiresAt,
          reason: conf.reason,
          resolved: false,
        });
        return {
          ok: true,
          awaitingUserConfirmation: true,
          operationId: conf.opId,
          message: `Durable confirmation card (${conf.opId}) presented to the user for deleting ${conf.targetType} "${conf.targetName}". Do not claim it has been deleted yet.`,
        };
      }

      return { ok: false, error: `Unsupported tool "${name}".` };
    } catch (err) {
      return { ok: false, error: err?.message || 'Tool execution failed.' };
    }
  }

  async function sendMessage(overrideText = null) {
    if (isSending) return;
    const input = document.getElementById('mimi-input');
    const text = (overrideText !== null ? overrideText : input?.value || '').trim();
    if (!text) return;

    if (!mimiStatus.configured) {
      onToast?.('Mimi requires GEMINI_API_KEY configured on the server (Settings > Secrets).', 'error');
      return;
    }

    if (!activeConvId) {
      await createNewConversation(text.slice(0, 42) + (text.length > 42 ? '...' : ''));
    }

    const uid = getUid();
    const userMsg = {
      id: `msg_${Date.now()}_u`,
      role: 'user',
      text,
      timestamp: Date.now(),
      attachedIds: [...attachedResourceIds],
    };
    activeMessages.push(userMsg);
    if (input && overrideText === null) input.value = '';

    const conv = conversations.find((c) => c.id === activeConvId);
    if (conv) {
      if (conv.messageCount === 0 && conv.title === 'New Chat with Mimi') {
        conv.title = text.slice(0, 42) + (text.length > 42 ? '...' : '');
      }
      conv.messageCount = activeMessages.length;
      conv.lastMessagePreview = text.slice(0, 80);
      conv.updatedAt = Date.now();
    }

    isSending = true;
    lastError = '';
    renderSidebar();
    renderMessages();

    if (uid) {
      saveConversationMessage(uid, activeConvId, userMsg).catch(() => {});
      if (conv) saveConversationMeta(uid, conv).catch(() => {});
    }

    try {
      const { retrievedContexts, attachedImages } = await buildGroundedContext(text);
      const citedSourceMap = new Map();
      for (const ctx of retrievedContexts) {
        if (ctx.extractionStatus === 'extracted') {
          citedSourceMap.set(ctx.id, {
            id: ctx.id,
            title: ctx.title,
            resourceType: ctx.resourceType,
            extractionStatus: ctx.extractionStatus,
          });
        }
      }

      const resourceCatalog = getResources().map((r) => ({
        id: r.id,
        title: r.title,
        resourceType: r.resourceType,
        folderName: r.folderName,
        tagsCsv: r.tagsCsv,
        isFavorite: r.isFavorite,
        storageProvider: inferStorageProvider(r),
        extractionStatus: r.extractionStatus || 'none',
        extractionError: r.extractionError || '',
      }));

      const folderCatalog = getFolders().map((f) => ({
        id: f.id,
        name: f.name,
        parentId: f.parentId,
        description: f.description,
      }));

      let payload = {
        message: text,
        history: activeMessages.slice(0, -1).map((m) => ({ role: m.role, text: m.text })),
        memories,
        folders: folderCatalog,
        resourceCatalog,
        retrievedContexts,
        attachedImages,
        recentActivities: recentActivities.slice(0, 5),
      };

      const pendingConfirmations = [];
      let finalReply = '';
      let loopCount = 0;

      while (loopCount < 5) {
        loopCount++;
        const chatEndpoint = apiUrl('/api/mimi/chat');
        if (!chatEndpoint) {
          throw new Error('No Node.js backend URL configured for Mimi AI on static GitHub Pages.');
        }

        const sendChat = async (forceRefresh = false) => {
          const idToken = await getFirebaseIdToken(forceRefresh);
          if (!idToken) {
            throw new Error('Sign in with Google first to send authenticated requests to Mimi.');
          }
          return await fetch(chatEndpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify(payload),
          });
        };

        let res = await sendChat(false);
        if (res.status === 401) {
          res = await sendChat(true);
        }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }

        if (data.status === 'tool_calls' && Array.isArray(data.toolCalls)) {
          const functionResponseParts = [];
          for (let tcIdx = 0; tcIdx < data.toolCalls.length; tcIdx++) {
            const tc = data.toolCalls[tcIdx];
            const turnScopeId = `${userMsg.id}_L${loopCount}_T${tcIdx}`;
            const toolResult = await executeMimiTool(tc, pendingConfirmations, citedSourceMap, turnScopeId);
            functionResponseParts.push({
              functionResponse: {
                id: tc.id,
                name: tc.name,
                response: toolResult,
              },
            });
          }

          const nextContents = [
            ...data.contentsSoFar,
            data.modelContent,
            { role: 'user', parts: functionResponseParts },
          ];
          payload = {
            memories,
            folders: getFolders(),
            resourceCatalog: getResources().map((r) => ({
              id: r.id,
              title: r.title,
              resourceType: r.resourceType,
              folderName: r.folderName,
              tagsCsv: r.tagsCsv,
              isFavorite: r.isFavorite,
              extractionStatus: r.extractionStatus || 'none',
            })),
            retrievedContexts,
            recentActivities: recentActivities.slice(0, 5),
            toolContinuation: { contents: nextContents },
          };
        } else {
          finalReply = data.text || '';
          break;
        }
      }

      const assistantMsg = {
        id: `msg_${Date.now()}_m`,
        role: 'assistant',
        text: finalReply || 'I processed your request.',
        timestamp: Date.now(),
        sources: Array.from(citedSourceMap.values()),
        pendingConfirmations,
      };
      activeMessages.push(assistantMsg);
      attachedResourceIds = [];
      renderAttachedChips();

      if (conv) {
        conv.messageCount = activeMessages.length;
        conv.lastMessagePreview = assistantMsg.text.slice(0, 80);
        conv.updatedAt = Date.now();
      }
      if (uid) {
        saveConversationMessage(uid, activeConvId, assistantMsg).catch(() => {});
        if (conv) saveConversationMeta(uid, conv).catch(() => {});
      }
    } catch (err) {
      lastError = err?.message || 'Could not reach Mimi AI.';
      onToast?.(lastError, 'error');
    } finally {
      isSending = false;
      renderSidebar();
      renderMessages();
    }
  }

  function renderStatusBanner() {
    const banner = document.getElementById('mimi-status-banner');
    const pill = document.getElementById('mimi-diag-pill');
    if (pill) {
      pill.textContent = mimiStatus.configured ? `GEMINI READY` : `SETUP NEEDED`;
      pill.className = `pixel-badge ${mimiStatus.configured ? 'badge-mint' : 'badge-danger'}`;
    }
    if (!banner) return;

    if (mimiStatus.configured) {
      banner.style.display = 'none';
      banner.innerHTML = '';
    } else {
      const itemsHtml = (mimiStatus.checklist || [])
        .map(
          (c) => `
          <div style="display:flex; gap:8px; align-items:flex-start; font-size:12px;">
            <span>${c.ok ? '✅' : '⚠️'}</span>
            <div><strong>${escapeHtml(c.label)}:</strong> ${escapeHtml(c.detail)}</div>
          </div>`
        )
        .join('');
      banner.style.display = 'block';
      banner.innerHTML = `
        <div style="font-family:var(--font-accent); font-size:10px; color:var(--danger); margin-bottom:6px;">MIMI GEMINI SETUP CHECKLIST</div>
        <div style="display:flex; flex-direction:column; gap:6px;">${itemsHtml}</div>
      `;
    }
  }

  function renderSidebar() {
    const listEl = document.getElementById('mimi-conv-list');
    if (!listEl) return;

    const q = convSearchQuery.toLowerCase().trim();
    const filtered = conversations.filter((c) => !q || (c.title || '').toLowerCase().includes(q));

    if (filtered.length === 0) {
      listEl.innerHTML = `<div style="font-size:12px; color:var(--ink-secondary); padding:10px;">No conversations yet. Start a new chat above.</div>`;
      return;
    }

    listEl.innerHTML = filtered
      .map(
        (c) => `
      <div class="mimi-conv-item ${c.id === activeConvId ? 'active' : ''}" data-conv-id="${escapeHtml(c.id)}">
        <div class="mimi-conv-main">
          <div class="mimi-conv-title">${escapeHtml(c.title || 'Untitled Chat')}</div>
          <div class="mimi-conv-meta">${new Date(c.updatedAt || c.createdAt).toLocaleDateString()} • ${c.messageCount || 0} msgs</div>
        </div>
        <div class="mimi-conv-actions">
          <button class="mini-icon-btn" title="Rename" data-rename-conv="${escapeHtml(c.id)}">✎</button>
          <button class="mini-icon-btn danger" title="Delete" data-del-conv="${escapeHtml(c.id)}">✕</button>
        </div>
      </div>
    `
      )
      .join('');

    listEl.querySelectorAll('.mimi-conv-item').forEach((el) => {
      el.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        selectConversation(el.dataset.convId);
      });
    });

    listEl.querySelectorAll('[data-rename-conv]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.renameConv;
        const conv = conversations.find((c) => c.id === id);
        if (!conv) return;
        const nextTitle = await onPromptInput?.('Rename Conversation', conv.title);
        if (nextTitle) {
          activeConvId = id;
          renameActiveConversation(nextTitle);
        }
      });
    });

    listEl.querySelectorAll('[data-del-conv]').forEach((btn) => {
      btn.addEventListener('click', () => {
        deleteConversation(btn.dataset.delConv);
      });
    });
  }

  function renderAttachedChips() {
    const el = document.getElementById('mimi-attached-chips');
    if (!el) return;
    if (attachedResourceIds.length === 0) {
      el.innerHTML = '';
      return;
    }
    const resources = getResources();
    el.innerHTML = attachedResourceIds
      .map((id) => {
        const r = resources.find((item) => item.id === id);
        if (!r) return '';
        return `<span class="pixel-chip active" style="display:inline-flex; align-items:center; gap:6px;">
          📎 ${escapeHtml(r.title)}
          <button type="button" data-detach="${escapeHtml(id)}" style="background:none;border:none;cursor:pointer;font-weight:bold;">✕</button>
        </span>`;
      })
      .join('');

    el.querySelectorAll('[data-detach]').forEach((btn) => {
      btn.addEventListener('click', () => detachResource(btn.dataset.detach));
    });
  }

  function renderMessages() {
    const container = document.getElementById('chat-messages-container');
    if (!container) return;

    const uid = getUid();
    const conv = conversations.find((c) => c.id === activeConvId);
    const titleEl = document.getElementById('mimi-active-conv-title');
    if (titleEl) {
      titleEl.textContent = conv ? conv.title : 'MIMI AI • RESOURCE COMPANION';
    }

    if (activeMessages.length === 0) {
      container.innerHTML = `
        <div class="chat-bubble mimi">
          <div class="chat-meta">MIMI AI • READY</div>
          <div>${
            uid
              ? 'Hey! Ask me to search your library, summarize uploaded PDFs/DOCX/slides, organize files into folders, or save study notes. Everything I cite comes directly from your real Diary75 resources.'
              : 'Sign in with Google to sync your Diary75 library, persistent memories, and conversation threads across devices.'
          }</div>
        </div>
      `;
    } else {
      container.innerHTML = activeMessages
        .map((m) => {
          const timeStr = new Date(m.timestamp || Date.now()).toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
          });
          const sourcesHtml =
            Array.isArray(m.sources) && m.sources.length > 0
              ? `<div class="chat-sources">
                  <span class="sources-label">SOURCES USED:</span>
                  ${m.sources
                    .map(
                      (s) =>
                        `<button class="source-pill" data-open-source="${escapeHtml(s.id)}">📄 ${escapeHtml(s.title)}</button>`
                    )
                    .join('')}
                </div>`
              : '';

          const confirmHtml =
            Array.isArray(m.pendingConfirmations) && m.pendingConfirmations.length > 0
              ? m.pendingConfirmations
                  .map((pc) => {
                    const now = Date.now();
                    const isExpired = !pc.resolved && pc.expiresAt && now > Number(pc.expiresAt);
                    if (isExpired) {
                      pc.resolved = true;
                      pc.resolutionText = 'Confirmation expired. Request the operation again if still needed.';
                    }
                    return `
                <div class="confirm-action-card" data-confirm-card="${escapeHtml(pc.id)}">
                  <div><strong>Confirm Deletion:</strong> ${escapeHtml(pc.targetType)} "${escapeHtml(pc.targetName)}"</div>
                  <div style="font-size:11px; color:var(--ink-secondary);">${escapeHtml(pc.reason)}</div>
                  ${
                    pc.resolved
                      ? `<div style="font-size:11px; margin-top:4px;"><em>${escapeHtml(pc.resolutionText || 'Resolved')}</em></div>`
                      : `<div style="display:flex; gap:8px; margin-top:6px;">
                          <button class="pixel-btn" style="color:var(--danger); border-color:var(--danger);" data-confirm-yes="${escapeHtml(pc.id)}">CONFIRM DELETE</button>
                          <button class="pixel-btn" data-confirm-no="${escapeHtml(pc.id)}">CANCEL</button>
                        </div>`
                  }
                </div>`;
                  })
                  .join('')
              : '';

          return `
            <div class="chat-bubble ${m.role === 'user' ? 'user' : 'mimi'}">
              <div class="chat-meta">${m.role === 'user' ? 'YOU' : 'MIMI AI'} • ${timeStr}</div>
              <div class="chat-text">${renderSafeMarkdown(m.text)}</div>
              ${sourcesHtml}
              ${confirmHtml}
            </div>
          `;
        })
        .join('');
    }

    if (isSending) {
      container.innerHTML += `
        <div class="chat-bubble mimi" id="mimi-loading-bubble">
          <div class="chat-meta">MIMI AI</div>
          <div>Searching your Diary75 library and composing a grounded answer...</div>
        </div>
      `;
    }

    if (lastError) {
      container.innerHTML += `
        <div class="preview-notice" style="border-color:var(--danger); color:var(--danger);">
          <strong>Mimi Error:</strong> ${escapeHtml(lastError)}
        </div>
      `;
    }

    container.querySelectorAll('[data-open-source]').forEach((btn) => {
      btn.addEventListener('click', () => onOpenPreviewById?.(btn.dataset.openSource));
    });

    container.querySelectorAll('[data-confirm-yes]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const cid = btn.dataset.confirmYes;
        const msg = activeMessages.find((m) => m.pendingConfirmations?.some((p) => p.id === cid));
        const pc = msg?.pendingConfirmations?.find((p) => p.id === cid);
        if (!pc || pc.resolved) return;
        const now = Date.now();
        if (pc.expiresAt && now > Number(pc.expiresAt)) {
          pc.resolved = true;
          pc.resolutionText = 'Confirmation expired. Request the operation again if still needed.';
          onToast?.(pc.resolutionText, 'error');
          const currentUid = getUid();
          if (currentUid && activeConvId && msg?.id) {
            await saveConversationMessage(currentUid, activeConvId, msg).catch(() => {});
          }
          renderMessages();
          return;
        }
        try {
          const delArg = {
            targetId: pc.targetId,
            opId: pc.opId || pc.id,
            conversationId: activeConvId || '',
          };
          const delRes =
            pc.targetType === 'folder'
              ? await onDeleteFolderConfirmed(delArg)
              : await onDeleteResourceConfirmed(delArg);
          pc.resolved = true;
          if (delRes && delRes.ok === false) {
            pc.resolutionText = `Delete failed: ${delRes.error || 'Verification failed'}`;
            onToast?.(pc.resolutionText, 'error');
          } else {
            pc.resolutionText = `Deleted ${pc.targetType} "${pc.targetName}" (verified).`;
            onToast?.(pc.resolutionText, 'success');
          }
        } catch (err) {
          pc.resolved = true;
          const isExpired = err?.code === 'CONFIRMATION_EXPIRED' || err?.confirmationResult?.expired || String(err?.message || '').toLowerCase().includes('expired');
          pc.resolutionText = isExpired
            ? 'Confirmation expired. Request the operation again if still needed.'
            : `Delete failed: ${err?.message || 'Error'}`;
          onToast?.(pc.resolutionText, 'error');
        }
        const currentUid = getUid();
        if (currentUid && activeConvId && msg?.id) {
          await saveConversationMessage(currentUid, activeConvId, msg).catch(() => {});
        }
        renderMessages();
      });
    });

    container.querySelectorAll('[data-confirm-no]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const cid = btn.dataset.confirmNo;
        const msg = activeMessages.find((m) => m.pendingConfirmations?.some((p) => p.id === cid));
        const pc = msg?.pendingConfirmations?.find((p) => p.id === cid);
        if (!pc || pc.resolved) return;
        if (typeof onCancelDeleteConfirmation === 'function' && (pc.opId || pc.id)) {
          await onCancelDeleteConfirmation({ opId: pc.opId || pc.id }).catch(() => {});
        }
        pc.resolved = true;
        pc.resolutionText = 'Deletion cancelled by user.';
        const currentUid = getUid();
        if (currentUid && activeConvId && msg?.id) {
          await saveConversationMessage(currentUid, activeConvId, msg).catch(() => {});
        }
        renderMessages();
      });
    });

    container.scrollTop = container.scrollHeight;
  }

  function renderMemoryList() {
    const el = document.getElementById('mimi-memory-list');
    if (!el) return;
    if (memories.length === 0) {
      el.innerHTML = `<div style="font-size:12px; color:var(--ink-secondary); padding:10px;">No saved memories yet. Mimi saves helpful study/project preferences when appropriate, or you can add one below.</div>`;
      return;
    }
    el.innerHTML = memories
      .map(
        (m) => `
      <div class="memory-item">
        <div style="flex:1;">
          <span class="pixel-badge" style="font-size:9px; margin-bottom:4px;">${escapeHtml(m.category || 'context')}</span>
          <div style="font-size:13px;">${escapeHtml(m.content)}</div>
        </div>
        <div style="display:flex; gap:4px;">
          <button class="pixel-btn" style="padding:3px 7px; font-size:10px;" data-edit-mem="${escapeHtml(m.id)}">EDIT</button>
          <button class="pixel-btn" style="padding:3px 7px; font-size:10px; color:var(--danger); border-color:var(--danger);" data-del-mem="${escapeHtml(m.id)}">DEL</button>
        </div>
      </div>
    `
      )
      .join('');

    el.querySelectorAll('[data-edit-mem]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const mem = memories.find((m) => m.id === btn.dataset.editMem);
        if (!mem) return;
        const updatedText = await onPromptInput?.('Edit Persistent Memory', mem.content);
        if (updatedText && updatedText.trim()) {
          const prev = mem.content;
          mem.content = updatedText.trim();
          mem.updatedAt = Date.now();
          const uid = getUid();
          if (uid) {
            try {
              await saveMemoryRecord(uid, mem);
              renderMemoryList();
              onToast?.('Memory updated.', 'success');
            } catch (err) {
              mem.content = prev;
              onToast?.(`Could not update memory: ${err?.message || 'Error'}`, 'error');
            }
          }
        }
      });
    });

    el.querySelectorAll('[data-del-mem]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.delMem;
        memories = memories.filter((m) => m.id !== id);
        const uid = getUid();
        if (uid) await deleteMemoryRecord(uid, id).catch(() => {});
        renderMemoryList();
      });
    });
  }

  function bindUiEvents() {
    document.getElementById('mimi-send-btn')?.addEventListener('click', () => sendMessage());
    document.getElementById('mimi-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    });
    document.getElementById('mimi-new-chat-btn')?.addEventListener('click', () => createNewConversation());
    document.getElementById('mimi-clear-chat-btn')?.addEventListener('click', () => clearActiveHistory());
    document.getElementById('mimi-conv-search')?.addEventListener('input', (e) => {
      convSearchQuery = e.target.value;
      renderSidebar();
    });
    document.getElementById('mimi-add-memory-btn')?.addEventListener('click', async () => {
      const inp = document.getElementById('mimi-new-memory-input');
      const cat = document.getElementById('mimi-new-memory-cat')?.value || 'preference';
      const val = inp?.value.trim();
      if (!val) return;
      const uid = getUid();
      if (!uid) {
        onToast?.('Sign in with Google first to save memories.', 'error');
        return;
      }
      const mem = {
        id: `mem_${Date.now()}`,
        content: val,
        category: cat,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      try {
        await saveMemoryRecord(uid, mem);
        memories.unshift(mem);
        if (inp) inp.value = '';
        renderMemoryList();
        onToast?.('Memory saved and verified.', 'success');
      } catch (err) {
        onToast?.(`Could not save memory: ${err?.message || 'Write failed'}`, 'error');
      }
    });
    document.querySelectorAll('[data-mimi-prompt]').forEach((btn) => {
      btn.addEventListener('click', () => sendMessage(btn.dataset.mimiPrompt));
    });
  }

  return {
    checkServerStatus,
    loadUserMimiState,
    sendMessage,
    attachResource,
    bindUiEvents,
    renderMemoryList,
    getStatus: () => mimiStatus,
    getActiveConvId: () => activeConvId,
    getRecentActivities: () => recentActivities,
  };
}
