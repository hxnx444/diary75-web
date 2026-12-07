export function isWebDownloadUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

export function isAndroidLocalUri(url) {
  return typeof url === 'string' && /^(content|file):\/\//i.test(url.trim());
}

export function inferStorageProvider(resource = {}) {
  if (
    resource.storageProvider &&
    ['google_drive', 'firebase_storage', 'url', 'android_local', 'none'].includes(
      resource.storageProvider
    )
  ) {
    return resource.storageProvider;
  }
  if (resource.driveFileId) return 'google_drive';
  if (resource.storagePath) return 'firebase_storage';
  if (isWebDownloadUrl(resource.urlOrUri)) return 'url';
  if (isAndroidLocalUri(resource.urlOrUri)) return 'android_local';
  return 'none';
}

export function hasCloudBinary(resource = {}) {
  if (
    resource.uploadStatus === 'failed' &&
    !resource.driveFileId &&
    !isWebDownloadUrl(resource.urlOrUri)
  ) {
    return false;
  }
  return Boolean(
    resource.driveFileId ||
      resource.storagePath ||
      isWebDownloadUrl(resource.urlOrUri) ||
      resource.resourceType === 'Note'
  );
}

export function isResourceUploadFailedOrMissingBinary(resource = {}) {
  if (resource.uploadStatus === 'failed' && !resource.driveFileId) return true;
  const type = resource.resourceType || '';
  if (type === 'Note' || type === 'Link') return false;
  return Boolean(
    !resource.driveFileId &&
      !resource.storagePath &&
      !isWebDownloadUrl(resource.urlOrUri) &&
      !isAndroidLocalUri(resource.urlOrUri)
  );
}

// Convert web resource to Android-compatible ResourceItemEntity shape while preserving unknown Android fields & Drive metadata
export function toAndroidCompatibleResource(r = {}) {
  const tagsArr = Array.isArray(r.tags)
    ? r.tags
    : String(r.tagsCsv || '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);

  const inferredProvider = inferStorageProvider(r);

  return {
    ...r,
    id: r.id,
    title: r.title || r.fileName || 'Untitled Resource',
    resourceType: r.resourceType || 'Document',
    category: r.category || r.folderName || 'General',
    folderName: r.folderName || 'General',
    folderId: r.folderId || 'folder_general',
    tagsCsv: tagsArr.join(','),
    tags: tagsArr,
    urlOrUri: r.urlOrUri || '',
    summaryNotes: r.summaryNotes || '',
    allowMimiAccess: r.allowMimiAccess !== false,
    isFavorite: Boolean(r.isFavorite),
    createdAt: Number(r.createdAt) || Date.now(),
    updatedAt: Number(r.updatedAt) || Number(r.createdAt) || Date.now(),
    storageProvider: inferredProvider,
    storagePath: r.storagePath || '',
    driveFileId: r.driveFileId || '',
    driveFolderId: r.driveFolderId || '',
    driveWebViewLink: r.driveWebViewLink || '',
    fileName: r.fileName || '',
    mimeType: r.mimeType || '',
    fileExtension: r.fileExtension || '',
    sizeBytes: Number(r.sizeBytes) || 0,
    uploadStatus: r.uploadStatus || 'completed',
    extractionStatus: r.extractionStatus || 'none',
    extractionError: r.extractionError || '',
  };
}

export function parseVaultPayloadJson(payloadJson) {
  if (payloadJson === undefined || payloadJson === null || payloadJson === '') {
    return {};
  }
  if (typeof payloadJson !== 'string') {
    throw new Error('Invalid diary_vault payloadJson type.');
  }
  let parsed;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    throw new Error('Could not parse diary_vault JSON payload. Refusing to overwrite cloud data.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Unexpected diary_vault payloadJson structure. Refusing to overwrite cloud data.');
  }
  return parsed;
}

export function mergeVaultPayload(latestCloudPayload = {}, ops = {}) {
  const base =
    latestCloudPayload && typeof latestCloudPayload === 'object' && !Array.isArray(latestCloudPayload)
      ? latestCloudPayload
      : {};

  const cloudResources = Array.isArray(base.resources) ? base.resources : [];
  const cloudFolders = Array.isArray(base.folders) ? base.folders : [];

  // Legacy full-array safety check: never let an accidental empty local list erase non-empty cloud resources
  if (
    Array.isArray(ops.replaceAllResources) &&
    ops.replaceAllResources.length === 0 &&
    cloudResources.length > 0 &&
    ops.allowEmptyOverwrite !== true
  ) {
    throw new Error(
      'Refusing to overwrite existing cloud resources with an empty local resource list.'
    );
  }

  // Merge resources preserving unknown top-level and per-item Android fields
  const resourceMap = new Map();
  for (const item of cloudResources) {
    if (!item || !item.id) continue;
    const norm = toAndroidCompatibleResource(item);
    const existing = resourceMap.get(norm.id);
    if (!existing || norm.updatedAt >= existing.updatedAt) {
      resourceMap.set(norm.id, existing ? { ...existing, ...norm } : norm);
    }
  }

  if (Array.isArray(ops.replaceAllResources)) {
    const incomingIds = new Set();
    for (const item of ops.replaceAllResources) {
      if (!item || !item.id) continue;
      incomingIds.add(item.id);
      const norm = toAndroidCompatibleResource(item);
      const existing = resourceMap.get(norm.id);
      if (!existing) {
        resourceMap.set(norm.id, norm);
      } else if (norm.updatedAt >= existing.updatedAt) {
        resourceMap.set(norm.id, {
          ...existing,
          ...norm,
          storagePath: norm.storagePath || existing.storagePath || '',
        });
      }
    }
    if (ops.pruneMissingResources === true) {
      for (const id of Array.from(resourceMap.keys())) {
        if (!incomingIds.has(id)) {
          resourceMap.delete(id);
        }
      }
    }
  }

  const deleteRequestedAt = Number(ops.deleteRequestedAt) || 0;
  if (Array.isArray(ops.deleteResourceIds)) {
    for (const delId of ops.deleteResourceIds) {
      if (!delId) continue;
      const existing = resourceMap.get(delId);
      if (existing && deleteRequestedAt > 0 && existing.updatedAt > deleteRequestedAt) {
        // Keep newer concurrent edit instead of blind deletion
        continue;
      }
      resourceMap.delete(delId);
    }
  }

  if (Array.isArray(ops.upsertResources)) {
    for (const item of ops.upsertResources) {
      if (!item || !item.id) continue;
      const norm = toAndroidCompatibleResource(item);
      const existing = resourceMap.get(norm.id);
      if (!existing) {
        resourceMap.set(norm.id, norm);
      } else if (norm.updatedAt >= existing.updatedAt) {
        resourceMap.set(norm.id, {
          ...existing,
          ...norm,
          storagePath: norm.storagePath || existing.storagePath || '',
        });
      }
    }
  }

  // Merge folders preserving unknown fields and concurrent Android folders
  const folderMap = new Map();
  for (const f of cloudFolders) {
    if (!f || !f.id || !f.name) continue;
    const prev = folderMap.get(f.id);
    if (!prev || (Number(f.updatedAt) || 0) >= (Number(prev.updatedAt) || 0)) {
      folderMap.set(f.id, prev ? { ...prev, ...f } : { ...f });
    }
  }

  if (Array.isArray(ops.replaceAllFolders)) {
    for (const f of ops.replaceAllFolders) {
      if (!f || !f.id || !f.name) continue;
      const prev = folderMap.get(f.id);
      if (!prev || (Number(f.updatedAt) || 0) >= (Number(prev.updatedAt) || 0)) {
        folderMap.set(f.id, prev ? { ...prev, ...f } : { ...f });
      }
    }
  }

  if (Array.isArray(ops.deleteFolderIds)) {
    for (const fId of ops.deleteFolderIds) {
      if (!fId || fId === 'folder_general') continue;
      const existing = folderMap.get(fId);
      if (existing && deleteRequestedAt > 0 && (Number(existing.updatedAt) || 0) > deleteRequestedAt) {
        continue;
      }
      folderMap.delete(fId);
    }
  }

  if (Array.isArray(ops.upsertFolders)) {
    for (const f of ops.upsertFolders) {
      if (!f || !f.id || !f.name) continue;
      const prev = folderMap.get(f.id);
      if (!prev || (Number(f.updatedAt) || 0) >= (Number(prev.updatedAt) || 0)) {
        folderMap.set(f.id, prev ? { ...prev, ...f } : { ...f });
      }
    }
  }

  // Ensure folder_general is always present
  if (!folderMap.has('folder_general')) {
    folderMap.set('folder_general', {
      id: 'folder_general',
      name: 'General',
      parentId: null,
      icon: '📁',
      description: 'Default workspace collection',
      createdAt: Number(base.exportedAt) || Date.now(),
      updatedAt: Number(base.exportedAt) || Date.now(),
    });
  }

  // Ensure any folder referenced by resources exists in folderMap so resources never become orphaned
  for (const r of resourceMap.values()) {
    if (r.folderId && !folderMap.has(r.folderId)) {
      folderMap.set(r.folderId, {
        id: r.folderId,
        name: r.folderName || r.category || 'General',
        parentId: null,
        icon: '📁',
        description: 'Synced collection',
        createdAt: r.createdAt || Date.now(),
        updatedAt: r.updatedAt || Date.now(),
      });
    }
  }

  const nextPayload = {
    ...base,
    app: base.app || 'Diary75',
    schemaVersion: Math.max(Number(base.schemaVersion) || 5, 5),
    exportedAt: Number(ops.nowMs) || Date.now(),
    resources: Array.from(resourceMap.values()),
  };

  const resolvedDriveRoot = ops.driveRootFolderId || base.driveRootFolderId || '';
  if (resolvedDriveRoot) {
    nextPayload.driveRootFolderId = resolvedDriveRoot;
  }

  if (folderMap.size > 0 || Array.isArray(base.folders)) {
    nextPayload.folders = Array.from(folderMap.values());
  }

  return nextPayload;
}

export function advanceMonotonicTimestamp(prevMs = 0, nowMs = Date.now()) {
  const prev = Number(prevMs) || 0;
  const now = Number(nowMs) || Date.now();
  return prev >= now ? prev + 1 : now;
}

export function mergeVaultSummary(latestSummary = {}, nextPayload = {}) {
  const safeBase =
    latestSummary && typeof latestSummary === 'object' && !Array.isArray(latestSummary)
      ? latestSummary
      : {};
  const nextSummary = {
    ...safeBase,
    resources: Array.isArray(nextPayload.resources) ? nextPayload.resources.length : 0,
  };
  if (Array.isArray(nextPayload.folders)) {
    nextSummary.folders = nextPayload.folders.length;
  }
  return nextSummary;
}

export function hasMeaningfulDeltaOps(deltaOps = {}) {
  return Boolean(
    deltaOps.upsertResources?.length ||
      deltaOps.deleteResourceIds?.length ||
      deltaOps.upsertFolders?.length ||
      deltaOps.deleteFolderIds?.length ||
      deltaOps.replaceAllResources?.length ||
      deltaOps.replaceAllFolders?.length ||
      deltaOps.driveRootFolderId
  );
}

export async function runVaultDeltaTransaction({
  uid,
  getSnapshot,
  writeSnapshot,
  deltaOps = {},
  nowMs = Date.now(),
}) {
  if (!uid) throw new Error('Sign in with Google to save to Firestore.');

  const snap = await getSnapshot();
  const exists = Boolean(snap?.exists);
  const latestData = exists && snap?.data ? snap.data : {};

  if (!exists && !hasMeaningfulDeltaOps(deltaOps)) {
    return { skipped: true, reason: 'EMPTY_INITIAL_NOOP' };
  }

  const latestPayload = exists ? parseVaultPayloadJson(latestData.payloadJson) : {};
  const fullPayload = mergeVaultPayload(latestPayload, { ...deltaOps, nowMs });
  const nextSummary = mergeVaultSummary(latestData.summary, fullPayload);

  const resultResMap = new Map((fullPayload.resources || []).map((r) => [r.id, r]));
  const resultFolderMap = new Map((fullPayload.folders || []).map((f) => [f.id, f]));
  const appliedResourceIds = [];
  const skippedResourceIds = [];
  for (const req of deltaOps.upsertResources || []) {
    if (!req?.id) continue;
    const saved = resultResMap.get(req.id);
    if (saved && (Number(saved.updatedAt) || 0) === (Number(req.updatedAt) || Number(req.createdAt) || 0)) {
      appliedResourceIds.push(req.id);
    } else if (saved && (Number(saved.updatedAt) || 0) > (Number(req.updatedAt) || 0)) {
      skippedResourceIds.push(req.id);
    } else if (saved) {
      appliedResourceIds.push(req.id);
    } else {
      skippedResourceIds.push(req.id);
    }
  }
  const appliedFolderIds = [];
  const skippedFolderIds = [];
  for (const req of deltaOps.upsertFolders || []) {
    if (!req?.id) continue;
    const saved = resultFolderMap.get(req.id);
    if (saved && (Number(saved.updatedAt) || 0) > (Number(req.updatedAt) || 0)) {
      skippedFolderIds.push(req.id);
    } else if (saved) {
      appliedFolderIds.push(req.id);
    } else {
      skippedFolderIds.push(req.id);
    }
  }

  const vaultDoc = {
    userId: uid,
    lastUpdatedEpochMs: nowMs,
    payloadJson: JSON.stringify(fullPayload),
    serverTime: new Date(nowMs).toISOString(),
    summary: nextSummary,
  };

  await writeSnapshot(vaultDoc);

  return {
    skipped: false,
    vaultDoc,
    fullPayload,
    appliedResourceIds,
    skippedResourceIds,
    appliedFolderIds,
    skippedFolderIds,
  };
}
