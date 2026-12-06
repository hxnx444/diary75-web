import { findFolderByNameOrId } from './folder-tree.js';
import { toAndroidCompatibleResource } from './vault-sync.js';

export function generateActivityId() {
  return `act_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

export function generateSecureOperationId() {
  const buf = new Uint8Array(16);
  crypto.getRandomValues(buf);
  const hex = Array.from(buf).map((b) => b.toString(16).padStart(2, '0')).join('');
  return `op_${Date.now()}_${hex}`;
}

export async function computeCanonicalStateHash(actionType, affectedResourceIds = [], targetFolderIds = [], resources = []) {
  if (!actionType) throw new Error('Action type required for state hashing.');
  const sortedResIds = [...affectedResourceIds].sort();
  const sortedFolderIds = [...targetFolderIds].sort();

  const resourceVersions = sortedResIds.map((id) => {
    const r = resources.find((item) => item && item.id === id);
    if (!r) {
      throw new Error(`Fail-closed: Resource "${id}" not found for state hashing.`);
    }
    const versionKey = Number(r.updatedAt) || Number(r.createdAt) || 0;
    const checksum = String(r.checksum || r.localChecksum || '');
    if (!r.id || !versionKey) {
      throw new Error(`Fail-closed: Missing critical version metadata for resource "${id}".`);
    }
    return `${r.id}:${versionKey}:${checksum}`;
  });

  const payloadStr = JSON.stringify({
    actionType,
    sortedResIds,
    sortedFolderIds,
    resourceVersions,
  });

  const encoder = new TextEncoder();
  const data = encoder.encode(payloadStr);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

const VALID_STATE_TRANSITIONS = {
  PLANNED: ['AWAITING_CONFIRMATION', 'EXECUTING', 'CANCELLED', 'EXPIRED'],
  AWAITING_CONFIRMATION: ['EXECUTING', 'CANCELLED', 'EXPIRED'],
  EXECUTING: ['VERIFYING', 'RECOVERY_REQUIRED', 'FAILED'],
  VERIFYING: ['COMPLETED', 'PARTIALLY_COMPLETED', 'RECOVERY_REQUIRED', 'FAILED'],
  COMPLETED: [],
  PARTIALLY_COMPLETED: ['RECOVERY_REQUIRED'],
  RECOVERY_REQUIRED: ['COMPLETED', 'FAILED'],
  FAILED: [],
  CANCELLED: [],
  EXPIRED: [],
};

export function validateStateTransition(currentState, nextState) {
  const allowed = VALID_STATE_TRANSITIONS[currentState] || [];
  if (!allowed.includes(nextState)) {
    throw new Error(`Invalid state transition from "${currentState}" to "${nextState}".`);
  }
  return true;
}

export function resolveTargetFolder(folders, query, contextParentId = null) {
  return findFolderByNameOrId(folders, query, contextParentId);
}

// Pre-flight planning: validates all targets, detects ambiguities, and compiles beforeState
export function buildOrganizationPlan({
  existingResources = [],
  existingFolders = [],
  foldersToCreate = [],
  moves = [],
  planSummary = '',
}) {
  const errors = [];
  const foldersPool = [...existingFolders];
  const plannedFolders = [];
  const now = Date.now();

  // 1. Resolve folders to create
  let folderSeq = 0;
  for (const req of foldersToCreate || []) {
    const rawName = String(req?.name || '').trim();
    if (!rawName) {
      errors.push('Folder creation requested with an empty name.');
      continue;
    }

    let parentId = null;
    let parentName = '';
    if (req.parentFolderNameOrId) {
      const parent = resolveTargetFolder(foldersPool, req.parentFolderNameOrId);
      if (parent) {
        parentId = parent.id;
        parentName = parent.name;
      } else {
        errors.push(
          `Parent folder "${req.parentFolderNameOrId}" for new folder "${rawName}" could not be resolved. Creation aborted to prevent misplaced root folders.`
        );
        continue;
      }
    }

    // Check if folder already exists under this parent
    const duplicate = foldersPool.find(
      (f) => f.name.toLowerCase() === rawName.toLowerCase() && (f.parentId || null) === (parentId || null)
    );
    if (duplicate) {
      // Reuse existing folder
      continue;
    }

    const folderId = `folder_${now + folderSeq}_${Math.random().toString(36).slice(2, 6)}`;
    folderSeq++;
    const newFolder = {
      id: folderId,
      name: rawName,
      parentId,
      parentName,
      description: String(req.description || '').trim(),
      icon: String(req.icon || '📁').trim() || '📁',
      createdAt: now + folderSeq,
      updatedAt: now + folderSeq,
      driveFolderId: '',
    };
    plannedFolders.push(newFolder);
    foldersPool.push(newFolder);
  }

  // 2. Resolve moves
  const plannedMoves = [];
  const resourceAssignmentsBefore = [];
  const plannedResourceIds = new Set();

  for (const m of moves || []) {
    const rawIdOrTitle = String(m?.resourceId || m?.resourceIdOrTitle || m?.title || '').trim();
    if (!rawIdOrTitle) {
      errors.push('Move requested without a resource identifier.');
      continue;
    }

    // Match resource by exact ID, or title, or fileName
    const matches = existingResources.filter(
      (r) =>
        r &&
        (r.id === rawIdOrTitle ||
          (r.title || '').toLowerCase() === rawIdOrTitle.toLowerCase() ||
          (r.fileName || '').toLowerCase() === rawIdOrTitle.toLowerCase())
    );

    if (matches.length === 0) {
      errors.push(`Resource "${rawIdOrTitle}" was not found in the library.`);
      continue;
    }

    if (matches.length > 1 && !matches.some((r) => r.id === rawIdOrTitle)) {
      errors.push(
        `Resource identifier "${rawIdOrTitle}" is ambiguous (matches ${matches.length} resources: ${matches.map((m) => `"${m.title}" [id: ${m.id}]`).join(', ')}). Specify exact resourceId.`
      );
      continue;
    }

    const targetResource = matches.find((r) => r.id === rawIdOrTitle) || matches[0];

    if (plannedResourceIds.has(targetResource.id)) {
      errors.push(`Resource "${targetResource.title}" (${targetResource.id}) was specified in multiple move requests.`);
      continue;
    }
    plannedResourceIds.add(targetResource.id);

    const targetFolderQuery = String(m?.targetFolderIdOrName || m?.targetFolder || '').trim();
    if (!targetFolderQuery) {
      errors.push(`No target folder specified for resource "${targetResource.title}".`);
      continue;
    }

    // Check if target folder query is ambiguous (matches multiple folders with same name under different parents)
    const folderMatches = foldersPool.filter(
      (f) =>
        f &&
        (f.id === targetFolderQuery ||
          f.name.toLowerCase() === targetFolderQuery.toLowerCase() ||
          f.name.toLowerCase().replace(/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/gu, '').trim() ===
            targetFolderQuery.toLowerCase().replace(/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/gu, '').trim())
    );
    if (
      folderMatches.length > 1 &&
      !folderMatches.some((f) => f.id === targetFolderQuery) &&
      !targetFolderQuery.includes('/') &&
      !targetFolderQuery.includes('>')
    ) {
      errors.push(
        `Target folder "${targetFolderQuery}" for resource "${targetResource.title}" is ambiguous (exists under multiple locations: ${folderMatches.map((f) => `"${f.name}" [id: ${f.id}]`).join(', ')}). Specify full path (e.g. "Parent / ${targetFolderQuery}") or folder ID.`
      );
      continue;
    }

    const destFolder = resolveTargetFolder(foldersPool, targetFolderQuery);
    if (!destFolder) {
      errors.push(
        `Target folder "${targetFolderQuery}" for resource "${targetResource.title}" could not be resolved.`
      );
      continue;
    }

    plannedMoves.push({
      resourceId: targetResource.id,
      title: targetResource.title,
      fileName: targetResource.fileName || '',
      driveFileId: targetResource.driveFileId || '',
      fromFolderId: targetResource.folderId || 'folder_general',
      fromFolderName: targetResource.folderName || 'General',
      toFolderId: destFolder.id,
      toFolderName: destFolder.name,
    });

    resourceAssignmentsBefore.push({
      resourceId: targetResource.id,
      title: targetResource.title,
      previousFolderId: targetResource.folderId || 'folder_general',
      previousFolderName: targetResource.folderName || 'General',
      driveFileId: targetResource.driveFileId || '',
      updatedAt: targetResource.updatedAt || targetResource.createdAt || now,
    });
  }

  const summary =
    planSummary ||
    `Organize ${plannedMoves.length} resource(s) across ${plannedFolders.length} new folder(s).`;

  const beforeState = {
    capturedAt: now,
    existingFolderCount: existingFolders.length,
    existingResourceCount: existingResources.length,
    existingFolderIds: existingFolders.map((f) => f.id),
    resourceAssignments: resourceAssignmentsBefore,
  };

  return {
    valid: errors.length === 0,
    errors,
    planSummary: summary,
    foldersToCreate: plannedFolders,
    moves: plannedMoves,
    beforeState,
  };
}

// Post-execution verification against authoritative Firestore state
export function verifyOrganizationResults({
  authoritativeVaultBefore,
  authoritativeVaultAfter,
  plan,
  executedFolders = [],
  executedMoves = [],
}) {
  const issues = [];
  const afterResources = Array.isArray(authoritativeVaultAfter?.resources)
    ? authoritativeVaultAfter.resources
    : [];
  const afterFolders = Array.isArray(authoritativeVaultAfter?.folders)
    ? authoritativeVaultAfter.folders
    : [];

  const resourceMap = new Map(afterResources.map((r) => [r.id, r]));
  const folderMap = new Map(afterFolders.map((f) => [f.id, f]));

  // 1. Verify every created folder exists in Firestore
  let foldersVerified = 0;
  for (const f of executedFolders) {
    if (!folderMap.has(f.id)) {
      issues.push(`Created folder "${f.name}" (${f.id}) is missing from authoritative Firestore vault.`);
    } else {
      foldersVerified++;
    }
  }

  // 2. Verify every moved resource has the expected folderId and folderName
  let resourcesVerified = 0;
  let driveFilesPreserved = true;
  for (const m of executedMoves) {
    const afterRes = resourceMap.get(m.resourceId);
    if (!afterRes) {
      issues.push(`Moved resource "${m.title}" (${m.resourceId}) is missing from authoritative Firestore vault.`);
      continue;
    }

    if (afterRes.folderId !== m.toFolderId) {
      issues.push(
        `Resource "${m.title}" has folderId "${afterRes.folderId}", expected "${m.toFolderId}".`
      );
    } else {
      resourcesVerified++;
    }

    // Verify original driveFileId was never modified or cleared
    if (m.driveFileId && afterRes.driveFileId !== m.driveFileId) {
      driveFilesPreserved = false;
      issues.push(
        `Resource "${m.title}" driveFileId changed from "${m.driveFileId}" to "${afterRes.driveFileId}".`
      );
    }
  }

  // 3. Verify Android top-level payload keys remain intact
  let androidDataIntact = true;
  const beforePayload = authoritativeVaultBefore?.rawPayload || {};
  const afterPayload = authoritativeVaultAfter?.rawPayload || {};
  const checkKeys = [
    'habits',
    'salahLogs',
    'plannerTasks',
    'journalEntries',
    'wellness',
    'universityProgress',
    'settings',
  ];
  for (const k of checkKeys) {
    if (beforePayload[k] !== undefined) {
      const beforeStr = JSON.stringify(beforePayload[k]);
      const afterStr = JSON.stringify(afterPayload[k]);
      if (beforeStr !== afterStr) {
        androidDataIntact = false;
        issues.push(`Android section "${k}" was modified during organization!`);
      }
    }
  }

  // 4. Verify extracted document contents and metadata remain available
  let extractedContentsPreserved = true;
  const beforeResources = Array.isArray(authoritativeVaultBefore?.resources)
    ? authoritativeVaultBefore.resources
    : [];
  const beforeResourceMap = new Map(beforeResources.map((r) => [r.id, r]));

  for (const m of executedMoves) {
    const afterRes = resourceMap.get(m.resourceId);
    const beforeRes = beforeResourceMap.get(m.resourceId);
    if (beforeRes && afterRes) {
      if (beforeRes.extractionStatus === 'extracted' && afterRes.extractionStatus !== 'extracted') {
        extractedContentsPreserved = false;
        issues.push(
          `Resource "${m.title}" lost extracted status (was 'extracted', now '${afterRes.extractionStatus}').`
        );
      }
      if (beforeRes.summaryNotes && !afterRes.summaryNotes) {
        extractedContentsPreserved = false;
        issues.push(`Resource "${m.title}" lost summary notes during organization.`);
      }
    }
  }

  return {
    verified: issues.length === 0,
    foldersVerified,
    resourcesVerified,
    driveFilesPreserved,
    extractedContentsPreserved,
    androidDataIntact,
    issues,
  };
}

// Executes a complete, verified safe bulk organization operation with durable activity tracking
export async function executeSafeOrganization({
  uid,
  conversationId = '',
  plan,
  getAuthoritativeVault,
  commitVaultDelta,
  upsertResourceRecord,
  saveActivityRecord,
  moveDriveFile = null,
  driveTokenValid = false,
}) {
  if (!uid) throw new Error('Sign in with Google to organize resources.');
  if (!plan) throw new Error('Organization plan is required.');

  const activityId = generateActivityId();
  const now = Date.now();

  if (!plan.valid) {
    const failedRecord = {
      activityId,
      conversationId,
      operationType: 'organization',
      timestamp: now,
      status: 'failed',
      summary: plan.planSummary || 'Bulk organization plan validation failed',
      affectedResourceIds: (plan.moves || []).map((m) => m.resourceId),
      affectedFolderIds: (plan.foldersToCreate || []).map((f) => f.id),
      beforeState: plan.beforeState || {},
      afterState: {},
      successfulOperations: [],
      failedOperations: plan.errors || ['Plan validation failed'],
      verificationResults: { verified: false, issues: plan.errors },
      errorDetails: plan.errors.join('; '),
    };
    await saveActivityRecord(uid, failedRecord).catch(() => {});
    return {
      ok: false,
      activityId,
      error: `Plan validation failed: ${plan.errors.join('; ')}`,
      activity: failedRecord,
    };
  }

  // Step 1: Pre-flight authoritative read
  const serverVaultBefore = await getAuthoritativeVault(uid);
  const serverResources = Array.isArray(serverVaultBefore?.resources) ? serverVaultBefore.resources : [];
  const serverResourceMap = new Map(serverResources.map((r) => [r.id, r]));

  // Verify all resources in plan exist in the authoritative database
  const missingOnServer = plan.moves.filter((m) => !serverResourceMap.has(m.resourceId));
  if (missingOnServer.length > 0) {
    const missingNames = missingOnServer.map((m) => `"${m.title}" (${m.resourceId})`).join(', ');
    const errMsg = `Pre-flight check failed: resource(s) ${missingNames} do not exist in authoritative cloud library. Operation aborted.`;
    const failedRecord = {
      activityId,
      conversationId,
      operationType: 'organization',
      timestamp: now,
      status: 'failed',
      summary: plan.planSummary,
      affectedResourceIds: plan.moves.map((m) => m.resourceId),
      affectedFolderIds: plan.foldersToCreate.map((f) => f.id),
      beforeState: plan.beforeState,
      afterState: {},
      successfulOperations: [],
      failedOperations: [errMsg],
      verificationResults: { verified: false, issues: [errMsg] },
      errorDetails: errMsg,
    };
    await saveActivityRecord(uid, failedRecord).catch(() => {});
    return { ok: false, activityId, error: errMsg, activity: failedRecord };
  }

  // Step 2: Record initial activity state as in_progress
  const inProgressActivity = {
    activityId,
    conversationId,
    operationType: 'organization',
    timestamp: now,
    status: 'in_progress',
    summary: plan.planSummary,
    affectedResourceIds: plan.moves.map((m) => m.resourceId),
    affectedFolderIds: plan.foldersToCreate.map((f) => f.id),
    beforeState: plan.beforeState,
    afterState: {},
    successfulOperations: [],
    failedOperations: [],
    verificationResults: {},
    errorDetails: '',
  };
  await saveActivityRecord(uid, inProgressActivity).catch((err) => {
    console.warn('Initial activity log notice:', err);
  });

  const successfulOperations = [];
  const failedOperations = [];
  const executedFolders = [];
  const executedMoves = [];
  const updatedResources = [];

  try {
    // Step 3: Create folders in transactional vault delta
    if (plan.foldersToCreate.length > 0) {
      const folderDelta = {
        upsertFolders: plan.foldersToCreate.map((f) => ({
          id: f.id,
          name: f.name,
          parentId: f.parentId || null,
          icon: f.icon || '📁',
          description: f.description || '',
          driveFolderId: f.driveFolderId || '',
          createdAt: f.createdAt || now,
          updatedAt: f.updatedAt || now,
        })),
      };
      await commitVaultDelta(uid, folderDelta);
      for (const f of plan.foldersToCreate) {
        executedFolders.push(f);
        successfulOperations.push({
          type: 'create_folder',
          folderId: f.id,
          name: f.name,
          parentId: f.parentId || null,
        });
      }
    }

    // Step 4: Move resources using ID-based transactional updates
    if (plan.moves.length > 0) {
      for (const move of plan.moves) {
        const rawRes = serverResourceMap.get(move.resourceId);
        if (!rawRes) continue;

        // Preserve 100% of existing resource fields and Android keys
        const updated = toAndroidCompatibleResource({
          ...rawRes,
          folderId: move.toFolderId,
          folderName: move.toFolderName,
          category: move.toFolderName,
          updatedAt: Date.now(),
        });

        // If Drive token is available, attempt Drive folder parent update (never delete!)
        if (driveTokenValid && typeof moveDriveFile === 'function' && updated.driveFileId) {
          try {
            await moveDriveFile(updated.driveFileId, move.toFolderId, rawRes.folderId || '');
          } catch (driveErr) {
            console.warn(`Drive move notice for "${updated.title}":`, driveErr?.message || driveErr);
            // Drive move warning is non-fatal; metadata update proceeds safely
          }
        }

        updatedResources.push(updated);
        executedMoves.push(move);
        successfulOperations.push({
          type: 'move_resource',
          resourceId: move.resourceId,
          title: move.title,
          fromFolder: move.fromFolderName,
          toFolder: move.toFolderName,
        });

        // Update individual resource record subcollection document
        if (typeof upsertResourceRecord === 'function') {
          await upsertResourceRecord(uid, updated).catch((err) => {
            console.warn('Subcollection record notice:', err);
          });
        }
      }

      await commitVaultDelta(uid, { upsertResources: updatedResources });
    }

    // Step 5: Post-execution authoritative verification
    const serverVaultAfter = await getAuthoritativeVault(uid);
    const verificationResults = verifyOrganizationResults({
      authoritativeVaultBefore: serverVaultBefore,
      authoritativeVaultAfter: serverVaultAfter,
      plan,
      executedFolders,
      executedMoves,
    });

    const finalStatus = verificationResults.verified
      ? 'success'
      : successfulOperations.length > 0
        ? 'partial'
        : 'failed';

    const finalizedActivity = {
      activityId,
      conversationId,
      operationType: 'organization',
      timestamp: now,
      status: finalStatus,
      summary: plan.planSummary,
      affectedResourceIds: plan.moves.map((m) => m.resourceId),
      affectedFolderIds: plan.foldersToCreate.map((f) => f.id),
      beforeState: plan.beforeState,
      afterState: {
        completedAt: Date.now(),
        folderCount: (serverVaultAfter?.folders || []).length,
        resourceCount: (serverVaultAfter?.resources || []).length,
        movedResources: executedMoves.map((m) => ({
          resourceId: m.resourceId,
          title: m.title,
          toFolderId: m.toFolderId,
          toFolderName: m.toFolderName,
        })),
      },
      successfulOperations,
      failedOperations,
      verificationResults,
      errorDetails: verificationResults.issues.join('; '),
    };

    await saveActivityRecord(uid, finalizedActivity);

    return {
      ok: verificationResults.verified,
      activityId,
      activity: finalizedActivity,
      verificationResults,
      executedFolders,
      executedMoves,
      updatedResources,
    };
  } catch (err) {
    const errorDetails = err?.message || 'Organization execution failed.';
    failedOperations.push(errorDetails);

    const errorActivity = {
      activityId,
      conversationId,
      operationType: 'organization',
      timestamp: now,
      status: successfulOperations.length > 0 ? 'partial' : 'failed',
      summary: plan.planSummary,
      affectedResourceIds: plan.moves.map((m) => m.resourceId),
      affectedFolderIds: plan.foldersToCreate.map((f) => f.id),
      beforeState: plan.beforeState,
      afterState: {
        interruptedAt: Date.now(),
        movedResources: executedMoves,
      },
      successfulOperations,
      failedOperations,
      verificationResults: { verified: false, issues: [errorDetails] },
      errorDetails,
    };

    await saveActivityRecord(uid, errorActivity).catch(() => {});
    return {
      ok: false,
      activityId,
      error: errorDetails,
      activity: errorActivity,
      successfulOperations,
      failedOperations,
    };
  }
}

// Revert a past organization activity safely using its recorded beforeState
export async function revertOrganizationActivity({
  uid,
  activityId,
  getActivityRecord,
  getAuthoritativeVault,
  commitVaultDelta,
  upsertResourceRecord,
  saveActivityRecord,
}) {
  if (!uid || !activityId) throw new Error('Missing UID or activity ID for undo.');

  const originalActivity = await getActivityRecord(uid, activityId);
  if (!originalActivity) {
    throw new Error(`Activity record "${activityId}" not found.`);
  }

  const beforeAssignments = originalActivity.beforeState?.resourceAssignments;
  if (!Array.isArray(beforeAssignments) || beforeAssignments.length === 0) {
    throw new Error(`Activity record "${activityId}" does not contain reversible resource assignments.`);
  }

  const serverVault = await getAuthoritativeVault(uid);
  const resourceMap = new Map((serverVault?.resources || []).map((r) => [r.id, r]));

  const revertedResources = [];
  const successfulReverts = [];
  const failedReverts = [];

  for (const b of beforeAssignments) {
    const res = resourceMap.get(b.resourceId);
    if (!res) {
      failedReverts.push(`Resource "${b.title}" (${b.resourceId}) no longer exists.`);
      continue;
    }

    const reverted = toAndroidCompatibleResource({
      ...res,
      folderId: b.previousFolderId,
      folderName: b.previousFolderName,
      category: b.previousFolderName,
      updatedAt: Date.now(),
    });

    revertedResources.push(reverted);
    successfulReverts.push({
      resourceId: b.resourceId,
      title: b.title,
      revertedToFolder: b.previousFolderName,
    });

    if (typeof upsertResourceRecord === 'function') {
      await upsertResourceRecord(uid, reverted).catch(() => {});
    }
  }

  if (revertedResources.length > 0) {
    await commitVaultDelta(uid, { upsertResources: revertedResources });
  }

  const undoActivityId = generateActivityId();
  const undoRecord = {
    activityId: undoActivityId,
    conversationId: originalActivity.conversationId || '',
    operationType: 'undo_organization',
    timestamp: Date.now(),
    status: failedReverts.length === 0 ? 'success' : 'partial',
    summary: `Reverted organization activity "${activityId}" (${successfulReverts.length} resource(s) moved back)`,
    affectedResourceIds: successfulReverts.map((s) => s.resourceId),
    affectedFolderIds: originalActivity.affectedFolderIds || [],
    beforeState: { originalActivityId: activityId },
    afterState: { revertedAssignments: successfulReverts },
    successfulOperations: successfulReverts,
    failedOperations: failedReverts,
    verificationResults: { verified: failedReverts.length === 0 },
    errorDetails: failedReverts.join('; '),
  };

  await saveActivityRecord(uid, undoRecord).catch(() => {});

  return {
    ok: failedReverts.length === 0,
    undoActivityId,
    revertedCount: successfulReverts.length,
    failedCount: failedReverts.length,
    undoRecord,
  };
}

// Verifies general library integrity: checks for broken folder references and missing Drive IDs
export function verifyLibraryIntegrity({ authoritativeVault }) {
  const resources = Array.isArray(authoritativeVault?.resources) ? authoritativeVault.resources : [];
  const folders = Array.isArray(authoritativeVault?.folders) ? authoritativeVault.folders : [];

  const folderIdSet = new Set(folders.map((f) => f.id));
  const orphanResources = [];
  const missingBinaryCount = [];
  const noteCount = [];

  for (const r of resources) {
    if (r.folderId && !folderIdSet.has(r.folderId)) {
      orphanResources.push({ id: r.id, title: r.title, folderId: r.folderId });
    }
    if (r.resourceType === 'Note') {
      noteCount.push(r.id);
    } else if (!r.driveFileId && !r.storagePath && !r.urlOrUri) {
      missingBinaryCount.push(r.id);
    }
  }

  return {
    totalResources: resources.length,
    totalFolders: folders.length,
    notes: noteCount.length,
    orphanResources,
    missingBinaryCount: missingBinaryCount.length,
    healthy: orphanResources.length === 0,
  };
}

export async function executeManagedOperation({
  uid,
  conversationId = '',
  operationType = 'organization',
  plan,
  getAuthoritativeVault,
  commitVaultDelta,
  upsertResourceRecord,
  saveActivityRecord,
  consumeConfirmation = null,
  opId = null,
  moveDriveFile = null,
  driveTokenValid = false,
}) {
  if (!uid) throw new Error('Sign in with Google required for managed operations.');
  const operationId = opId || generateSecureOperationId();
  const activityId = generateActivityId();
  const now = Date.now();

  const payloadHash = await computeCanonicalStateHash(
    operationType,
    (plan?.moves || []).map((m) => m.resourceId),
    (plan?.foldersToCreate || []).map((f) => f.id),
    plan?.existingResources || []
  ).catch(() => 'hash_error');

  if (typeof consumeConfirmation === 'function') {
    try {
      validateStateTransition('PLANNED', 'AWAITING_CONFIRMATION');
      await consumeConfirmation(uid, operationId, operationType, plan?.moves?.map(m => m.resourceId), plan?.foldersToCreate?.map(f => f.id), payloadHash);
    } catch (err) {
      validateStateTransition('AWAITING_CONFIRMATION', 'FAILED');
      const failedRecord = {
        activityId,
        operationId,
        conversationId,
        operationType,
        payloadHash,
        status: 'FAILED',
        timestamp: now,
        summary: `Confirmation failed or expired for ${operationType}`,
        errorDetails: err?.message || 'Confirmation consumption failed.',
        verificationResults: { verified: false, issues: [err?.message] },
      };
      await saveActivityRecord(uid, failedRecord).catch(() => {});
      throw err;
    }
  }

  validateStateTransition('AWAITING_CONFIRMATION', 'EXECUTING');
  const executingRecord = {
    activityId,
    operationId,
    conversationId,
    operationType,
    payloadHash,
    status: 'EXECUTING',
    timestamp: now,
    startedAt: now,
    summary: plan?.planSummary || `Executing ${operationType}`,
    affectedResourceIds: (plan?.moves || []).map((m) => m.resourceId),
    affectedFolderIds: (plan?.foldersToCreate || []).map((f) => f.id),
    intendedSteps: plan?.moves?.map((m, idx) => ({ stepId: `step_${idx}`, action: 'move_resource', targetId: m.resourceId })) || [],
    executedSteps: [],
    firestoreStatus: 'pending',
    driveStatus: 'pending',
    beforeState: plan?.beforeState || {},
    afterState: {},
    verificationResults: {},
    recoveryRequired: false,
    errorDetails: '',
  };
  await saveActivityRecord(uid, executingRecord).catch(() => {});

  try {
    const result = await executeSafeOrganization({
      uid,
      conversationId,
      plan,
      getAuthoritativeVault,
      commitVaultDelta,
      upsertResourceRecord,
      saveActivityRecord,
      moveDriveFile,
      driveTokenValid,
    });

    validateStateTransition('EXECUTING', 'VERIFYING');
    const verifiedStatus = result.ok ? 'COMPLETED' : 'PARTIALLY_COMPLETED';
    validateStateTransition('VERIFYING', verifiedStatus);

    executingRecord.status = verifiedStatus;
    executingRecord.firestoreStatus = 'success';
    executingRecord.driveStatus = driveTokenValid ? 'success' : 'not_applicable';
    executingRecord.completedAt = Date.now();
    executingRecord.afterState = result.activity?.afterState || {};
    executingRecord.verificationResults = result.verificationResults || { verified: result.ok };
    executingRecord.executedSteps = executingRecord.intendedSteps.map((s) => ({ ...s, status: 'success', completedAt: Date.now() }));

    await saveActivityRecord(uid, executingRecord);
    return result;
  } catch (err) {
    executingRecord.status = 'RECOVERY_REQUIRED';
    executingRecord.recoveryRequired = true;
    executingRecord.recoveryReason = err?.message || 'Execution failed; authoritative state reconciliation required.';
    executingRecord.errorDetails = err?.message || 'Execution error.';
    executingRecord.firestoreStatus = 'failed';
    executingRecord.driveStatus = 'failed';
    await saveActivityRecord(uid, executingRecord).catch(() => {});
    throw err;
  }
}

