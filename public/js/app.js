import {
  initFirebase,
  subscribeAuth,
  signInWithGoogle,
  signOutUser,
  subscribeDiaryVault,
  commitVaultDelta,
  upsertResourceRecord,
  deleteResourceRecord,
  deleteStorageFile,
  saveExtractedContent,
  isWebDownloadUrl,
  isAndroidLocalUri,
  diagnostics,
  inferStorageProvider,
  hasCloudBinary,
  isResourceUploadFailedOrMissingBinary,
  saveActivityRecord,
  getActivityRecord,
  listActivityHistory,
  fetchAuthoritativeVault,
  fetchAuthoritativeResourceRecord,
  fetchAuthoritativeSearchIndexRecord,
  reserveOperationTransaction,
  updateActivityJournalStepTransaction,
  upsertSearchIndexRecord,
  deleteSearchIndexRecord,
  saveConfirmationRecord,
  cancelConfirmationRecord,
  consumeConfirmationTransaction,
  getConfirmationRecord,
} from './firebase-client.js';
import {
  executeManagedOperation,
  executeSafeOrganization,
  revertOrganizationActivity,
  recoverInterruptedOperations,
  buildOrganizationPlan,
  generateSecureOperationId,
  computeCanonicalStateHash,
  normalizeOperationActionType,
} from './mimi-organization.js';
import {
  connectGoogleDrive,
  disconnectGoogleDrive,
  initDriveAuth,
  verifyDriveConnection,
  shouldAttemptSilentRestore,
  setDriveAccountHint,
  clearDriveAccountHint,
  subscribeDriveAuth,
  ensureDiary75RootFolder,
  ensureDriveFolderForLogicalFolder,
  getDriveItemMetadata,
  renameDriveItem,
  moveDriveItem,
  deleteDriveItem,
  hasValidDriveToken,
  setCachedRootFolderId,
  setCustomDriveClientId,
  getCustomDriveClientId,
  getDriveDiagnostics,
  resolveDriveClientId,
  DEFAULT_DRIVE_CLIENT_ID,
  DriveAuthExpiredError,
} from './drive-client.js';
import {
  STARTER_FOLDER_TEMPLATES,
  FOLDER_ICON_CHOICES,
  createDefaultBaseFolders,
  ensureFolderIntegrity,
  getFolderPath,
  getDescendantFolderIds,
  isDescendantOrSelf,
  applyStarterTemplates,
} from './folder-tree.js';
import { UploadQueueManager, formatBytes } from './upload-manager.js';
import { createPreviewController } from './preview-modal.js';
import { createMimiController } from './mimi-ui.js';
import { getBackendBaseUrl, setBackendBaseUrl, isGitHubPages } from './runtime-config.js';

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Application State
let currentUser = null;
let resources = [];
let folders = createDefaultBaseFolders();
const extractedCache = new Map();

let activeViewMode = 'all'; // all | favorites | recent | modified | folder | mimi
let activeFolderId = null;
let expandedFolderIds = new Set(['folder_general']);
let activeFilterType = 'all';
let sortField = 'createdAt'; // createdAt | updatedAt | title | resourceType | sizeBytes
let sortDir = 'desc';
let folderSearchQuery = '';
let folderSortMode = 'name'; // name | createdAt
let searchQuery = '';
let selectedResourceIds = new Set();
let visiblePageLimit = 50;
let vaultLoadedOnce = false;
let cloudSaveTimer = null;
let driveRootFolderId = '';
let driveBannerDismissed = false;
let failedBannerDismissed = false;
let pendingSingleRepairResourceId = null;

const pendingVaultDeltas = {
  upsertResources: new Map(),
  deleteResourceIds: new Set(),
  upsertFolders: new Map(),
  deleteFolderIds: new Set(),
  driveRootFolderId: '',
  deleteRequestedAt: 0,
};

function clearPendingVaultDeltas() {
  if (cloudSaveTimer) {
    clearTimeout(cloudSaveTimer);
    cloudSaveTimer = null;
  }
  pendingVaultDeltas.upsertResources.clear();
  pendingVaultDeltas.deleteResourceIds.clear();
  pendingVaultDeltas.upsertFolders.clear();
  pendingVaultDeltas.deleteFolderIds.clear();
  pendingVaultDeltas.driveRootFolderId = '';
  pendingVaultDeltas.deleteRequestedAt = 0;
}

function queueVaultDeltas(deltaOps = {}) {
  if (Array.isArray(deltaOps.upsertResources)) {
    for (const r of deltaOps.upsertResources) {
      if (!r?.id) continue;
      pendingVaultDeltas.deleteResourceIds.delete(r.id);
      pendingVaultDeltas.upsertResources.set(r.id, r);
    }
  }
  if (Array.isArray(deltaOps.deleteResourceIds)) {
    const reqTs = Number(deltaOps.deleteRequestedAt) || Date.now();
    pendingVaultDeltas.deleteRequestedAt = Math.max(pendingVaultDeltas.deleteRequestedAt, reqTs);
    for (const id of deltaOps.deleteResourceIds) {
      if (!id) continue;
      pendingVaultDeltas.upsertResources.delete(id);
      pendingVaultDeltas.deleteResourceIds.add(id);
    }
  }
  if (Array.isArray(deltaOps.upsertFolders)) {
    for (const f of deltaOps.upsertFolders) {
      if (!f?.id) continue;
      pendingVaultDeltas.deleteFolderIds.delete(f.id);
      pendingVaultDeltas.upsertFolders.set(f.id, f);
    }
  }
  if (Array.isArray(deltaOps.deleteFolderIds)) {
    const reqTs = Number(deltaOps.deleteRequestedAt) || Date.now();
    pendingVaultDeltas.deleteRequestedAt = Math.max(pendingVaultDeltas.deleteRequestedAt, reqTs);
    for (const fId of deltaOps.deleteFolderIds) {
      if (!fId || fId === 'folder_general') continue;
      pendingVaultDeltas.upsertFolders.delete(fId);
      pendingVaultDeltas.deleteFolderIds.add(fId);
    }
  }
  if (deltaOps.driveRootFolderId) {
    pendingVaultDeltas.driveRootFolderId = deltaOps.driveRootFolderId;
  }
}

function drainVaultDeltas() {
  const payload = {
    upsertResources: Array.from(pendingVaultDeltas.upsertResources.values()),
    deleteResourceIds: Array.from(pendingVaultDeltas.deleteResourceIds),
    upsertFolders: Array.from(pendingVaultDeltas.upsertFolders.values()),
    deleteFolderIds: Array.from(pendingVaultDeltas.deleteFolderIds),
    driveRootFolderId: pendingVaultDeltas.driveRootFolderId || driveRootFolderId || '',
    deleteRequestedAt: pendingVaultDeltas.deleteRequestedAt,
  };
  pendingVaultDeltas.upsertResources.clear();
  pendingVaultDeltas.deleteResourceIds.clear();
  pendingVaultDeltas.upsertFolders.clear();
  pendingVaultDeltas.deleteFolderIds.clear();
  pendingVaultDeltas.driveRootFolderId = '';
  pendingVaultDeltas.deleteRequestedAt = 0;
  return payload;
}

// Toast Helper
function showToast(message, type = 'info') {
  const stack = document.getElementById('toast-stack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = `toast-item ${type}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4500);
}

// Custom Non-Blocking Prompt & Confirm Dialogs (no window.alert/confirm/prompt)
function openPromptDialog(title, defaultValue = '') {
  return new Promise((resolve) => {
    const modal = document.getElementById('dialog-modal');
    const titleEl = document.getElementById('dialog-modal-title');
    const msgEl = document.getElementById('dialog-modal-message');
    const inputEl = document.getElementById('dialog-modal-input');
    const confirmBtn = document.getElementById('dialog-confirm-btn');
    const cancelBtn = document.getElementById('dialog-cancel-btn');

    titleEl.textContent = title;
    msgEl.style.display = 'none';
    inputEl.style.display = 'block';
    inputEl.value = defaultValue;
    modal.style.display = 'flex';
    inputEl.focus();

    const cleanup = (val) => {
      modal.style.display = 'none';
      confirmBtn.onclick = null;
      cancelBtn.onclick = null;
      resolve(val);
    };
    confirmBtn.onclick = () => cleanup(inputEl.value.trim() || null);
    cancelBtn.onclick = () => cleanup(null);
  });
}

function openConfirmDialog(title, message) {
  return new Promise((resolve) => {
    const modal = document.getElementById('dialog-modal');
    const titleEl = document.getElementById('dialog-modal-title');
    const msgEl = document.getElementById('dialog-modal-message');
    const inputEl = document.getElementById('dialog-modal-input');
    const confirmBtn = document.getElementById('dialog-confirm-btn');
    const cancelBtn = document.getElementById('dialog-cancel-btn');

    titleEl.textContent = title;
    msgEl.textContent = message;
    msgEl.style.display = 'block';
    inputEl.style.display = 'none';
    modal.style.display = 'flex';

    const cleanup = (val) => {
      modal.style.display = 'none';
      confirmBtn.onclick = null;
      cancelBtn.onclick = null;
      resolve(val);
    };
    confirmBtn.onclick = () => cleanup(true);
    cancelBtn.onclick = () => cleanup(false);
  });
}

function getActiveFolderObject() {
  if (activeFolderId) {
    const found = folders.find((f) => f.id === activeFolderId);
    if (found) return found;
  }
  return folders.find((f) => f.id === 'folder_general') || folders[0];
}

function scheduleVaultSync(deltaOps = {}) {
  if (!currentUser) return;
  queueVaultDeltas(deltaOps);
  if (!vaultLoadedOnce) return;
  const syncUid = currentUser.uid;
  if (cloudSaveTimer) clearTimeout(cloudSaveTimer);
  cloudSaveTimer = setTimeout(async () => {
    cloudSaveTimer = null;
    if (!currentUser || currentUser.uid !== syncUid || !vaultLoadedOnce) return;
    const batch = drainVaultDeltas();
    try {
      await commitVaultDelta(syncUid, batch);
      renderSyncBadge();
    } catch (err) {
      queueVaultDeltas(batch);
      showToast(`Cloud sync failed: ${err?.message || 'Unknown error'}`, 'error');
      renderSyncBadge();
    }
  }, 250);
}

async function flushVaultSyncNow(deltaOps = {}) {
  if (!currentUser) return;
  queueVaultDeltas(deltaOps);
  if (!vaultLoadedOnce) return;
  if (cloudSaveTimer) {
    clearTimeout(cloudSaveTimer);
    cloudSaveTimer = null;
  }
  const syncUid = currentUser.uid;
  const batch = drainVaultDeltas();
  try {
    await commitVaultDelta(syncUid, batch);
    renderSyncBadge();
  } catch (err) {
    queueVaultDeltas(batch);
    throw err;
  }
}

async function ensureDriveReadyAndRoot() {
  const resolvedRootId = await ensureDiary75RootFolder(driveRootFolderId);
  if (resolvedRootId && resolvedRootId !== driveRootFolderId) {
    driveRootFolderId = resolvedRootId;
    setCachedRootFolderId(resolvedRootId);
    if (currentUser && vaultLoadedOnce) {
      await flushVaultSyncNow({ driveRootFolderId: resolvedRootId }).catch(() => {});
    }
  }
  return driveRootFolderId;
}

async function ensureDriveFolderReady(folderObj, folderPool = folders) {
  const rootId = await ensureDriveReadyAndRoot();
  const prevId = folderObj.driveFolderId || '';
  const driveId = await ensureDriveFolderForLogicalFolder(folderObj, folderPool, rootId);
  if (driveId && driveId !== prevId && currentUser && vaultLoadedOnce) {
    await flushVaultSyncNow({ upsertFolders: [folderObj], driveRootFolderId: rootId }).catch(() => {});
  }
  return driveId;
}

async function handleConnectOrReconnectDrive({ silentSuccess = false } = {}) {
  try {
    await connectGoogleDrive({
      loginHint: currentUser?.email || '',
    });
    driveBannerDismissed = false;
    await ensureDriveReadyAndRoot();
    uploadManager.retryAuthPaused();
    renderDriveUi(getDriveDiagnostics());
    if (!silentSuccess) {
      showToast('Google Drive connected! Diary75 Library root folder ready.', 'success');
    }
    return true;
  } catch (err) {
    showToast(err?.message || 'Google Drive authorization failed.', 'error');
    renderDriveUi(getDriveDiagnostics());
    return false;
  }
}

function triggerSingleRepairPicker(resource) {
  if (!resource?.id) return;
  pendingSingleRepairResourceId = resource.id;
  const input = document.getElementById('single-repair-input');
  if (input) {
    input.value = '';
    input.click();
  }
}

function renderFailedRecoveryBanner() {
  const banner = document.getElementById('failed-recovery-banner');
  const textEl = document.getElementById('failed-recovery-text');
  if (!banner || !textEl) return;

  const failedList = resources.filter((r) => isResourceUploadFailedOrMissingBinary(r));
  if (failedList.length === 0 || failedBannerDismissed) {
    banner.style.display = 'none';
    return;
  }

  banner.style.display = 'flex';
  textEl.innerHTML = `<strong>${failedList.length} Failed / Incomplete Upload Record(s) Preserved:</strong> Existing metadata is intact and safe. Select the matching local file(s) to re-upload directly into Google Drive without deleting or duplicating records.`;
}

// Controllers
const previewCtrl = createPreviewController({
  getUid: () => currentUser?.uid || null,
  getFolders: () => folders,
  extractedCache,
  onReconnectDrive: () => handleConnectOrReconnectDrive(),
  onRepairUploadToDrive: (r) => triggerSingleRepairPicker(r),
  onSaveResource: async (updated) => {
    const existing = resources.find((r) => r.id === updated.id);
    if (
      existing &&
      updated.folderId !== existing.folderId &&
      updated.driveFileId &&
      hasValidDriveToken()
    ) {
      const targetFolder = folders.find((f) => f.id === updated.folderId);
      if (targetFolder) {
        try {
          const targetDriveFolderId = await ensureDriveFolderReady(targetFolder);
          await moveDriveItem(updated.driveFileId, targetDriveFolderId, existing.driveFolderId || '');
          updated.driveFolderId = targetDriveFolderId;
        } catch (err) {
          showToast(`Saved in Firestore, but Drive folder move notice: ${err?.message || 'error'}`, 'info');
        }
      }
    }
    const idx = resources.findIndex((r) => r.id === updated.id);
    if (idx !== -1) resources[idx] = updated;
    else resources.unshift(updated);
    if (currentUser) {
      await upsertResourceRecord(currentUser.uid, updated);
      await flushVaultSyncNow({ upsertResources: [updated] });
    }
    renderAll();
  },
  onAskMimiAboutResource: (resource) => {
    mimiCtrl.attachResource(resource.id);
    switchView('mimi');
    document.getElementById('mimi-input')?.focus();
  },
  onToast: showToast,
});

const uploadManager = new UploadQueueManager({
  getUid: () => currentUser?.uid || null,
  getFolder: () => getActiveFolderObject(),
  getExistingResources: () => resources,
  ensureDriveFolderReady: (folderObj) => ensureDriveFolderReady(folderObj),
  onDriveAuthRequired: () => {
    driveBannerDismissed = false;
    renderDriveUi(getDriveDiagnostics());
  },
  onItemComplete: async (newRes, extractedText) => {
    if (extractedText) {
      extractedCache.set(newRes.id, {
        resourceId: newRes.id,
        extractionStatus: newRes.extractionStatus,
        extractedText,
        updatedAt: Date.now(),
      });
    }
    const existingIdx = resources.findIndex((r) => r.id === newRes.id);
    if (existingIdx !== -1) resources[existingIdx] = newRes;
    else resources.unshift(newRes);
    await flushVaultSyncNow({ upsertResources: [newRes] });
    renderAll();
  },
  onQueueChange: (items, summary) => renderUploadQueue(items, summary),
});

function getManagedControllerDeps() {
  return {
    uid: currentUser?.uid || null,
    getAuthoritativeVault: fetchAuthoritativeVault,
    commitVaultDelta,
    saveActivityRecord,
    getActivityRecord,
    getConfirmationRecord,
    reserveOperation: reserveOperationTransaction,
    updateJournal: updateActivityJournalStepTransaction,
    upsertResourceRecord,
    deleteResourceRecord,
    deleteStorageFile,
    saveExtractedContent,
    upsertSearchIndexRecord,
    deleteSearchIndexRecord,
    fetchResourceRecord: fetchAuthoritativeResourceRecord,
    fetchSearchIndexRecord: fetchAuthoritativeSearchIndexRecord,
    ensureDriveFolder: async (folderObj, folderPool = folders) => {
      if (!hasValidDriveToken()) return '';
      return await ensureDriveFolderReady(folderObj, folderPool);
    },
    moveDriveFile: async (driveFileId, targetFolderId, previousFolderId, context = {}) => {
      if (!hasValidDriveToken()) {
        return { skipped: true, reason: 'DRIVE_DISCONNECTED' };
      }
      const pool = Array.isArray(context.allFolders) && context.allFolders.length > 0 ? context.allFolders : folders;
      const targetFolder = pool.find((f) => f.id === targetFolderId) || folders.find((f) => f.id === targetFolderId);
      if (!targetFolder) {
        throw new Error(`Target folder "${targetFolderId}" could not be resolved for Google Drive move.`);
      }
      const targetDriveFolderId = await ensureDriveFolderReady(targetFolder, pool);
      if (!targetDriveFolderId) {
        throw new Error(`Google Drive folder ID missing for "${targetFolder.name}" (${targetFolderId}).`);
      }
      const prevDriveFolderId =
        context.previousDriveFolderId ||
        (previousFolderId ? pool.find((f) => f.id === previousFolderId)?.driveFolderId || '' : '');
      const moveRes = await moveDriveItem(driveFileId, targetDriveFolderId, prevDriveFolderId);
      return {
        moved: true,
        driveFileId,
        targetDriveFolderId,
        parents: moveRes?.parents || [],
      };
    },
    deleteDriveItem: async (driveFileId) => {
      if (!hasValidDriveToken()) return;
      await deleteDriveItem(driveFileId);
    },
    verifyDriveItem: async (driveFileId) => {
      if (!hasValidDriveToken()) return null;
      return await getDriveItemMetadata(driveFileId);
    },
    driveTokenValid: hasValidDriveToken(),
    extractedCache,
  };
}

async function refreshFromAuthoritativeVault() {
  if (!currentUser) return;
  try {
    const refreshedVault = await fetchAuthoritativeVault(currentUser.uid);
    if (Array.isArray(refreshedVault.resources)) {
      resources = refreshedVault.resources;
    }
    if (Array.isArray(refreshedVault.folders)) {
      folders = ensureFolderIntegrity(refreshedVault.folders, resources);
    }
  } catch (err) {
    console.warn('Authoritative vault refresh notice:', err?.message || err);
  }
}

const mimiCtrl = createMimiController({
  getUid: () => currentUser?.uid || null,
  getResources: () => resources,
  getFolders: () => folders,
  extractedCache,
  onCreateFolder: async ({ name, parentId = null, parentFolderNameOrId = null, description = '', icon = '📁', opId = null, conversationId = '' }) => {
    const result = await executeManagedOperation({
      ...getManagedControllerDeps(),
      conversationId,
      operationType: 'create_folder',
      opId,
      params: { name, parentId, parentFolderNameOrId, description, icon },
      throwOnError: false,
    });
    if (!result.ok) {
      throw new Error(result.error || 'Folder creation failed.');
    }
    const created = result.createdFolder;
    if (created && !folders.find((f) => f.id === created.id)) {
      folders.push(created);
    }
    if (created?.parentId) expandedFolderIds.add(created.parentId);
    if (created?.id) expandedFolderIds.add(created.id);
    renderAll();
    return result;
  },
  onMoveResource: async (resourceId, targetFolderId, { opId = null, conversationId = '' } = {}) => {
    const result = await executeManagedOperation({
      ...getManagedControllerDeps(),
      conversationId,
      operationType: 'move_resource',
      opId,
      params: { resourceId, targetFolderIdOrName: targetFolderId },
      throwOnError: false,
    });
    if (!result.ok) {
      throw new Error(result.error || 'Move operation failed verification.');
    }
    if (Array.isArray(result.updatedResources)) {
      for (const ur of result.updatedResources) {
        const idx = resources.findIndex((r) => r.id === ur.id);
        if (idx !== -1) resources[idx] = ur;
        else resources.unshift(ur);
        if (ur.folderId) expandedFolderIds.add(ur.folderId);
      }
    }
    renderAll();
    return result;
  },
  onOrganizeResources: async (plan, convId = '', opId = null) => {
    if (!currentUser) throw new Error('Sign in with Google to organize resources.');
    const result = await executeSafeOrganization({
      ...getManagedControllerDeps(),
      conversationId: convId || mimiCtrl?.getActiveConvId?.() || '',
      opId,
      plan,
    });

    if (result.ok) {
      if (Array.isArray(result.executedFolders) && result.executedFolders.length > 0) {
        for (const ef of result.executedFolders) {
          if (!folders.find((f) => f.id === ef.id)) {
            folders.push(ef);
          }
          expandedFolderIds.add(ef.id);
          if (ef.parentId) expandedFolderIds.add(ef.parentId);
        }
      }
      if (Array.isArray(result.updatedResources) && result.updatedResources.length > 0) {
        for (const ur of result.updatedResources) {
          const idx = resources.findIndex((r) => r.id === ur.id);
          if (idx !== -1) resources[idx] = ur;
          else resources.unshift(ur);
          if (ur.folderId) expandedFolderIds.add(ur.folderId);
        }
      }
      renderAll();
      showToast(
        `Organized ${result.executedMoves?.length || 0} resource(s) into ${result.executedFolders?.length || 0} folder(s) safely!`,
        'success'
      );
    } else {
      await refreshFromAuthoritativeVault();
      renderAll();
      if (result.successfulOperations?.length > 0) {
        showToast(
          `Partial organization: ${result.successfulOperations.length} succeeded, but issues occurred: ${result.error || 'check activity log'}`,
          'info'
        );
      } else {
        showToast(`Organization aborted: ${result.error || 'Validation failed'}`, 'error');
      }
    }
    return result;
  },
  onUndoOrganization: async (activityId, convId = '', opId = null) => {
    if (!currentUser) throw new Error('Sign in with Google to undo an activity.');
    const result = await revertOrganizationActivity({
      ...getManagedControllerDeps(),
      conversationId: convId || mimiCtrl?.getActiveConvId?.() || '',
      opId,
      activityId,
      throwOnError: false,
    });
    if (result.ok) {
      await refreshFromAuthoritativeVault();
      renderAll();
      showToast(`Reverted ${result.revertedCount} resource(s).`, 'info');
    }
    return result;
  },
  onCreateNote: async ({ title, content, folderId = 'folder_general', tags = [], sourceResourceIds = [], isStudySummary = false, opId = null, conversationId = '' }) => {
    const operationType = isStudySummary ? 'save_study_summary' : 'create_note';
    const result = await executeManagedOperation({
      ...getManagedControllerDeps(),
      conversationId,
      operationType,
      opId,
      params: { title, content, summaryContent: content, folderId, tags, sourceResourceIds },
      throwOnError: false,
    });
    if (!result.ok) {
      throw new Error(result.error || 'Could not save note cleanly.');
    }
    const note = result.createdNote;
    if (note) {
      extractedCache.set(note.id, {
        resourceId: note.id,
        extractionStatus: 'extracted',
        extractedText: content || '',
        updatedAt: note.updatedAt || Date.now(),
      });
      const idx = resources.findIndex((r) => r.id === note.id);
      if (idx === -1) resources.unshift(note);
      else resources[idx] = note;
    }
    renderAll();
    return result;
  },
  onAddTags: async ({ resourceId, tags = [], opId = null, conversationId = '' }) => {
    const result = await executeManagedOperation({
      ...getManagedControllerDeps(),
      conversationId,
      operationType: 'add_tags',
      opId,
      params: { resourceId, tags },
      throwOnError: false,
    });
    if (!result.ok) {
      throw new Error(result.error || 'Could not add tags.');
    }
    if (Array.isArray(result.updatedResources)) {
      for (const ur of result.updatedResources) {
        const idx = resources.findIndex((r) => r.id === ur.id);
        if (idx !== -1) resources[idx] = ur;
      }
    }
    renderAll();
    return result;
  },
  onToggleFavorite: async ({ resourceId, isFavorite, opId = null, conversationId = '' }) => {
    const result = await executeManagedOperation({
      ...getManagedControllerDeps(),
      conversationId,
      operationType: 'toggle_favorite',
      opId,
      params: { resourceId, isFavorite },
      throwOnError: false,
    });
    if (!result.ok) {
      throw new Error(result.error || 'Could not update favorite status.');
    }
    if (Array.isArray(result.updatedResources)) {
      for (const ur of result.updatedResources) {
        const idx = resources.findIndex((r) => r.id === ur.id);
        if (idx !== -1) resources[idx] = ur;
      }
    }
    renderAll();
    return result;
  },
  onSaveResource: async (updated) => {
    const idx = resources.findIndex((r) => r.id === updated.id);
    if (idx !== -1) resources[idx] = updated;
    if (currentUser) {
      await upsertResourceRecord(currentUser.uid, updated);
      await flushVaultSyncNow({ upsertResources: [updated] });
    }
    renderAll();
  },
  onPrepareDeleteConfirmation: async ({ targetType, targetId, targetName = '', reason = '', conversationId = '' }) => {
    if (!currentUser) throw new Error('Sign in with Google required to delete items.');
    const cleanId = String(targetId || '').trim();
    if (!cleanId) throw new Error('Exact ID is required to prepare deletion.');
    const vault = await fetchAuthoritativeVault(currentUser.uid);
    const now = Date.now();
    const opId = generateSecureOperationId();

    let actionType = 'delete_resource';
    let affectedResourceIds = [];
    let targetFolderIds = [];
    let verifiedTargetName = targetName;

    if (targetType === 'folder') {
      actionType = 'delete_folder';
      if (cleanId === 'folder_general') throw new Error('The General root folder cannot be deleted.');
      const folderObj = (vault.folders || []).find((f) => f.id === cleanId);
      if (!folderObj) throw new Error(`Folder ID "${cleanId}" not found in authoritative library.`);
      verifiedTargetName = folderObj.name;
      const subtree = getDescendantFolderIds(vault.folders || [], cleanId);
      affectedResourceIds = (vault.resources || []).filter((r) => subtree.has(r.folderId)).map((r) => r.id);
      targetFolderIds = [cleanId];
    } else {
      actionType = 'delete_resource';
      const resObj = (vault.resources || []).find((r) => r.id === cleanId);
      if (!resObj) throw new Error(`Resource ID "${cleanId}" not found in authoritative library.`);
      verifiedTargetName = resObj.title;
      affectedResourceIds = [cleanId];
      targetFolderIds = [];
    }

    const stateHash = await computeCanonicalStateHash(
      actionType,
      affectedResourceIds,
      targetFolderIds,
      vault.resources || [],
      vault.folders || []
    );
    const expiresAt = now + 15 * 60 * 1000;
    await saveConfirmationRecord(currentUser.uid, {
      opId,
      actionType,
      affectedResourceIds,
      targetFolderIds,
      stateHash,
      createdAt: now,
      expiresAt,
    });
    await saveActivityRecord(currentUser.uid, {
      activityId: opId,
      operationId: opId,
      conversationId,
      operationType: actionType,
      payloadHash: stateHash,
      status: 'AWAITING_CONFIRMATION',
      lifecycleState: 'AWAITING_CONFIRMATION',
      timestamp: now,
      createdAt: now,
      updatedAt: now,
      summary: `Awaiting confirmation to delete ${targetType} "${verifiedTargetName}"`,
      affectedResourceIds,
      affectedFolderIds: targetFolderIds,
      targetResourceIds: affectedResourceIds,
      targetFolderIds,
      confirmationStatus: 'PENDING',
    }).catch(() => {});

    return {
      opId,
      actionType,
      targetType,
      targetId: cleanId,
      targetName: verifiedTargetName,
      affectedResourceIds,
      targetFolderIds,
      stateHash,
      expiresAt,
      reason: reason || 'Requested via Mimi assistant',
    };
  },
  onCancelDeleteConfirmation: async ({ opId }) => {
    if (!currentUser || !opId) return;
    await cancelConfirmationRecord(currentUser.uid, opId);
    const existing = await getActivityRecord(currentUser.uid, opId).catch(() => null);
    if (existing && existing.status === 'AWAITING_CONFIRMATION') {
      await saveActivityRecord(currentUser.uid, {
        ...existing,
        status: 'CANCELLED',
        lifecycleState: 'CANCELLED',
        confirmationStatus: 'CANCELLED',
        updatedAt: Date.now(),
      }).catch(() => {});
    }
  },
  onDeleteResourceConfirmed: async (arg) => {
    const resourceId = typeof arg === 'string' ? arg : arg?.targetId;
    const opId = typeof arg === 'object' ? arg?.opId : null;
    const conversationId = typeof arg === 'object' ? arg?.conversationId || '' : '';
    return await executeDeleteResources([resourceId], { opId, conversationId });
  },
  onDeleteFolderConfirmed: async (arg) => {
    const folderId = typeof arg === 'string' ? arg : arg?.targetId;
    const opId = typeof arg === 'object' ? arg?.opId : null;
    const conversationId = typeof arg === 'object' ? arg?.conversationId || '' : '';
    return await executeDeleteFolder(folderId, { opId, conversationId });
  },
  onRecoverInterruptedOperations: async () => {
    if (!currentUser) return { checked: 0, recovered: [], needsUserAction: [], items: [] };
    const report = await recoverInterruptedOperations({
      ...getManagedControllerDeps(),
      listActivityHistory,
    });
    if (report.recovered.length > 0) {
      await refreshFromAuthoritativeVault();
      renderAll();
      showToast(`Recovered ${report.recovered.length} interrupted operation(s) cleanly.`, 'info');
    }
    if (report.needsUserAction.length > 0) {
      showToast(`${report.needsUserAction.length} prior operation(s) need attention — check Activity History.`, 'info');
    }
    return report;
  },
  onOpenPreviewById: (resId) => {
    const r = resources.find((item) => item.id === resId);
    if (r) previewCtrl.openPreview(r);
    else showToast('Resource no longer exists in library.', 'error');
  },
  onPromptInput: openPromptDialog,
  onToast: showToast,
});

// Delete Execution through Universal Controller + Atomic Confirmation Transaction
async function executeDeleteResources(ids, { opId = null, conversationId = '' } = {}) {
  if (!currentUser) throw new Error('Sign in with Google required to delete resources.');
  const cleanIds = [...new Set((ids || []).map((id) => String(id || '').trim()).filter(Boolean))];
  if (cleanIds.length === 0) throw new Error('No resource IDs provided for deletion.');

  let effectiveOpId = opId;
  if (!effectiveOpId) {
    const vault = await fetchAuthoritativeVault(currentUser.uid);
    const stateHash = await computeCanonicalStateHash('delete_resource', cleanIds, [], vault.resources || [], vault.folders || []);
    effectiveOpId = generateSecureOperationId();
    const now = Date.now();
    await saveConfirmationRecord(currentUser.uid, {
      opId: effectiveOpId,
      actionType: 'delete_resource',
      affectedResourceIds: cleanIds,
      targetFolderIds: [],
      stateHash,
      createdAt: now,
      expiresAt: now + 5 * 60 * 1000,
    });
  }

  const result = await executeManagedOperation({
    ...getManagedControllerDeps(),
    conversationId,
    operationType: 'delete_resource',
    opId: effectiveOpId,
    params: { resourceIds: cleanIds },
    requireConfirmation: true,
    consumeConfirmation: consumeConfirmationTransaction,
    throwOnError: true,
  });

  for (const id of cleanIds) {
    selectedResourceIds.delete(id);
    extractedCache.delete(id);
  }
  await refreshFromAuthoritativeVault();
  if (result.skippedDriveDeletes > 0) {
    showToast(
      `Removed metadata from Diary75. ${result.skippedDriveDeletes} file(s) remain in Google Drive because Drive is disconnected.`,
      'info'
    );
  }
  renderAll();
  return result;
}

async function executeDeleteFolder(folderId, { opId = null, conversationId = '' } = {}) {
  if (!currentUser) throw new Error('Sign in with Google required to delete folders.');
  if (folderId === 'folder_general') {
    showToast('The General root folder cannot be deleted.', 'error');
    return { ok: false, error: 'The General root folder cannot be deleted.' };
  }

  let effectiveOpId = opId;
  if (!effectiveOpId) {
    const vault = await fetchAuthoritativeVault(currentUser.uid);
    const subtree = getDescendantFolderIds(vault.folders || [], folderId);
    const affectedResIds = (vault.resources || []).filter((r) => subtree.has(r.folderId)).map((r) => r.id);
    const stateHash = await computeCanonicalStateHash('delete_folder', affectedResIds, [folderId], vault.resources || [], vault.folders || []);
    effectiveOpId = generateSecureOperationId();
    const now = Date.now();
    await saveConfirmationRecord(currentUser.uid, {
      opId: effectiveOpId,
      actionType: 'delete_folder',
      affectedResourceIds: affectedResIds,
      targetFolderIds: [folderId],
      stateHash,
      createdAt: now,
      expiresAt: now + 5 * 60 * 1000,
    });
  }

  const result = await executeManagedOperation({
    ...getManagedControllerDeps(),
    conversationId,
    operationType: 'delete_folder',
    opId: effectiveOpId,
    params: { folderId },
    requireConfirmation: true,
    consumeConfirmation: consumeConfirmationTransaction,
    throwOnError: true,
  });

  await refreshFromAuthoritativeVault();
  if (!folders.find((f) => f.id === activeFolderId)) {
    activeFolderId = null;
    activeViewMode = 'all';
  }
  renderAll();
  showToast('Folder removed; contained resources were safely moved to General.', 'info');
  return result;
}

function renderDriveUi(driveDiag = getDriveDiagnostics()) {
  const badge = document.getElementById('drive-status-badge');
  const btn = document.getElementById('drive-auth-btn');
  const banner = document.getElementById('drive-auth-banner');
  const bannerText = document.getElementById('drive-auth-banner-text');

  if (badge) {
    if (driveDiag.connected) {
      badge.textContent = 'DRIVE: READY';
      badge.className = 'pixel-badge badge-mint';
    } else if (driveDiag.state === 'restoring') {
      badge.textContent = 'DRIVE: RESTORING...';
      badge.className = 'pixel-badge badge-lavender';
    } else if (driveDiag.state === 'reconnect_required') {
      badge.textContent = 'DRIVE: RECONNECT';
      badge.className = 'pixel-badge badge-danger';
    } else if (driveDiag.state === 'expired') {
      badge.textContent = 'DRIVE: EXPIRED';
      badge.className = 'pixel-badge badge-danger';
    } else {
      badge.textContent = 'DRIVE: OFF';
      badge.className = 'pixel-badge badge-lavender';
    }
  }

  if (btn) {
    if (driveDiag.connected) {
      btn.textContent = '☁ DISCONNECT DRIVE';
    } else if (driveDiag.state === 'restoring') {
      btn.textContent = '⏳ RESTORING DRIVE...';
    } else if (driveDiag.state === 'reconnect_required' || driveDiag.state === 'expired') {
      btn.textContent = '↻ RECONNECT DRIVE';
    } else {
      btn.textContent = '☁ CONNECT GOOGLE DRIVE';
    }
  }

  if (banner) {
    const hasPausedUploads = uploadManager.items.some((i) => i.status === 'auth_paused');
    const needsAttention =
      currentUser &&
      !driveDiag.connected &&
      driveDiag.state !== 'restoring' &&
      !driveBannerDismissed &&
      (driveDiag.state === 'reconnect_required' || driveDiag.state === 'expired' || hasPausedUploads);

    if (needsAttention) {
      banner.style.display = 'flex';
      if (bannerText) {
        if (driveDiag.state === 'reconnect_required') {
          bannerText.innerHTML =
            '<strong>Google Drive Reconnect Required:</strong> Your Diary75 Library folder and synced files are preserved. Click <strong>Reconnect Drive</strong> once to issue a fresh access token without re-granting consent.';
        } else if (driveDiag.state === 'expired') {
          bannerText.innerHTML =
            '<strong>Google Drive Session Expired:</strong> Reconnect Google Drive (<code>drive.file</code>) to resume uploads and access Drive files.';
        } else {
          bannerText.innerHTML =
            '<strong>Google Drive Authorization Needed:</strong> Connect Google Drive to upload or access Drive files.';
        }
      }
    } else {
      banner.style.display = 'none';
    }
  }
}

// Rendering
function renderSyncBadge() {
  const badge = document.getElementById('auth-status-badge');
  const authBtn = document.getElementById('auth-btn');
  const usageEl = document.getElementById('storage-usage-text');

  if (currentUser) {
    if (badge) {
      badge.textContent = `${(currentUser.displayName || currentUser.email || 'ONLINE').split(' ')[0].toUpperCase()} • ${diagnostics.vaultSyncStatus.toUpperCase()}`;
      badge.className = `pixel-badge ${diagnostics.vaultSyncStatus === 'error' ? 'badge-danger' : 'badge-mint'}`;
    }
    if (authBtn) authBtn.textContent = 'SIGN OUT';
  } else {
    if (badge) {
      badge.textContent = 'SIGN IN REQUIRED';
      badge.className = 'pixel-badge';
    }
    if (authBtn) authBtn.textContent = 'SIGN IN GOOGLE';
  }

  if (usageEl) {
    const totalBytes = resources.reduce((sum, r) => sum + (Number(r.sizeBytes) || 0), 0);
    usageEl.textContent = `${resources.length} resources • ${folders.length} folders • ${formatBytes(totalBytes)}`;
  }
}

function renderFolderTree() {
  const container = document.getElementById('folder-tree-list');
  if (!container) return;

  const q = folderSearchQuery.toLowerCase().trim();
  const childrenMap = new Map();
  for (const f of folders) {
    const p = f.parentId || '__root__';
    if (!childrenMap.has(p)) childrenMap.set(p, []);
    childrenMap.get(p).push(f);
  }

  for (const list of childrenMap.values()) {
    list.sort((a, b) => {
      if (folderSortMode === 'createdAt') return (b.createdAt || 0) - (a.createdAt || 0);
      return a.name.localeCompare(b.name);
    });
  }

  const countByFolder = new Map();
  for (const r of resources) {
    const fid = r.folderId || folders.find((f) => f.name.toLowerCase() === (r.folderName || '').toLowerCase())?.id || 'folder_general';
    countByFolder.set(fid, (countByFolder.get(fid) || 0) + 1);
  }

  const lines = [];
  function walk(parentId, depth) {
    const list = childrenMap.get(parentId) || [];
    for (const f of list) {
      const hasChildren = (childrenMap.get(f.id) || []).length > 0;
      const matchesSearch = !q || f.name.toLowerCase().includes(q) || (f.description || '').toLowerCase().includes(q);
      const isExpanded = q ? true : expandedFolderIds.has(f.id);

      if (matchesSearch || hasChildren) {
        const isActive = activeViewMode === 'folder' && activeFolderId === f.id;
        lines.push(`
          <div class="folder-node ${isActive ? 'active' : ''}" data-folder-id="${escapeHtml(f.id)}" style="padding-left: ${6 + depth * 14}px;">
            <button class="folder-node-toggle" data-toggle-folder="${escapeHtml(f.id)}" title="Expand/Collapse">${hasChildren ? (isExpanded ? '▾' : '▸') : '·'}</button>
            <span>${escapeHtml(f.icon || '📁')}</span>
            <span class="folder-node-label" title="${escapeHtml(f.description || f.name)}">${escapeHtml(f.name)}</span>
            <span class="folder-node-count">${countByFolder.get(f.id) || 0}</span>
          </div>
        `);
      }
      if (hasChildren && isExpanded) {
        walk(f.id, depth + 1);
      }
    }
  }

  walk('__root__', 0);
  container.innerHTML = lines.join('');

  container.querySelectorAll('[data-toggle-folder]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.dataset.toggleFolder;
      if (expandedFolderIds.has(id)) expandedFolderIds.delete(id);
      else expandedFolderIds.add(id);
      renderFolderTree();
    });
  });

  container.querySelectorAll('.folder-node').forEach((el) => {
    el.addEventListener('click', () => {
      openFolderView(el.dataset.folderId);
    });
  });
}

function renderBreadcrumbsAndSubfolders() {
  const bar = document.getElementById('breadcrumb-bar');
  const subStrip = document.getElementById('subfolder-strip');
  if (!bar || !subStrip) return;

  if (activeViewMode !== 'folder' || !activeFolderId) {
    bar.style.display = 'none';
    subStrip.style.display = 'none';
    return;
  }

  const activeFolder = folders.find((f) => f.id === activeFolderId);
  if (!activeFolder) {
    bar.style.display = 'none';
    subStrip.style.display = 'none';
    return;
  }

  const trail = getFolderPath(folders, activeFolderId);
  bar.style.display = 'flex';
  bar.innerHTML = `
    <div class="breadcrumb-trail">
      <button class="crumb-btn" data-crumb-root="1">📚 Library</button>
      ${trail
        .map(
          (f) => `<span>›</span><button class="crumb-btn" data-crumb-id="${escapeHtml(f.id)}">${escapeHtml(f.icon || '📁')} ${escapeHtml(f.name)}</button>`
        )
        .join('')}
      ${activeFolder.description ? `<span style="font-size:11.5px; color:var(--ink-secondary); margin-left:8px;">— ${escapeHtml(activeFolder.description)}</span>` : ''}
    </div>
    <div style="display:flex; gap:6px; flex-wrap:wrap;">
      <button class="pixel-btn" style="padding:4px 8px; font-size:11px;" id="btn-new-subfolder">+ SUBFOLDER</button>
      <button class="pixel-btn" style="padding:4px 8px; font-size:11px;" id="btn-edit-folder">✎ EDIT</button>
      ${
        activeFolder.id !== 'folder_general'
          ? `<button class="pixel-btn" style="padding:4px 8px; font-size:11px; color:var(--danger); border-color:var(--danger);" id="btn-del-folder">✕ DELETE</button>`
          : ''
      }
    </div>
  `;

  bar.querySelector('[data-crumb-root]')?.addEventListener('click', () => switchView('all'));
  bar.querySelectorAll('[data-crumb-id]').forEach((btn) => {
    btn.addEventListener('click', () => openFolderView(btn.dataset.crumbId));
  });
  document.getElementById('btn-new-subfolder')?.addEventListener('click', () => openFolderModal(null, activeFolder.id));
  document.getElementById('btn-edit-folder')?.addEventListener('click', () => openFolderModal(activeFolder, activeFolder.parentId));
  document.getElementById('btn-del-folder')?.addEventListener('click', async () => {
    const ok = await openConfirmDialog(
      'Delete Folder?',
      `Delete folder "${activeFolder.name}" and its subfolders? Resources inside will be safely moved to General.`
    );
    if (ok) await executeDeleteFolder(activeFolder.id);
  });

  const children = folders
    .filter((f) => f.parentId === activeFolderId)
    .sort((a, b) => a.name.localeCompare(b.name));

  if (children.length === 0) {
    subStrip.style.display = 'none';
    subStrip.innerHTML = '';
  } else {
    subStrip.style.display = 'grid';
    subStrip.innerHTML = children
      .map((c) => {
        const count = resources.filter((r) => r.folderId === c.id).length;
        return `
          <div class="subfolder-card" data-open-sub="${escapeHtml(c.id)}">
            <div style="min-width:0;">
              <div style="font-weight:700; font-size:13.5px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(c.icon || '📁')} ${escapeHtml(c.name)}</div>
              <div style="font-size:11px; color:var(--ink-secondary);">${escapeHtml(c.description || 'Subfolder')}</div>
            </div>
            <span class="pixel-badge badge-lavender">${count}</span>
          </div>
        `;
      })
      .join('');
    subStrip.querySelectorAll('[data-open-sub]').forEach((card) => {
      card.addEventListener('click', () => openFolderView(card.dataset.openSub));
    });
  }
}

function getFilteredResources() {
  const now = Date.now();
  const sevenDays = 7 * 86400000;
  let activeSubtree = null;
  if (activeViewMode === 'folder' && activeFolderId) {
    activeSubtree = getDescendantFolderIds(folders, activeFolderId);
  }

  const filtered = resources.filter((r) => {
    if (activeViewMode === 'favorites' && !r.isFavorite) return false;
    if (activeViewMode === 'recent' && now - (r.createdAt || 0) > sevenDays) return false;
    if (activeViewMode === 'modified' && now - (r.updatedAt || r.createdAt || 0) > sevenDays) return false;
    if (activeSubtree) {
      const fMatch = activeSubtree.has(r.folderId);
      const nameMatch = folders
        .filter((f) => activeSubtree.has(f.id))
        .some((f) => f.name.toLowerCase() === (r.folderName || '').toLowerCase());
      if (!fMatch && !nameMatch) return false;
    }
    if (activeFilterType !== 'all') {
      if (activeFilterType === 'Document') {
        if (!['Document', 'ProjectDoc'].includes(r.resourceType)) return false;
      } else if (r.resourceType !== activeFilterType) {
        return false;
      }
    }
    if (searchQuery) {
      const q = searchQuery.toLowerCase();
      const hay = `${r.title || ''} ${r.fileName || ''} ${r.tagsCsv || ''} ${r.category || ''} ${r.folderName || ''} ${r.summaryNotes || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  filtered.sort((a, b) => {
    let cmp = 0;
    if (sortField === 'title') {
      cmp = (a.title || '').localeCompare(b.title || '');
    } else if (sortField === 'resourceType') {
      cmp = (a.resourceType || '').localeCompare(b.resourceType || '');
    } else if (sortField === 'sizeBytes') {
      cmp = (Number(a.sizeBytes) || 0) - (Number(b.sizeBytes) || 0);
    } else if (sortField === 'updatedAt') {
      cmp = (Number(a.updatedAt) || Number(a.createdAt) || 0) - (Number(b.updatedAt) || Number(b.createdAt) || 0);
    } else {
      cmp = (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
    }
    return sortDir === 'asc' ? cmp : -cmp;
  });

  return filtered;
}

function renderBulkBar() {
  const bar = document.getElementById('bulk-action-bar');
  const countEl = document.getElementById('bulk-selected-count');
  const moveSelect = document.getElementById('bulk-move-folder');
  if (!bar) return;

  if (selectedResourceIds.size === 0) {
    bar.style.display = 'none';
    return;
  }

  bar.style.display = 'flex';
  if (countEl) countEl.textContent = `${selectedResourceIds.size} selected`;
  if (moveSelect) {
    moveSelect.innerHTML = folders
      .map((f) => `<option value="${escapeHtml(f.id)}">${escapeHtml(f.icon || '📁')} ${escapeHtml(f.name)}</option>`)
      .join('');
  }
}

function renderResourceTable() {
  const tbody = document.getElementById('resource-tbody');
  const loadMoreWrap = document.getElementById('pagination-wrap');
  if (!tbody) return;

  const filtered = getFilteredResources();
  const visible = filtered.slice(0, visiblePageLimit);

  if (filtered.length === 0) {
    const emptyMsg = !currentUser
      ? 'Sign in with Google to load your synced Diary75 library from Firestore & Google Drive.'
      : activeViewMode === 'folder'
        ? 'This folder is empty. Drag & drop files above, upload a batch, or create a note.'
        : 'No resources match your current filters.';
    tbody.innerHTML = `<tr><td colspan="7" style="text-align:center; padding:26px; color:var(--ink-secondary);">${escapeHtml(emptyMsg)}</td></tr>`;
    if (loadMoreWrap) loadMoreWrap.style.display = 'none';
    renderBulkBar();
    return;
  }

  tbody.innerHTML = visible
    .map((r) => {
      const checked = selectedResourceIds.has(r.id) ? 'checked' : '';
      const tagsHtml = (r.tagsCsv || '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, 4)
        .map((t) => `<span class="tag-pill">#${escapeHtml(t)}</span>`)
        .join('');

      const provider = inferStorageProvider(r);
      const providerBadge =
        provider === 'google_drive'
          ? '<span class="pixel-badge badge-mint" style="font-size:8px;" title="Stored in Google Drive (drive.file)">DRIVE</span>'
          : provider === 'firebase_storage'
            ? '<span class="pixel-badge badge-lavender" style="font-size:8px;" title="Legacy Firebase Storage reference">LEGACY</span>'
            : '';

      const isFailedUpload = isResourceUploadFailedOrMissingBinary(r);
      const extStatus = r.extractionStatus || (r.resourceType === 'Note' ? 'extracted' : 'none');
      const statusBadge =
        isFailedUpload
          ? '<span class="pixel-badge badge-danger" style="font-size:8.5px;" title="Previous upload failed; metadata preserved">UPLOAD FAILED</span>'
          : extStatus === 'extracted'
            ? '<span class="pixel-badge badge-mint" style="font-size:8.5px;" title="Text content indexed for Mimi">INDEXED</span>'
            : extStatus === 'failed'
              ? '<span class="pixel-badge badge-danger" style="font-size:8.5px;" title="Extraction failed">NO TEXT</span>'
              : '<span class="pixel-badge badge-lavender" style="font-size:8.5px;" title="Metadata available">META</span>';

      const uriNotice = isAndroidLocalUri(r.urlOrUri)
        ? `<div style="font-size:10.5px; color:var(--ink-secondary);">📱 Android device URI (sync binary from Android to preview)</div>`
        : '';

      return `
        <tr>
          <td><input type="checkbox" data-select-res="${escapeHtml(r.id)}" ${checked}></td>
          <td>
            <div style="font-weight:700; display:flex; align-items:center; gap:6px; cursor:pointer; flex-wrap:wrap;" data-preview-res="${escapeHtml(r.id)}">
              <span>${r.isFavorite ? '⭐' : '📄'}</span>
              <span>${escapeHtml(r.title)}</span>
              ${providerBadge}
              ${statusBadge}
            </div>
            ${r.fileName && r.fileName !== r.title ? `<div style="font-size:11px; color:var(--ink-secondary);">${escapeHtml(r.fileName)}</div>` : ''}
            ${uriNotice}
          </td>
          <td><span class="pixel-badge" style="font-size:9px;">${escapeHtml(r.resourceType || 'Doc')}</span></td>
          <td>${escapeHtml(r.folderName || 'General')}</td>
          <td>${tagsHtml || '<span style="font-size:11px;color:var(--ink-secondary);">—</span>'}</td>
          <td style="font-size:11.5px; color:var(--ink-secondary);">
            <div>${new Date(r.updatedAt || r.createdAt || Date.now()).toLocaleDateString()}</div>
            <div>${r.sizeBytes ? formatBytes(r.sizeBytes) : ''}</div>
          </td>
          <td style="text-align:right; white-space:nowrap;">
            <div style="display:inline-flex; gap:4px;">
              ${
                isFailedUpload
                  ? `<button class="pixel-btn pixel-btn-pink" style="padding:3px 7px; font-size:10px;" data-repair-res="${escapeHtml(r.id)}" title="Re-upload file to Google Drive preserving this record">☁ FIX / DRIVE</button>`
                  : ''
              }
              <button class="pixel-btn" style="padding:3px 7px; font-size:10px;" data-preview-res="${escapeHtml(r.id)}">OPEN</button>
              <button class="pixel-btn" style="padding:3px 7px; font-size:10px;" data-fav-res="${escapeHtml(r.id)}">${r.isFavorite ? '★' : '☆'}</button>
              <button class="pixel-btn" style="padding:3px 7px; font-size:10px; color:var(--danger); border-color:var(--danger);" data-del-res="${escapeHtml(r.id)}">DEL</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  if (loadMoreWrap) {
    loadMoreWrap.style.display = filtered.length > visible.length ? 'flex' : 'none';
    const remEl = document.getElementById('pagination-remaining');
    if (remEl) remEl.textContent = `Showing ${visible.length} of ${filtered.length}`;
  }

  tbody.querySelectorAll('[data-select-res]').forEach((cb) => {
    cb.addEventListener('change', () => {
      if (cb.checked) selectedResourceIds.add(cb.dataset.selectRes);
      else selectedResourceIds.delete(cb.dataset.selectRes);
      renderBulkBar();
    });
  });

  tbody.querySelectorAll('[data-preview-res]').forEach((el) => {
    el.addEventListener('click', () => {
      const r = resources.find((item) => item.id === el.dataset.previewRes);
      if (r) previewCtrl.openPreview(r);
    });
  });

  tbody.querySelectorAll('[data-repair-res]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const r = resources.find((item) => item.id === btn.dataset.repairRes);
      if (r) triggerSingleRepairPicker(r);
    });
  });

  tbody.querySelectorAll('[data-fav-res]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const r = resources.find((item) => item.id === btn.dataset.favRes);
      if (!r) return;
      try {
        const res = await executeManagedOperation({
          ...getManagedControllerDeps(),
          operationType: 'toggle_favorite',
          params: { resourceId: r.id, isFavorite: !r.isFavorite },
          throwOnError: false,
        });
        if (!res.ok) {
          showToast(res.error || 'Could not update favorite.', 'error');
          return;
        }
        await refreshFromAuthoritativeVault();
        renderAll();
      } catch (err) {
        showToast(err?.message || 'Could not update favorite.', 'error');
      }
    });
  });

  tbody.querySelectorAll('[data-del-res]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const r = resources.find((item) => item.id === btn.dataset.delRes);
      if (!r) return;
      const ok = await openConfirmDialog('Delete Resource?', `Delete "${r.title}" from Firestore and its cloud binary?`);
      if (ok) await executeDeleteResources([r.id]);
    });
  });

  renderBulkBar();
}

function renderUploadQueue(items, summary) {
  const panel = document.getElementById('upload-queue-panel');
  const listEl = document.getElementById('upload-queue-list');
  const summaryEl = document.getElementById('upload-queue-summary');
  if (!panel || !listEl || !summaryEl) return;

  if (items.length === 0) {
    panel.style.display = 'none';
    return;
  }

  panel.style.display = 'block';
  summaryEl.textContent = `Batch ${summary.overallProgress}% • ${summary.completed} completed • ${summary.pending} pending • ${summary.failed} failed`;

  listEl.innerHTML = items
    .map((item) => {
      const statusLabel = item.status === 'auth_paused' ? 'DRIVE AUTH NEEDED' : item.status.replace('_', ' ').toUpperCase();
      return `
      <div class="queue-item">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
          <div>
            <strong>${escapeHtml(item.fileName)}</strong>
            <span class="pixel-badge" style="font-size:8.5px; margin-left:4px;">${escapeHtml(item.fileType)}</span>
            <span style="font-size:11px; color:var(--ink-secondary); margin-left:6px;">${formatBytes(item.sizeBytes)} → 📁 ${escapeHtml(item.folder.name)}</span>
          </div>
          <div style="display:flex; gap:5px; align-items:center;">
            <span class="pixel-badge ${item.status === 'completed' ? 'badge-mint' : (item.status === 'failed' || item.status === 'auth_paused') ? 'badge-danger' : 'badge-lavender'}" style="font-size:8.5px;">${statusLabel}</span>
            ${
              item.isDuplicatePrompt
                ? `<button class="pixel-btn pixel-btn-pink" style="padding:2px 6px; font-size:10px;" data-dup-version="${escapeHtml(item.id)}">UPLOAD NEW VERSION</button>
                   <button class="pixel-btn" style="padding:2px 6px; font-size:10px;" data-dup-skip="${escapeHtml(item.id)}">SKIP</button>`
                : ''
            }
            ${
              item.status === 'auth_paused'
                ? `<button class="pixel-btn pixel-btn-pink" style="padding:2px 6px; font-size:10px;" data-connect-resume-uq="${escapeHtml(item.id)}">CONNECT DRIVE &amp; RESUME</button>`
                : ''
            }
            ${
              item.status === 'failed' || item.status === 'cancelled'
                ? `<button class="pixel-btn pixel-btn-pink" style="padding:2px 6px; font-size:10px;" data-retry-uq="${escapeHtml(item.id)}">RETRY</button>`
                : ''
            }
            ${
              item.status === 'pending' || item.status === 'uploading' || item.status === 'auth_paused'
                ? `<button class="pixel-btn" style="padding:2px 6px; font-size:10px;" data-cancel-uq="${escapeHtml(item.id)}">CANCEL</button>`
                : ''
            }
          </div>
        </div>
        <div class="queue-progress-track"><div class="queue-progress-fill" style="width:${item.progress}%"></div></div>
        ${item.error ? `<div style="font-size:11.5px; color:var(--danger);">${escapeHtml(item.error)}</div>` : ''}
      </div>
    `;
    })
    .join('');

  listEl.querySelectorAll('[data-connect-resume-uq]').forEach((btn) => {
    btn.addEventListener('click', () => handleConnectOrReconnectDrive());
  });

  listEl.querySelectorAll('[data-dup-version]').forEach((btn) => {
    btn.addEventListener('click', () => uploadManager.approveDuplicateAsNewVersion(btn.dataset.dupVersion));
  });
  listEl.querySelectorAll('[data-dup-skip]').forEach((btn) => {
    btn.addEventListener('click', () => uploadManager.skipDuplicate(btn.dataset.dupSkip));
  });
  listEl.querySelectorAll('[data-retry-uq]').forEach((btn) => {
    btn.addEventListener('click', () => uploadManager.retryItem(btn.dataset.retryUq));
  });
  listEl.querySelectorAll('[data-cancel-uq]').forEach((btn) => {
    btn.addEventListener('click', () => uploadManager.cancelItem(btn.dataset.cancelUq));
  });
}

function renderAll() {
  renderSyncBadge();
  renderFailedRecoveryBanner();
  renderFolderTree();
  renderBreadcrumbsAndSubfolders();
  renderResourceTable();
}

// Navigation
function switchView(viewMode) {
  activeViewMode = viewMode;
  if (viewMode !== 'folder') activeFolderId = null;

  document.querySelectorAll('.sidebar-item').forEach((s) => s.classList.remove('active'));
  document.querySelector(`[data-nav-view="${viewMode}"]`)?.classList.add('active');

  const libSec = document.getElementById('view-library');
  const mimiSec = document.getElementById('view-mimi');
  const titleEl = document.getElementById('view-title');
  const subEl = document.getElementById('view-subtitle');

  if (viewMode === 'mimi') {
    libSec.style.display = 'none';
    mimiSec.style.display = 'block';
    titleEl.textContent = 'MIMI AI COMPANION';
    subEl.textContent = 'Grounded Gemini assistant connected to your Diary75 library & persistent memory';
  } else {
    libSec.style.display = 'block';
    mimiSec.style.display = 'none';
    const titles = {
      all: ['ALL RESOURCES', 'Synced with Diary75 Android, Firestore & Google Drive'],
      favorites: ['FAVORITE RESOURCES', 'Starred study materials and key references'],
      recent: ['RECENTLY ADDED', 'Uploaded or created in the last 7 days'],
      modified: ['RECENTLY MODIFIED', 'Updated in the last 7 days'],
    };
    const [t, s] = titles[viewMode] || titles.all;
    titleEl.textContent = t;
    subEl.textContent = s;
  }

  document.getElementById('sidebar')?.classList.remove('open');
  renderAll();
}

function openFolderView(folderId) {
  const folder = folders.find((f) => f.id === folderId);
  if (!folder) return;
  activeViewMode = 'folder';
  activeFolderId = folderId;
  expandedFolderIds.add(folderId);

  document.querySelectorAll('.sidebar-item').forEach((s) => s.classList.remove('active'));
  document.getElementById('view-library').style.display = 'block';
  document.getElementById('view-mimi').style.display = 'none';
  document.getElementById('view-title').textContent = `${folder.icon || '📁'} ${folder.name.toUpperCase()}`;
  document.getElementById('view-subtitle').textContent = folder.description || 'Nested collection synced across devices';
  document.getElementById('sidebar')?.classList.remove('open');
  renderAll();
}

// Folder Modal
let editingFolderId = null;
function openFolderModal(folderToEdit = null, defaultParentId = null) {
  editingFolderId = folderToEdit?.id || null;
  const modal = document.getElementById('folder-modal');
  const titleEl = document.getElementById('folder-modal-title');
  const nameInput = document.getElementById('folder-name-input');
  const descInput = document.getElementById('folder-desc-input');
  const iconSelect = document.getElementById('folder-icon-select');
  const parentSelect = document.getElementById('folder-parent-select');

  titleEl.textContent = folderToEdit ? 'EDIT / MOVE FOLDER' : 'CREATE NEW FOLDER';
  nameInput.value = folderToEdit?.name || '';
  descInput.value = folderToEdit?.description || '';

  iconSelect.innerHTML = FOLDER_ICON_CHOICES.map(
    (ic) => `<option value="${ic}" ${(folderToEdit?.icon || '📁') === ic ? 'selected' : ''}>${ic}</option>`
  ).join('');

  parentSelect.innerHTML = `<option value="">(Root Level)</option>` +
    folders
      .filter((f) => !editingFolderId || !isDescendantOrSelf(folders, f.id, editingFolderId))
      .map(
        (f) =>
          `<option value="${escapeHtml(f.id)}" ${(folderToEdit ? folderToEdit.parentId : defaultParentId) === f.id ? 'selected' : ''}>${escapeHtml(f.icon || '📁')} ${escapeHtml(f.name)}</option>`
      )
      .join('');

  modal.style.display = 'flex';
  nameInput.focus();
}

async function saveFolderModal() {
  const name = document.getElementById('folder-name-input')?.value.trim();
  const description = document.getElementById('folder-desc-input')?.value.trim() || '';
  const icon = document.getElementById('folder-icon-select')?.value || '📁';
  const parentId = document.getElementById('folder-parent-select')?.value || null;

  if (!name) {
    showToast('Folder name is required.', 'error');
    return;
  }

  let savedFolder = null;
  const updatedChildren = [];
  if (editingFolderId) {
    const f = folders.find((item) => item.id === editingFolderId);
    if (f) {
      if (parentId && isDescendantOrSelf(folders, parentId, f.id)) {
        showToast('Cannot move a folder inside itself or its descendant.', 'error');
        return;
      }
      const prevName = f.name;
      const prevParentId = f.parentId || null;
      const oldParentObj = prevParentId ? folders.find((item) => item.id === prevParentId) : null;

      f.name = name;
      f.description = description;
      f.icon = icon;
      f.parentId = parentId;
      f.updatedAt = Date.now();
      // Keep Android folderName updated on direct child resources
      for (const r of resources) {
        if (r.folderId === f.id) {
          r.folderName = f.name;
          r.updatedAt = f.updatedAt;
          updatedChildren.push(r);
          if (currentUser) await upsertResourceRecord(currentUser.uid, r);
        }
      }

      if (f.driveFolderId && hasValidDriveToken()) {
        if (prevName !== f.name) {
          await renameDriveItem(f.driveFolderId, f.name).catch((err) => {
            console.warn('Drive folder rename notice:', err);
          });
        }
        if (prevParentId !== f.parentId) {
          try {
            const rootId = await ensureDriveReadyAndRoot();
            const newParentDriveId = f.parentId
              ? await ensureDriveFolderReady(folders.find((item) => item.id === f.parentId))
              : rootId;
            await moveDriveItem(f.driveFolderId, newParentDriveId, oldParentObj?.driveFolderId || '');
          } catch (err) {
            console.warn('Drive folder move notice:', err);
          }
        }
      }
      savedFolder = f;
    }
  } else {
    const now = Date.now();
    const folder = {
      id: `folder_${now}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      parentId,
      icon,
      description,
      driveFolderId: '',
      createdAt: now,
      updatedAt: now,
    };
    folders.push(folder);
    if (hasValidDriveToken()) {
      await ensureDriveFolderReady(folder).catch((err) => {
        console.warn('Drive folder creation notice:', err);
      });
    }
    if (parentId) expandedFolderIds.add(parentId);
    activeFolderId = folder.id;
    activeViewMode = 'folder';
    savedFolder = folder;
  }

  document.getElementById('folder-modal').style.display = 'none';
  await flushVaultSyncNow({
    upsertFolders: savedFolder ? [savedFolder] : [],
    upsertResources: updatedChildren,
  });
  renderAll();
  showToast('Folder saved and synced!', 'success');
}

// Upload / Link / Note Modals
function openUploadModal() {
  const folderSelect = document.getElementById('upload-folder');
  const activeFolder = getActiveFolderObject();
  if (folderSelect) {
    folderSelect.innerHTML = folders
      .map(
        (f) =>
          `<option value="${escapeHtml(f.id)}" ${f.id === activeFolder.id ? 'selected' : ''}>${escapeHtml(f.icon || '📁')} ${escapeHtml(f.name)}</option>`
      )
      .join('');
  }
  document.getElementById('upload-modal').style.display = 'flex';
}

function openCreateNoteOrLinkModal(mode = 'Note') {
  const modal = document.getElementById('note-link-modal');
  const typeSel = document.getElementById('nl-type');
  const folderSel = document.getElementById('nl-folder');
  const activeFolder = getActiveFolderObject();

  if (typeSel) typeSel.value = mode;
  if (folderSel) {
    folderSel.innerHTML = folders
      .map(
        (f) =>
          `<option value="${escapeHtml(f.id)}" ${f.id === activeFolder.id ? 'selected' : ''}>${escapeHtml(f.icon || '📁')} ${escapeHtml(f.name)}</option>`
      )
      .join('');
  }
  toggleNoteLinkFields();
  modal.style.display = 'flex';
}

function toggleNoteLinkFields() {
  const mode = document.getElementById('nl-type')?.value || 'Note';
  document.getElementById('nl-url-group').style.display = mode === 'Link' ? 'flex' : 'none';
  document.getElementById('nl-body-group').style.display = 'flex';
}

async function saveNoteOrLink() {
  if (!currentUser) {
    showToast('Sign in with Google first so notes & links sync to Firestore.', 'error');
    return;
  }
  const mode = document.getElementById('nl-type')?.value || 'Note';
  const title = document.getElementById('nl-title')?.value.trim();
  const folderId = document.getElementById('nl-folder')?.value || 'folder_general';
  const folderObj = folders.find((f) => f.id === folderId) || getActiveFolderObject();
  const urlVal = document.getElementById('nl-url')?.value.trim() || '';
  const bodyVal = document.getElementById('nl-body')?.value || '';
  const tagsArr = (document.getElementById('nl-tags')?.value || '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

  if (!title) {
    showToast('Please enter a title.', 'error');
    return;
  }
  if (mode === 'Link' && !isWebDownloadUrl(urlVal)) {
    showToast('Please enter a valid http:// or https:// URL.', 'error');
    return;
  }

  const now = Date.now();
  const item = {
    id: `res_${now}_${Math.random().toString(36).slice(2, 6)}`,
    title,
    fileName: '',
    resourceType: mode,
    mimeType: mode === 'Link' ? 'text/uri-list' : 'text/markdown',
    fileExtension: mode === 'Link' ? 'url' : 'md',
    sizeBytes: new Blob([bodyVal]).size,
    category: folderObj.name,
    folderId: folderObj.id,
    folderName: folderObj.name,
    tags: tagsArr,
    tagsCsv: tagsArr.join(','),
    urlOrUri: mode === 'Link' ? urlVal : '',
    storagePath: '',
    summaryNotes: bodyVal,
    allowMimiAccess: true,
    isFavorite: false,
    createdAt: now,
    updatedAt: now,
    uploadStatus: 'completed',
    extractionStatus: mode === 'Note' ? 'extracted' : 'metadata_only',
    extractionError: '',
  };

  resources.unshift(item);
  if (mode === 'Note') {
    extractedCache.set(item.id, {
      resourceId: item.id,
      extractionStatus: 'extracted',
      extractedText: bodyVal,
      updatedAt: now,
    });
    await saveExtractedContent(currentUser.uid, item.id, {
      status: 'extracted',
      text: bodyVal,
      error: '',
      meta: {},
    }).catch(() => {});
  }
  await upsertResourceRecord(currentUser.uid, item);
  await flushVaultSyncNow({ upsertResources: [item] });

  document.getElementById('nl-title').value = '';
  document.getElementById('nl-url').value = '';
  document.getElementById('nl-body').value = '';
  document.getElementById('nl-tags').value = '';
  document.getElementById('note-link-modal').style.display = 'none';
  renderAll();
  showToast(`${mode} saved and synced!`, 'success');
}

// Diagnostics Modal
async function openDiagnosticsModal() {
  const modal = document.getElementById('diag-modal');
  const body = document.getElementById('diag-modal-body');
  const mimiStat = mimiCtrl.getStatus();
  const driveDiag = getDriveDiagnostics();
  const resolvedDriveClientId = (await resolveDriveClientId()) || driveDiag.clientId || '';
  const customDriveClientId = getCustomDriveClientId();
  const backendBase = getBackendBaseUrl();

  const remainingMins =
    driveDiag.connected && driveDiag.expiresAt
      ? Math.max(1, Math.round((driveDiag.expiresAt - Date.now()) / 60000))
      : 0;
  const activeRoot = driveRootFolderId || driveDiag.rootFolderId;

  const driveSummary = driveDiag.connected
    ? `Connected (drive.file)${driveDiag.verifiedDriveEmail ? ` • ${driveDiag.verifiedDriveEmail}` : ''}${remainingMins ? ` • Token ~${remainingMins}m left` : ''}${activeRoot ? ` • Root Folder: ${activeRoot}` : ''}`
    : driveDiag.state === 'restoring'
      ? 'Restoring Google Drive session silently...'
      : driveDiag.state === 'reconnect_required'
        ? `Reconnect Required (Session metadata preserved${activeRoot ? ` • Root Folder: ${activeRoot}` : ''})`
        : driveDiag.state === 'expired'
          ? 'Token Expired — Reconnect Drive'
          : 'Not Connected (Separate from Firebase Sign-In)';

  const rows = [
    ['Firebase Project', diagnostics.projectId, diagnostics.firebaseInitialized],
    ['Firestore Database ID', diagnostics.databaseId, diagnostics.firebaseInitialized],
    ['Google Authentication', currentUser ? `Signed in as ${currentUser.email}` : (diagnostics.authError || 'Not signed in'), Boolean(currentUser)],
    ['Vault Real-Time Sync', diagnostics.vaultSyncError || diagnostics.vaultSyncStatus, diagnostics.vaultSyncStatus === 'connected'],
    ['Google Drive Storage (drive.file)', driveSummary, driveDiag.connected],
    ['Mimi Gemini Runtime', mimiStat.configured ? `Active (${mimiStat.model}${mimiStat.runtime ? ` • ${mimiStat.runtime}` : ''})` : (mimiStat.reason === 'STATIC_HOSTING' ? 'Static mode (connect Cloudflare Worker / Node.js backend URL below)' : 'GEMINI_API_KEY missing on backend'), mimiStat.configured],
    ['Firebase App Check', diagnostics.appCheckInitialized ? 'Configured' : 'Optional (FIREBASE_APP_CHECK_SITE_KEY not set)', diagnostics.appCheckInitialized],
  ];

  const warningsHtml =
    diagnostics.subcollectionWarnings.length > 0
      ? `<div class="preview-notice" style="margin-top:8px;">
          <strong>Firestore Rules Notice:</strong> Some subcollections returned warnings:<br>
          <code>${escapeHtml(diagnostics.subcollectionWarnings.join(' | '))}</code><br>
          <span style="font-size:11.5px;">Ensure Firestore rules allow authenticated owner access to subcollections with dedicated protections for <code>mimi_confirmations</code> and <code>mimi_activity</code>.</span>
        </div>`
      : '';

  const driveConfigHtml = `
    <div class="pixel-card" style="background:var(--cream); margin-top:6px;">
      <div style="font-family:var(--font-accent); font-size:10px; color:var(--deep-cherry); margin-bottom:4px;">
        GOOGLE DRIVE OAUTH CLIENT ID &amp; SESSION DIAGNOSTICS
      </div>
      <div style="font-size:11.5px; color:var(--ink-secondary); margin-bottom:6px;">
        Active Client ID: <code>${escapeHtml(resolvedDriveClientId || DEFAULT_DRIVE_CLIENT_ID)}</code><br>
        State: <code>${escapeHtml(driveDiag.state)}</code> • Previously Authorized: <code>${driveDiag.wasAuthorized ? 'yes' : 'no'}</code> • GIS Loaded: <code>${driveDiag.gisLoaded ? 'yes' : 'pending'}</code>
        ${driveDiag.lastError ? `<br><span style="color:var(--danger);">Last Drive Notice: ${escapeHtml(driveDiag.lastError)}</span>` : ''}
      </div>
      <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:8px;">
        <button class="pixel-btn pixel-btn-pink" id="diag-drive-connect-btn">${driveDiag.connected ? '↻ REVERIFY DRIVE API' : '☁ CONNECT / RECONNECT DRIVE'}</button>
      </div>
      <div style="display:flex; gap:6px; flex-wrap:wrap;">
        <input type="text" id="diag-drive-client-id" class="pixel-input" style="flex:1; min-width:200px;" placeholder="${escapeHtml(DEFAULT_DRIVE_CLIENT_ID)}" value="${escapeHtml(customDriveClientId || '')}">
        <button class="pixel-btn" id="diag-save-drive-client-btn">SAVE OVERRIDE</button>
      </div>
    </div>
  `;

  const backendConfigHtml = `
    <div class="pixel-card" style="background:var(--cream); margin-top:6px;">
      <div style="font-family:var(--font-accent); font-size:10px; color:var(--deep-cherry); margin-bottom:4px;">
        MIMI BACKEND URL (${isGitHubPages() ? 'GITHUB PAGES STATIC MODE' : 'OPTIONAL OVERRIDE'})
      </div>
      <div style="font-size:11.5px; color:var(--ink-secondary); margin-bottom:6px;">
        GitHub Pages serves static files only. Drive uploads/downloads and document text extraction work directly in the browser; to enable Mimi AI chat from GitHub Pages, deploy the Cloudflare Worker (or Node.js <code>server.js</code>) and enter its URL here (never enter API keys in the browser).
      </div>
      <div style="display:flex; gap:6px; flex-wrap:wrap;">
        <input type="url" id="diag-backend-url" class="pixel-input" style="flex:1; min-width:200px;" placeholder="https://diary75-mimi-worker.<subdomain>.workers.dev" value="${escapeHtml(backendBase || '')}">
        <button class="pixel-btn pixel-btn-pink" id="diag-save-backend-btn">SAVE &amp; TEST</button>
      </div>
    </div>
  `;

  body.innerHTML =
    rows
      .map(
        ([k, v, ok]) => `
        <div class="memory-item">
          <div>
            <div style="font-family:var(--font-accent); font-size:10px; color:var(--deep-cherry);">${escapeHtml(k)}</div>
            <div style="font-size:12.5px; word-break:break-word;">${escapeHtml(String(v))}</div>
          </div>
          <span class="pixel-badge ${ok ? 'badge-mint' : 'badge-danger'}">${ok ? 'OK' : 'CHECK'}</span>
        </div>`
      )
      .join('') +
    driveConfigHtml +
    backendConfigHtml +
    warningsHtml;

  document.getElementById('diag-drive-connect-btn')?.addEventListener('click', async () => {
    if (hasValidDriveToken()) {
      try {
        await verifyDriveConnection();
        await ensureDriveReadyAndRoot();
        showToast('Google Drive API verified and Diary75 Library root folder ready!', 'success');
      } catch (err) {
        showToast(err?.message || 'Drive verification failed.', 'error');
      }
      openDiagnosticsModal();
    } else {
      await handleConnectOrReconnectDrive();
      openDiagnosticsModal();
    }
  });

  document.getElementById('diag-save-drive-client-btn')?.addEventListener('click', () => {
    const val = document.getElementById('diag-drive-client-id')?.value || '';
    setCustomDriveClientId(val);
    openDiagnosticsModal();
    showToast(val.trim() ? 'Drive OAuth Client ID override saved. Click Connect Drive to authorize.' : 'Cleared Drive OAuth Client ID override (using default).', 'success');
  });

  document.getElementById('diag-save-backend-btn')?.addEventListener('click', async () => {
    const val = document.getElementById('diag-backend-url')?.value || '';
    try {
      setBackendBaseUrl(val);
      await mimiCtrl.checkServerStatus();
      openDiagnosticsModal();
      showToast('Backend URL updated and tested.', 'success');
    } catch (err) {
      showToast(err?.message || 'Invalid URL.', 'error');
    }
  });

  modal.style.display = 'flex';
}

// Starter Folder Modal
function openStarterFoldersModal() {
  const modal = document.getElementById('starter-modal');
  const listEl = document.getElementById('starter-list');
  listEl.innerHTML = STARTER_FOLDER_TEMPLATES.map(
    (tpl) => `
    <label style="display:flex; align-items:flex-start; gap:8px; padding:6px; border:1px solid var(--border-subtle); cursor:pointer;">
      <input type="checkbox" value="${escapeHtml(tpl.name)}" checked style="margin-top:3px;">
      <div>
        <strong>${escapeHtml(tpl.icon)} ${escapeHtml(tpl.name)}</strong>
        ${tpl.children?.length ? `<div style="font-size:11px; color:var(--ink-secondary);">Includes: ${tpl.children.map((c) => c.name).join(', ')}</div>` : ''}
      </div>
    </label>`
  ).join('');
  modal.style.display = 'flex';
}

// Attach Resource Modal for Mimi
function openMimiAttachModal() {
  const modal = document.getElementById('attach-modal');
  const listEl = document.getElementById('attach-resource-list');
  listEl.innerHTML =
    resources.length === 0
      ? '<div style="font-size:12px; color:var(--ink-secondary);">No resources in library yet.</div>'
      : resources
          .slice(0, 60)
          .map(
            (r) => `
        <div class="memory-item">
          <div>
            <strong>${escapeHtml(r.title)}</strong>
            <div style="font-size:11px; color:var(--ink-secondary);">${escapeHtml(r.resourceType)} • 📁 ${escapeHtml(r.folderName || 'General')}</div>
          </div>
          <button class="pixel-btn pixel-btn-pink" style="padding:3px 8px; font-size:11px;" data-attach-id="${escapeHtml(r.id)}">ATTACH</button>
        </div>`
          )
          .join('');

  listEl.querySelectorAll('[data-attach-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      mimiCtrl.attachResource(btn.dataset.attachId);
      modal.style.display = 'none';
    });
  });

  modal.style.display = 'flex';
}

// Boot Sequence
window.addEventListener('DOMContentLoaded', async () => {
  await initFirebase();
  await mimiCtrl.checkServerStatus();
  mimiCtrl.bindUiEvents();

  subscribeDriveAuth((driveDiag) => {
    renderDriveUi(driveDiag);
  });

  // Pre-initialize GIS and restore prior Drive authorization silently when browser session allows
  initDriveAuth().then(async (diag) => {
    if (diag.connected && currentUser) {
      await ensureDriveReadyAndRoot().catch(() => {});
      uploadManager.retryAuthPaused();
    }
  });

  subscribeAuth(async (user) => {
    clearPendingVaultDeltas();
    currentUser = user;
    if (user) {
      vaultLoadedOnce = false;
      if (user.email) {
        setDriveAccountHint(user.email);
      }
      subscribeDiaryVault(
        user.uid,
        async (vault) => {
          resources = vault.resources;
          folders = ensureFolderIntegrity(vault.folders, resources);
          if (vault.driveRootFolderId) {
            driveRootFolderId = vault.driveRootFolderId;
            setCachedRootFolderId(driveRootFolderId);
          }
          vaultLoadedOnce = true;
          renderAll();
          if (
            pendingVaultDeltas.upsertResources.size ||
            pendingVaultDeltas.deleteResourceIds.size ||
            pendingVaultDeltas.upsertFolders.size ||
            pendingVaultDeltas.deleteFolderIds.size ||
            (driveRootFolderId && driveRootFolderId !== vault.driveRootFolderId)
          ) {
            await flushVaultSyncNow({
              driveRootFolderId: driveRootFolderId || '',
            }).catch(() => {});
          } else if (hasValidDriveToken() && !driveRootFolderId) {
            await ensureDriveReadyAndRoot().catch(() => {});
          }
        },
        (err) => {
          showToast(`Firestore sync notice: ${err?.message || 'Unknown error'}`, 'error');
          renderSyncBadge();
        }
      );

      if (shouldAttemptSilentRestore()) {
        initDriveAuth({ loginHint: user.email || '' }).then(async (diag) => {
          if (diag.connected) {
            await ensureDriveReadyAndRoot().catch(() => {});
            uploadManager.retryAuthPaused();
            renderDriveUi(getDriveDiagnostics());
          }
        });
      }

      await mimiCtrl.loadUserMimiState();
    } else {
      vaultLoadedOnce = false;
      resources = [];
      folders = createDefaultBaseFolders();
      driveRootFolderId = '';
      selectedResourceIds.clear();
      pendingSingleRepairResourceId = null;
      // Clear in-memory Drive token when signed out without erasing persisted metadata unless explicitly requested
      disconnectGoogleDrive({ clearPersistedGrant: false });
      extractedCache.clear();
      await mimiCtrl.loadUserMimiState();
      renderAll();
    }
    renderDriveUi(getDriveDiagnostics());
  });

  // Wire Auth & Explicit Drive Connect Buttons
  document.getElementById('drive-auth-btn')?.addEventListener('click', async () => {
    if (hasValidDriveToken()) {
      disconnectGoogleDrive({ clearPersistedGrant: true });
      showToast('Disconnected Google Drive (session cleared).', 'info');
    } else {
      await handleConnectOrReconnectDrive();
    }
  });
  document.getElementById('drive-status-badge')?.addEventListener('click', () => {
    if (!hasValidDriveToken()) {
      handleConnectOrReconnectDrive();
    } else {
      openDiagnosticsModal();
    }
  });
  document.getElementById('drive-banner-connect-btn')?.addEventListener('click', () => handleConnectOrReconnectDrive());
  document.getElementById('drive-banner-dismiss-btn')?.addEventListener('click', () => {
    driveBannerDismissed = true;
    renderDriveUi(getDriveDiagnostics());
  });

  document.getElementById('auth-btn')?.addEventListener('click', async () => {
    if (currentUser) {
      disconnectGoogleDrive({ clearPersistedGrant: true });
      clearDriveAccountHint();
      await signOutUser();
      showToast('Signed out cleanly.', 'info');
    } else {
      try {
        await signInWithGoogle();
        showToast('Signed in with Google!', 'success');
      } catch (err) {
        const msg = err?.code === 'auth/unauthorized-domain'
          ? `Add "${window.location.hostname}" to Firebase Console > Authentication > Settings > Authorized domains.`
          : err?.message || 'Google Sign-In failed.';
        showToast(msg, 'error');
      }
    }
  });

  // Navigation & Theme
  document.querySelectorAll('[data-nav-view]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.navView));
  });
  document.getElementById('theme-toggle-btn')?.addEventListener('click', () => {
    if (document.body.getAttribute('data-theme') === 'dark') document.body.removeAttribute('data-theme');
    else document.body.setAttribute('data-theme', 'dark');
  });
  document.getElementById('mobile-menu-btn')?.addEventListener('click', () => {
    document.getElementById('sidebar')?.classList.toggle('open');
  });

  // Folder Controls
  document.getElementById('new-folder-btn')?.addEventListener('click', () => openFolderModal(null, activeFolderId));
  document.getElementById('starter-folders-btn')?.addEventListener('click', openStarterFoldersModal);
  document.getElementById('save-folder-btn')?.addEventListener('click', saveFolderModal);
  document.getElementById('folder-search-input')?.addEventListener('input', (e) => {
    folderSearchQuery = e.target.value;
    renderFolderTree();
  });
  document.getElementById('folder-sort-select')?.addEventListener('change', (e) => {
    folderSortMode = e.target.value;
    renderFolderTree();
  });
  document.getElementById('apply-starter-btn')?.addEventListener('click', async () => {
    const selected = Array.from(document.querySelectorAll('#starter-list input:checked')).map((el) => el.value);
    const existingIds = new Set(folders.map((f) => f.id));
    const { folders: updated, createdCount } = applyStarterTemplates(folders, selected);
    const newlyCreatedFolders = updated.filter((f) => !existingIds.has(f.id));
    folders = updated;
    document.getElementById('starter-modal').style.display = 'none';
    if (createdCount > 0) {
      await flushVaultSyncNow({ upsertFolders: newlyCreatedFolders });
      renderAll();
      showToast(`Added ${createdCount} starter folder(s) without duplicating existing ones.`, 'success');
    } else {
      showToast('All selected starter folders already exist.', 'info');
    }
  });

  // Search, Filters, Sort, Pagination
  document.getElementById('search-input')?.addEventListener('input', (e) => {
    searchQuery = e.target.value;
    renderResourceTable();
  });
  document.querySelectorAll('[data-filter-type]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeFilterType = btn.dataset.filterType;
      document.querySelectorAll('[data-filter-type]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      renderResourceTable();
    });
  });
  document.getElementById('sort-select')?.addEventListener('change', (e) => {
    const [field, dir] = e.target.value.split(':');
    sortField = field;
    sortDir = dir;
    renderResourceTable();
  });
  document.getElementById('select-all-cb')?.addEventListener('change', (e) => {
    const visible = getFilteredResources().slice(0, visiblePageLimit);
    if (e.target.checked) visible.forEach((r) => selectedResourceIds.add(r.id));
    else selectedResourceIds.clear();
    renderResourceTable();
  });
  document.getElementById('load-more-btn')?.addEventListener('click', () => {
    visiblePageLimit += 50;
    renderResourceTable();
  });

  // Bulk Actions (routed through Universal Execution Controller)
  document.getElementById('bulk-move-btn')?.addEventListener('click', async () => {
    const targetId = document.getElementById('bulk-move-folder')?.value;
    const targetFolder = folders.find((f) => f.id === targetId);
    if (!targetFolder || selectedResourceIds.size === 0) return;
    try {
      const plan = buildOrganizationPlan({
        existingResources: resources,
        existingFolders: folders,
        foldersToCreate: [],
        moves: Array.from(selectedResourceIds).map((id) => ({
          resourceId: id,
          targetFolderIdOrName: targetFolder.id,
        })),
        planSummary: `Bulk move ${selectedResourceIds.size} resource(s) to "${targetFolder.name}"`,
      });
      const res = await executeManagedOperation({
        ...getManagedControllerDeps(),
        operationType: 'organize_resources',
        plan,
        throwOnError: false,
      });
      selectedResourceIds.clear();
      await refreshFromAuthoritativeVault();
      renderAll();
      if (res.ok) {
        showToast(`Moved selected files to "${targetFolder.name}".`, 'success');
      } else {
        showToast(res.error || 'Bulk move had verification issues.', 'error');
      }
    } catch (err) {
      showToast(err?.message || 'Bulk move failed.', 'error');
    }
  });

  document.getElementById('bulk-delete-btn')?.addEventListener('click', async () => {
    const count = selectedResourceIds.size;
    if (count === 0) return;
    const ok = await openConfirmDialog('Bulk Delete Resources?', `Delete ${count} selected resource(s) permanently from Firestore and their cloud files?`);
    if (ok) {
      await executeDeleteResources(Array.from(selectedResourceIds));
      showToast(`Deleted ${count} resource(s).`, 'info');
    }
  });

  document.getElementById('bulk-download-btn')?.addEventListener('click', async () => {
    const selected = resources.filter((r) => selectedResourceIds.has(r.id) && hasCloudBinary(r) && r.resourceType !== 'Note');
    if (selected.length === 0) {
      showToast('No downloadable cloud files in selection.', 'info');
      return;
    }
    for (const r of selected) {
      await previewCtrl.triggerDownload(r);
    }
  });

  // Upload & Drag/Drop (Both Modal and Inline Banner)
  document.getElementById('open-upload-btn')?.addEventListener('click', openUploadModal);
  document.getElementById('open-note-btn')?.addEventListener('click', () => openCreateNoteOrLinkModal('Note'));
  document.getElementById('open-link-btn')?.addEventListener('click', () => openCreateNoteOrLinkModal('Link'));
  document.getElementById('nl-type')?.addEventListener('change', toggleNoteLinkFields);
  document.getElementById('save-nl-btn')?.addEventListener('click', saveNoteOrLink);

  function setupDropTarget(el) {
    if (!el) return;
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      el.classList.add('drag-over');
    });
    el.addEventListener('dragleave', () => el.classList.remove('drag-over'));
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      el.classList.remove('drag-over');
      if (e.dataTransfer?.files?.length) {
        const targetFolder = getActiveFolderObject();
        uploadManager.enqueueFiles(e.dataTransfer.files, { folder: targetFolder });
      }
    });
  }

  setupDropTarget(document.getElementById('drop-zone'));
  setupDropTarget(document.getElementById('inline-drop-banner'));

  document.getElementById('inline-file-input')?.addEventListener('change', (e) => {
    if (e.target.files?.length) {
      uploadManager.enqueueFiles(e.target.files, { folder: getActiveFolderObject() });
      e.target.value = '';
    }
  });

  document.getElementById('modal-file-input')?.addEventListener('change', (e) => {
    if (!e.target.files?.length) return;
    const folderId = document.getElementById('upload-folder')?.value;
    const folderObj = folders.find((f) => f.id === folderId) || getActiveFolderObject();
    const tags = (document.getElementById('upload-tags')?.value || '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const allowDup = Boolean(document.getElementById('upload-allow-version')?.checked);

    uploadManager.enqueueFiles(e.target.files, { folder: folderObj, tags, allowDuplicateVersion: allowDup });
    e.target.value = '';
    document.getElementById('upload-modal').style.display = 'none';
  });

  document.getElementById('clear-queue-btn')?.addEventListener('click', () => uploadManager.clearCompleted());

  document.getElementById('failed-recovery-dismiss-btn')?.addEventListener('click', () => {
    failedBannerDismissed = true;
    renderFailedRecoveryBanner();
  });

  document.getElementById('single-repair-input')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    const targetId = pendingSingleRepairResourceId;
    pendingSingleRepairResourceId = null;
    e.target.value = '';
    if (!file || !targetId) return;
    const resObj = resources.find((r) => r.id === targetId);
    if (!resObj) return;
    const folderObj = folders.find((f) => f.id === resObj.folderId) || getActiveFolderObject();
    uploadManager.enqueueRepairUpload(file, resObj, folderObj);
  });

  document.getElementById('batch-repair-input')?.addEventListener('change', (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;
    const failedCandidates = resources.filter((r) => isResourceUploadFailedOrMissingBinary(r));
    let matchedCount = 0;
    const unmatchedFiles = [];

    for (const file of files) {
      const lowFile = file.name.toLowerCase();
      const baseNoExt = lowFile.replace(/\.[^.]+$/, '');
      const match = failedCandidates.find((r) => {
        const rf = (r.fileName || '').toLowerCase();
        const rt = (r.title || '').toLowerCase();
        return rf === lowFile || rt === baseNoExt || rt === lowFile;
      });
      if (match) {
        const folderObj = folders.find((f) => f.id === match.folderId) || getActiveFolderObject();
        uploadManager.enqueueRepairUpload(file, match, folderObj);
        matchedCount++;
      } else {
        unmatchedFiles.push(file);
      }
    }

    if (matchedCount > 0) {
      showToast(`Matched ${matchedCount} failed record(s) for in-place Google Drive recovery.`, 'success');
    }
    if (unmatchedFiles.length > 0) {
      showToast(
        `${unmatchedFiles.length} file(s) did not match a failed record filename — use "+ UPLOAD FILES" to add new resources.`,
        'info'
      );
    }
  });

  // Preview, Memory, Diagnostics, Attach Modals
  document.getElementById('preview-close-btn')?.addEventListener('click', () => previewCtrl.closePreview());
  document.getElementById('open-memory-btn')?.addEventListener('click', () => {
    mimiCtrl.renderMemoryList();
    document.getElementById('memory-modal').style.display = 'flex';
  });
  document.getElementById('mimi-diag-pill')?.addEventListener('click', openDiagnosticsModal);
  document.getElementById('open-diag-btn')?.addEventListener('click', openDiagnosticsModal);
  document.getElementById('mimi-attach-btn')?.addEventListener('click', openMimiAttachModal);

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById(btn.dataset.closeModal).style.display = 'none';
    });
  });

  renderAll();
});
