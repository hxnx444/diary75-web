import { findFolderByNameOrId, getDescendantFolderIds } from './folder-tree.js';
import { toAndroidCompatibleResource, advanceMonotonicTimestamp } from './vault-sync.js';

export const OPERATION_STATES = {
  PLANNED: 'PLANNED',
  AWAITING_CONFIRMATION: 'AWAITING_CONFIRMATION',
  EXECUTING: 'EXECUTING',
  VERIFYING: 'VERIFYING',
  RECOVERY_REQUIRED: 'RECOVERY_REQUIRED',
  RECOVERING: 'RECOVERING',
  COMPLETED: 'COMPLETED',
  PARTIALLY_COMPLETED: 'PARTIALLY_COMPLETED',
  FAILED: 'FAILED',
  CANCELLED: 'CANCELLED',
  EXPIRED: 'EXPIRED',
};

export const SUPPORTED_MODIFYING_OPERATIONS = new Set([
  'organization',
  'organize_resources',
  'create_folder',
  'move_resource',
  'delete_resource',
  'delete_folder',
  'undo_organization',
  'create_note',
  'save_study_summary',
  'add_tags',
  'toggle_favorite',
]);

export class DuplicateOperationError extends Error {
  constructor(reason, existingRecord = null) {
    const msg =
      reason === 'IN_PROGRESS'
        ? `Operation "${existingRecord?.operationId || existingRecord?.activityId}" is already executing.`
        : reason === 'PAYLOAD_HASH_MISMATCH'
          ? `Operation ID "${existingRecord?.operationId || existingRecord?.activityId}" already exists with a different payload hash.`
          : `Duplicate operation "${existingRecord?.operationId || existingRecord?.activityId}" rejected (${reason}).`;
    super(msg);
    this.name = 'DuplicateOperationError';
    this.code = `DUPLICATE_OPERATION_${reason}`;
    this.reason = reason;
    this.existingRecord = existingRecord;
  }
}

export function generateActivityId() {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint8Array(6);
    crypto.getRandomValues(buf);
    const hex = Array.from(buf).map((b) => b.toString(16).padStart(2, '0')).join('');
    return `act_${Date.now()}_${hex}`;
  }
  return `act_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

export function generateSecureOperationId() {
  const buf = new Uint8Array(16);
  crypto.getRandomValues(buf);
  const hex = Array.from(buf).map((b) => b.toString(16).padStart(2, '0')).join('');
  return `op_${Date.now()}_${hex}`;
}

export function normalizeOperationActionType(actionType = '') {
  if (actionType === 'organize_resources') return 'organization';
  return String(actionType || '').trim();
}

function getResourceIntegrityFingerprint(r) {
  if (r.checksum) return `chk:${String(r.checksum)}`;
  if (r.localChecksum) return `lchk:${String(r.localChecksum)}`;
  if (r.md5Checksum) return `md5:${String(r.md5Checksum)}`;
  if (r.driveFileId) return `drive:${String(r.driveFileId)}:${Number(r.sizeBytes) || 0}`;
  if (r.storagePath) return `storage:${String(r.storagePath)}:${Number(r.sizeBytes) || 0}`;
  if (r.resourceType === 'Note') return `note:${String(r.summaryNotes || '').length}:${Number(r.sizeBytes) || 0}`;
  return `meta:${String(r.fileName || '')}:${Number(r.sizeBytes) || 0}`;
}

export async function computeCanonicalStateHash(
  actionType,
  affectedResourceIds = [],
  targetFolderIds = [],
  resources = [],
  folders = null,
  extraPayload = null
) {
  if (!actionType) throw new Error('Fail-closed: Action type required for state hashing.');
  const canonicalAction = normalizeOperationActionType(actionType);
  const sortedResIds = [...new Set((affectedResourceIds || []).map(String).filter(Boolean))].sort();
  const sortedFolderIds = [...new Set((targetFolderIds || []).map(String).filter(Boolean))].sort();

  const resourceVersions = sortedResIds.map((id) => {
    const r = (resources || []).find((item) => item && item.id === id);
    if (!r) {
      throw new Error(`Fail-closed: Resource "${id}" not found for state hashing.`);
    }
    const versionKey = Number(r.updatedAt) || Number(r.createdAt) || 0;
    if (!r.id || !versionKey) {
      throw new Error(`Fail-closed: Missing critical version metadata (updatedAt/createdAt) for resource "${id}".`);
    }
    const fingerprint = getResourceIntegrityFingerprint(r);
    const mutableMeta = `${String(r.folderId || 'folder_general')}:${String(r.title || '')}:${String(r.tagsCsv || '')}:${Boolean(r.isFavorite)}`;
    return `${r.id}:${versionKey}:${fingerprint}:${mutableMeta}`;
  });

  const folderVersions = Array.isArray(folders)
    ? sortedFolderIds
        .map((fid) => {
          const f = folders.find((item) => item && item.id === fid);
          if (!f) return `${fid}:planned`;
          const fVer = Number(f.updatedAt) || Number(f.createdAt) || 0;
          return `${f.id}:${fVer}:${String(f.name || '')}:${String(f.parentId || '')}:${String(f.driveFolderId || '')}`;
        })
    : undefined;

  const hashBody = {
    actionType: canonicalAction,
    sortedResIds,
    sortedFolderIds,
    resourceVersions,
  };
  if (folderVersions !== undefined) {
    hashBody.folderVersions = folderVersions;
  }
  if (extraPayload !== null && extraPayload !== undefined) {
    hashBody.extraPayload = extraPayload;
  }

  const payloadStr = JSON.stringify(hashBody);
  const encoder = new TextEncoder();
  const data = encoder.encode(payloadStr);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function computeCanonicalRequestHash(
  actionType,
  affectedResourceIds = [],
  targetFolderIds = [],
  requestParams = null
) {
  if (!actionType) throw new Error('Fail-closed: Action type required for request hashing.');
  const hashBody = {
    actionType: normalizeOperationActionType(actionType),
    sortedResIds: [...new Set((affectedResourceIds || []).map(String).filter(Boolean))].sort(),
    sortedFolderIds: [...new Set((targetFolderIds || []).map(String).filter(Boolean))].sort(),
    ...(requestParams !== null && requestParams !== undefined ? { requestParams } : {}),
  };
  const data = new TextEncoder().encode(JSON.stringify(hashBody));
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

const VALID_STATE_TRANSITIONS = {
  PLANNED: ['AWAITING_CONFIRMATION', 'EXECUTING', 'CANCELLED', 'EXPIRED', 'FAILED'],
  AWAITING_CONFIRMATION: ['EXECUTING', 'CANCELLED', 'EXPIRED', 'FAILED'],
  EXECUTING: ['VERIFYING', 'RECOVERY_REQUIRED', 'PARTIALLY_COMPLETED', 'FAILED', 'EXPIRED'],
  VERIFYING: ['COMPLETED', 'PARTIALLY_COMPLETED', 'RECOVERY_REQUIRED', 'FAILED'],
  COMPLETED: [],
  PARTIALLY_COMPLETED: ['RECOVERING', 'RECOVERY_REQUIRED', 'COMPLETED', 'FAILED'],
  RECOVERY_REQUIRED: ['RECOVERING', 'COMPLETED', 'PARTIALLY_COMPLETED', 'FAILED'],
  RECOVERING: ['VERIFYING', 'COMPLETED', 'PARTIALLY_COMPLETED', 'RECOVERY_REQUIRED', 'FAILED'],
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

function generateSecureTokenHex(byteCount = 8) {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint8Array(byteCount);
    crypto.getRandomValues(buf);
    return Array.from(buf).map((b) => b.toString(16).padStart(2, '0')).join('');
  }
  return Math.random().toString(36).slice(2, 10);
}

// Step-safe journal merger: merges step entries by stepId so updates never clobber prior steps
export function mergeJournalStepUpdate(existingDoc = {}, stepPatch = null, topLevelPatch = {}) {
  const prevIntended = Array.isArray(existingDoc?.intendedSteps) ? existingDoc.intendedSteps : [];
  const prevExecuted = Array.isArray(existingDoc?.executedSteps) ? existingDoc.executedSteps : [];

  let nextIntended = [...prevIntended];
  let nextExecuted = [...prevExecuted];

  if (stepPatch && stepPatch.stepId) {
    const idxInt = nextIntended.findIndex((s) => s.stepId === stepPatch.stepId);
    if (idxInt === -1) {
      nextIntended.push({ ...stepPatch });
    } else {
      nextIntended[idxInt] = { ...nextIntended[idxInt], ...stepPatch };
    }

    if (['completed', 'failed', 'skipped', 'in_progress'].includes(stepPatch.status)) {
      const idxExec = nextExecuted.findIndex((s) => s.stepId === stepPatch.stepId);
      if (idxExec === -1) {
        nextExecuted.push({ ...stepPatch });
      } else {
        nextExecuted[idxExec] = { ...nextExecuted[idxExec], ...stepPatch };
      }
    }
  }

  return {
    ...existingDoc,
    ...topLevelPatch,
    intendedSteps: nextIntended,
    executedSteps: nextExecuted,
    updatedAt: Number(topLevelPatch?.updatedAt) || Date.now(),
  };
}

// Pure atomic operation reservation state machine (reused inside Firestore runTransaction and unit tests)
export async function runOperationReservationTransaction({
  uid,
  operationId,
  record,
  payloadHash,
  requestHash = '',
  allowRecoveryRetry = false,
  allowRetryFailed = false,
  getSnapshot,
  writeSnapshot,
  nowMs = Date.now(),
}) {
  if (!uid || !operationId) {
    throw new Error('Fail-closed: uid and operationId required for atomic reservation.');
  }
  if (!payloadHash || payloadHash === 'hash_error') {
    throw new Error('Fail-closed: Valid canonical payloadHash required for operation reservation.');
  }

  const snap = await getSnapshot();
  if (snap?.exists && snap?.data) {
    const existing = snap.data;
    if (existing.ownerUid && existing.ownerUid !== uid) {
      throw new Error('Operation reservation ownership mismatch.');
    }

    const st = String(existing.status || '');
    const isCompleted = st === OPERATION_STATES.COMPLETED || st === 'success';

    if (existing.requestHash && requestHash) {
      if (existing.requestHash !== requestHash) {
        throw new DuplicateOperationError('PAYLOAD_HASH_MISMATCH', existing);
      }
    } else if (existing.payloadHash && payloadHash && existing.payloadHash !== payloadHash && !isCompleted) {
      throw new DuplicateOperationError('PAYLOAD_HASH_MISMATCH', existing);
    } else if (isCompleted && existing.payloadHash && payloadHash && existing.payloadHash !== payloadHash) {
      // Legacy record without requestHash: verify actionType and targets match before allowing idempotent return
      const sameAction = normalizeOperationActionType(existing.operationType) === normalizeOperationActionType(record?.operationType);
      const exRes = JSON.stringify([...(existing.affectedResourceIds || [])].map(String).sort());
      const reqRes = JSON.stringify([...(record?.affectedResourceIds || [])].map(String).sort());
      if (!sameAction || exRes !== reqRes) {
        throw new DuplicateOperationError('PAYLOAD_HASH_MISMATCH', existing);
      }
    }

    if (isCompleted) {
      return {
        claimed: false,
        duplicate: true,
        alreadyCompleted: true,
        record: existing,
      };
    }

    if (
      st === OPERATION_STATES.EXECUTING ||
      st === OPERATION_STATES.VERIFYING ||
      st === OPERATION_STATES.RECOVERING ||
      st === 'in_progress'
    ) {
      throw new DuplicateOperationError('IN_PROGRESS', existing);
    }

    if (
      st === OPERATION_STATES.RECOVERY_REQUIRED ||
      st === OPERATION_STATES.PARTIALLY_COMPLETED ||
      st === 'partial'
    ) {
      if (!allowRecoveryRetry) {
        return {
          claimed: false,
          duplicate: true,
          recoveryRequired: true,
          record: existing,
        };
      }
      validateStateTransition(st === 'partial' ? OPERATION_STATES.PARTIALLY_COMPLETED : st, OPERATION_STATES.RECOVERING);
      const claimedRecord = {
        ...existing,
        ...record,
        intendedSteps: Array.isArray(existing.intendedSteps) && existing.intendedSteps.length > 0
          ? existing.intendedSteps
          : record.intendedSteps || [],
        executedSteps: Array.isArray(existing.executedSteps) ? existing.executedSteps : [],
        status: OPERATION_STATES.RECOVERING,
        claimToken: generateSecureTokenHex(8),
        attemptCount: (Number(existing.attemptCount) || 1) + 1,
        recoveryAttempts: Math.max(Number(existing.recoveryAttempts) || 0, Number(record?.recoveryAttempts) || 0),
        updatedAt: nowMs,
      };
      await writeSnapshot(claimedRecord);
      return { claimed: true, recoveredClaim: true, record: claimedRecord };
    }

    if (st === OPERATION_STATES.FAILED || st === 'failed' || st === OPERATION_STATES.CANCELLED || st === OPERATION_STATES.EXPIRED) {
      if (!allowRetryFailed || st === OPERATION_STATES.CANCELLED || st === OPERATION_STATES.EXPIRED) {
        return {
          claimed: false,
          duplicate: true,
          terminalFailed: true,
          record: existing,
        };
      }
      const nextStatus = record?.status || OPERATION_STATES.PLANNED;
      const claimedRecord = {
        ...existing,
        ...record,
        status: nextStatus,
        claimToken: generateSecureTokenHex(8),
        attemptCount: (Number(existing.attemptCount) || 1) + 1,
        recoveryAttempts: Math.max(Number(existing.recoveryAttempts) || 0, Number(record?.recoveryAttempts) || 0),
        updatedAt: nowMs,
      };
      await writeSnapshot(claimedRecord);
      return { claimed: true, retried: true, record: claimedRecord };
    }

    // Existing PLANNED or AWAITING_CONFIRMATION -> atomically claim for execution
    const targetStatus = record?.status || OPERATION_STATES.EXECUTING;
    if (st !== targetStatus) {
      validateStateTransition(st, targetStatus);
    }
    const claimedRecord = {
      ...existing,
      ...record,
      intendedSteps: Array.isArray(existing.intendedSteps) && existing.intendedSteps.length > 0
        ? existing.intendedSteps
        : record.intendedSteps || [],
      executedSteps: Array.isArray(existing.executedSteps) ? existing.executedSteps : [],
      status: targetStatus,
      claimToken: generateSecureTokenHex(8),
      attemptCount: (Number(existing.attemptCount) || 0) + 1,
      updatedAt: nowMs,
    };
    await writeSnapshot(claimedRecord);
    return { claimed: true, record: claimedRecord };
  }

  const initialRecord = {
    ...record,
    operationId,
    activityId: record?.activityId || operationId,
    ownerUid: uid,
    payloadHash,
    ...(requestHash ? { requestHash } : {}),
    claimToken: generateSecureTokenHex(8),
    attemptCount: 1,
    createdAt: Number(record?.createdAt) || nowMs,
    updatedAt: nowMs,
  };
  await writeSnapshot(initialRecord);
  return { claimed: true, created: true, record: initialRecord };
}

// Pure confirmation consumption transaction (reused inside Firestore runTransaction and unit tests)
export async function runConfirmationConsumptionTransaction({
  uid,
  opId,
  expectedAction,
  expectedResourceIds = [],
  expectedFolderIds = [],
  expectedStateHash = '',
  getSnapshot,
  writeSnapshot,
  nowMs = Date.now(),
}) {
  if (!uid || !opId) {
    throw new Error('Fail-closed: uid and opId required for confirmation consumption.');
  }
  if (!expectedStateHash || expectedStateHash === 'hash_error') {
    throw new Error('Fail-closed: Valid expectedStateHash required for confirmation consumption.');
  }

  const snap = await getSnapshot();
  if (!snap?.exists) {
    throw new Error(`Confirmation record "${opId}" not found.`);
  }
  const data = snap.data || {};
  if (data.userId !== uid) {
    throw new Error('Operation ownership mismatch.');
  }
  if (data.status !== 'PENDING') {
    throw new Error(
      `Confirmation "${opId}" is no longer pending (status: ${data.status}). Replay or concurrent consumption blocked.`
    );
  }
  if (nowMs > Number(data.expiresAt)) {
    const expiredAtVal = Math.max(nowMs, Number(data.expiresAt));
    const expired = { ...data, status: 'EXPIRED', expiredAt: expiredAtVal };
    await writeSnapshot(expired);
    return {
      ok: false,
      expired: true,
      status: 'EXPIRED',
      opId,
      confirmation: expired,
      error: `Confirmation "${opId}" has expired.`,
    };
  }

  const normDataAction = normalizeOperationActionType(data.actionType);
  const normExpectedAction = normalizeOperationActionType(expectedAction);
  if (normDataAction !== normExpectedAction) {
    throw new Error(
      `Confirmation action mismatch: expected "${expectedAction}", got "${data.actionType}".`
    );
  }

  const dataResSorted = JSON.stringify([...(data.affectedResourceIds || [])].map(String).sort());
  const expResSorted = JSON.stringify([...(expectedResourceIds || [])].map(String).sort());
  if (dataResSorted !== expResSorted) {
    throw new Error(
      `Confirmation resource IDs mismatch: confirmation bound to ${dataResSorted}, got ${expResSorted}.`
    );
  }

  const dataFolderSorted = JSON.stringify([...(data.targetFolderIds || [])].map(String).sort());
  const expFolderSorted = JSON.stringify([...(expectedFolderIds || [])].map(String).sort());
  if (dataFolderSorted !== expFolderSorted) {
    throw new Error(
      `Confirmation folder IDs mismatch: confirmation bound to ${dataFolderSorted}, got ${expFolderSorted}.`
    );
  }

  if (!data.stateHash || data.stateHash !== expectedStateHash) {
    throw new Error('Resource state has changed since confirmation was issued. Operation must be re-planned.');
  }

  const consumed = { ...data, status: 'CONSUMED', consumedAt: nowMs };
  await writeSnapshot(consumed);
  return { ok: true, expired: false, status: 'CONSUMED', confirmed: consumed };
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

    const duplicate = foldersPool.find(
      (f) => f.name.toLowerCase() === rawName.toLowerCase() && (f.parentId || null) === (parentId || null)
    );
    if (duplicate) {
      continue;
    }

    const folderId = `folder_${now + folderSeq}_${generateSecureTokenHex(2)}`;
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

  const plannedMoves = [];
  const resourceAssignmentsBefore = [];
  const plannedResourceIds = new Set();

  for (const m of moves || []) {
    const rawIdOrTitle = String(m?.resourceId || m?.resourceIdOrTitle || m?.title || '').trim();
    if (!rawIdOrTitle) {
      errors.push('Move requested without a resource identifier.');
      continue;
    }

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
        `Resource identifier "${rawIdOrTitle}" is ambiguous (matches ${matches.length} resources: ${matches.map((item) => `"${item.title}" [id: ${item.id}]`).join(', ')}). Specify exact resourceId.`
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
      previousDriveFolderId: targetResource.driveFolderId || '',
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
      previousDriveFolderId: targetResource.driveFolderId || '',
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
    existingResources,
    existingFolders,
  };
}

// Independent post-execution verification against authoritative Firestore, Drive, subcollections, and search index
export function verifyOrganizationResults({
  authoritativeVaultBefore,
  authoritativeVaultAfter,
  plan,
  executedFolders = [],
  executedMoves = [],
  driveVerificationResults = [],
  subcollectionChecks = [],
  searchIndexChecks = [],
}) {
  const differences = [];
  const errors = [];
  const afterResources = Array.isArray(authoritativeVaultAfter?.resources)
    ? authoritativeVaultAfter.resources
    : [];
  const afterFolders = Array.isArray(authoritativeVaultAfter?.folders)
    ? authoritativeVaultAfter.folders
    : [];
  const beforeResources = Array.isArray(authoritativeVaultBefore?.resources)
    ? authoritativeVaultBefore.resources
    : [];

  const resourceMap = new Map(afterResources.map((r) => [r.id, r]));
  const folderMap = new Map(afterFolders.map((f) => [f.id, f]));
  const beforeResourceMap = new Map(beforeResources.map((r) => [r.id, r]));

  const expectedFolders = plan?.foldersToCreate?.length ? plan.foldersToCreate : executedFolders;
  const expectedMoves = plan?.moves?.length ? plan.moves : executedMoves;

  // 1. Verify every created folder exists in Firestore with expected name and parentId
  let foldersVerified = 0;
  for (const f of expectedFolders) {
    const saved = folderMap.get(f.id);
    if (!saved) {
      differences.push(`Created folder "${f.name}" (${f.id}) is missing from authoritative Firestore vault.`);
    } else if (saved.name !== f.name || (saved.parentId || null) !== (f.parentId || null)) {
      differences.push(
        `Folder "${f.id}" mismatch: expected name="${f.name}" parentId="${f.parentId || null}", got name="${saved.name}" parentId="${saved.parentId || null}".`
      );
    } else {
      foldersVerified++;
    }
  }

  // 2. Verify every moved resource has exact folderId, folderName, preserved driveFileId, and destination folder exists
  let resourcesVerified = 0;
  let driveFilesPreserved = true;
  let extractedContentsPreserved = true;
  const expectedMovedIds = new Set(expectedMoves.map((m) => m.resourceId));

  for (const m of expectedMoves) {
    const afterRes = resourceMap.get(m.resourceId);
    if (!afterRes) {
      differences.push(`Moved resource "${m.title}" (${m.resourceId}) is missing from authoritative Firestore vault.`);
      continue;
    }

    if (!folderMap.has(m.toFolderId)) {
      differences.push(`Destination folder "${m.toFolderName}" (${m.toFolderId}) does not exist in authoritative Firestore vault.`);
    }

    if (afterRes.folderId !== m.toFolderId || (m.toFolderName && afterRes.folderName !== m.toFolderName)) {
      differences.push(
        `Resource "${m.title}" (${m.resourceId}) has folderId="${afterRes.folderId}" / folderName="${afterRes.folderName}", expected "${m.toFolderId}" / "${m.toFolderName}".`
      );
    } else {
      resourcesVerified++;
    }

    if (m.driveFileId && afterRes.driveFileId !== m.driveFileId) {
      driveFilesPreserved = false;
      differences.push(
        `Resource "${m.title}" driveFileId changed from "${m.driveFileId}" to "${afterRes.driveFileId}".`
      );
    }

    const beforeRes = beforeResourceMap.get(m.resourceId);
    if (beforeRes) {
      if (beforeRes.extractionStatus === 'extracted' && afterRes.extractionStatus !== 'extracted') {
        extractedContentsPreserved = false;
        differences.push(
          `Resource "${m.title}" lost extracted status (was 'extracted', now '${afterRes.extractionStatus}').`
        );
      }
      if (beforeRes.summaryNotes && !afterRes.summaryNotes) {
        extractedContentsPreserved = false;
        differences.push(`Resource "${m.title}" lost summary notes during organization.`);
      }
    }
  }

  // 3. Verify unrelated resources were NOT accidentally modified or deleted
  for (const beforeRes of beforeResources) {
    if (expectedMovedIds.has(beforeRes.id)) continue;
    const afterRes = resourceMap.get(beforeRes.id);
    if (!afterRes) {
      differences.push(`Unrelated resource "${beforeRes.title}" (${beforeRes.id}) disappeared unexpectedly.`);
    } else if (afterRes.folderId !== beforeRes.folderId) {
      differences.push(
        `Unrelated resource "${beforeRes.title}" (${beforeRes.id}) changed folderId from "${beforeRes.folderId}" to "${afterRes.folderId}".`
      );
    }
  }

  // 4. Verify Android top-level payload keys remain intact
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
        differences.push(`Android section "${k}" was modified during organization!`);
      }
    }
  }

  // 5. Verify Drive parent / existence checks (if Drive verification results provided)
  let driveParentsVerified = true;
  for (const d of driveVerificationResults || []) {
    if (!d.verified) {
      driveParentsVerified = false;
      differences.push(d.error || `Google Drive verification failed for ${d.driveFileId || d.targetId}.`);
    }
  }

  // 6. Verify subcollection & search index checks (if provided)
  for (const sc of subcollectionChecks || []) {
    if (!sc.verified) {
      differences.push(sc.error || `Resource subcollection mismatch for "${sc.resourceId}".`);
    }
  }
  for (const idxCheck of searchIndexChecks || []) {
    if (!idxCheck.verified) {
      differences.push(idxCheck.error || `Search index mismatch for "${idxCheck.resourceId}".`);
    }
  }

  const issues = [...differences, ...errors];
  return {
    verified: issues.length === 0,
    checkedAt: Date.now(),
    source: 'authoritative_server',
    expectedState: {
      foldersCount: expectedFolders.length,
      movesCount: expectedMoves.length,
    },
    actualState: {
      foldersVerified,
      resourcesVerified,
      totalFolders: afterFolders.length,
      totalResources: afterResources.length,
    },
    differences,
    errors,
    foldersVerified,
    resourcesVerified,
    driveFilesPreserved,
    driveParentsVerified,
    extractedContentsPreserved,
    androidDataIntact,
    issues,
  };
}

// Helper to verify non-organization single/multi resource operations cleanly
async function verifyOperationOutcome({
  uid,
  operationType,
  spec,
  serverVaultBefore,
  serverVaultAfter,
  driveVerificationResults = [],
  fetchResourceRecord = null,
  fetchSearchIndexRecord = null,
}) {
  const differences = [];
  const errors = [];
  const beforeResources = Array.isArray(serverVaultBefore?.resources) ? serverVaultBefore.resources : [];
  const afterResources = Array.isArray(serverVaultAfter?.resources) ? serverVaultAfter.resources : [];
  const afterFolders = Array.isArray(serverVaultAfter?.folders) ? serverVaultAfter.folders : [];

  const beforeResMap = new Map(beforeResources.map((r) => [r.id, r]));
  const afterResMap = new Map(afterResources.map((r) => [r.id, r]));
  const afterFolderMap = new Map(afterFolders.map((f) => [f.id, f]));

  const subcollectionChecks = [];
  const searchIndexChecks = [];

  if (operationType === 'organization' || operationType === 'move_resource') {
    const orgCheck = verifyOrganizationResults({
      authoritativeVaultBefore: serverVaultBefore,
      authoritativeVaultAfter: serverVaultAfter,
      plan: spec.plan,
      executedFolders: spec.executedFolders || [],
      executedMoves: spec.executedMoves || [],
      driveVerificationResults,
    });
    differences.push(...orgCheck.differences);
    errors.push(...orgCheck.errors);

    // Check subcollection & search index when verification readers provided
    for (const m of spec.plan?.moves || []) {
      if (typeof fetchResourceRecord === 'function') {
        const subDoc = await fetchResourceRecord(uid, m.resourceId).catch(() => null);
        if (subDoc && subDoc.folderId !== m.toFolderId) {
          subcollectionChecks.push({
            resourceId: m.resourceId,
            verified: false,
            error: `Subcollection users/${uid}/resources/${m.resourceId} has folderId="${subDoc.folderId}", expected "${m.toFolderId}".`,
          });
        }
      }
      if (typeof fetchSearchIndexRecord === 'function') {
        const idxDoc = await fetchSearchIndexRecord(uid, m.resourceId).catch(() => null);
        if (idxDoc && idxDoc.folderId !== m.toFolderId) {
          searchIndexChecks.push({
            resourceId: m.resourceId,
            verified: false,
            error: `Search index for "${m.resourceId}" has folderId="${idxDoc.folderId}", expected "${m.toFolderId}".`,
          });
        }
      }
    }
    for (const sc of subcollectionChecks) differences.push(sc.error);
    for (const ix of searchIndexChecks) differences.push(ix.error);

    return {
      ...orgCheck,
      differences,
      errors,
      issues: [...differences, ...errors],
      verified: differences.length === 0 && errors.length === 0,
    };
  }

  // Android payload preservation across all modifying operations
  const beforePayload = serverVaultBefore?.rawPayload || {};
  const afterPayload = serverVaultAfter?.rawPayload || {};
  for (const k of ['habits', 'salahLogs', 'plannerTasks', 'journalEntries', 'wellness', 'universityProgress', 'settings']) {
    if (beforePayload[k] !== undefined && JSON.stringify(beforePayload[k]) !== JSON.stringify(afterPayload[k])) {
      differences.push(`Android section "${k}" was modified unexpectedly.`);
    }
  }

  for (const d of driveVerificationResults || []) {
    if (!d.verified) {
      differences.push(d.error || `Drive verification failed for "${d.driveFileId || d.targetId}".`);
    }
  }

  if (operationType === 'create_folder') {
    const f = spec.folderToCreate;
    const saved = afterFolderMap.get(f.id);
    if (!saved) {
      differences.push(`Created folder "${f.name}" (${f.id}) missing from authoritative Firestore vault.`);
    } else if (saved.name !== f.name || (saved.parentId || null) !== (f.parentId || null)) {
      differences.push(`Created folder "${f.id}" metadata mismatch in Firestore.`);
    }
  } else if (operationType === 'delete_resource') {
    const deletedIds = new Set(spec.targetResourceIds || []);
    for (const delId of deletedIds) {
      if (afterResMap.has(delId)) {
        differences.push(`Deleted resource "${delId}" still exists in authoritative Firestore vault.`);
      }
      if (typeof fetchResourceRecord === 'function') {
        const sub = await fetchResourceRecord(uid, delId).catch(() => null);
        if (sub) differences.push(`Deleted resource "${delId}" still exists in users/${uid}/resources.`);
      }
      if (typeof fetchSearchIndexRecord === 'function') {
        const idx = await fetchSearchIndexRecord(uid, delId).catch(() => null);
        if (idx) differences.push(`Deleted resource "${delId}" still exists in resource_search_index.`);
      }
    }
    for (const br of beforeResources) {
      if (!deletedIds.has(br.id) && !afterResMap.has(br.id)) {
        differences.push(`Unrelated resource "${br.title}" (${br.id}) disappeared during deletion.`);
      }
    }
  } else if (operationType === 'delete_folder') {
    for (const fId of spec.subtreeFolderIds || []) {
      if (afterFolderMap.has(fId)) {
        differences.push(`Deleted folder "${fId}" still exists in authoritative Firestore vault.`);
      }
    }
    for (const r of spec.movedToGeneral || []) {
      const afterRes = afterResMap.get(r.id);
      if (!afterRes) {
        differences.push(`Resource "${r.title}" (${r.id}) inside deleted folder disappeared instead of moving to General.`);
      } else if (afterRes.folderId !== 'folder_general') {
        differences.push(`Resource "${r.title}" (${r.id}) has folderId="${afterRes.folderId}", expected "folder_general".`);
      }
    }
  } else if (operationType === 'undo_organization') {
    for (const rev of spec.revertMoves || []) {
      const afterRes = afterResMap.get(rev.resourceId);
      if (!afterRes) {
        differences.push(`Reverted resource "${rev.title}" (${rev.resourceId}) missing from Firestore vault.`);
      } else if (afterRes.folderId !== rev.previousFolderId) {
        differences.push(
          `Resource "${rev.title}" has folderId="${afterRes.folderId}", expected "${rev.previousFolderId}".`
        );
      }
    }
  } else if (operationType === 'create_note' || operationType === 'save_study_summary') {
    const note = spec.noteToCreate;
    const saved = afterResMap.get(note.id);
    if (!saved) {
      differences.push(`Created note "${note.title}" (${note.id}) missing from authoritative Firestore vault.`);
    } else if (saved.title !== note.title || saved.folderId !== note.folderId || saved.extractionStatus !== 'extracted') {
      differences.push(`Created note "${note.id}" metadata mismatch in Firestore.`);
    }
    if (typeof fetchResourceRecord === 'function') {
      const sub = await fetchResourceRecord(uid, note.id).catch(() => null);
      if (sub && sub.title !== note.title) {
        differences.push(`Created note "${note.id}" mismatch in resource subcollection.`);
      }
    }
  } else if (operationType === 'add_tags') {
    const expectedTags = spec.expectedTags || [];
    const saved = afterResMap.get(spec.resourceId);
    if (!saved) {
      differences.push(`Tagged resource "${spec.resourceId}" missing from authoritative Firestore vault.`);
    } else {
      const actualSet = new Set(Array.isArray(saved.tags) ? saved.tags : []);
      for (const t of expectedTags) {
        if (!actualSet.has(t)) {
          differences.push(`Expected tag "${t}" missing on resource "${spec.resourceId}".`);
        }
      }
    }
  } else if (operationType === 'toggle_favorite') {
    const saved = afterResMap.get(spec.resourceId);
    if (!saved) {
      differences.push(`Resource "${spec.resourceId}" missing from authoritative Firestore vault.`);
    } else if (Boolean(saved.isFavorite) !== Boolean(spec.isFavorite)) {
      differences.push(
        `Resource "${spec.resourceId}" isFavorite is ${Boolean(saved.isFavorite)}, expected ${Boolean(spec.isFavorite)}.`
      );
    }
  }

  return {
    verified: differences.length === 0 && errors.length === 0,
    checkedAt: Date.now(),
    source: 'authoritative_server',
    expectedState: spec.expectedStateSummary || {},
    actualState: {
      totalResources: afterResources.length,
      totalFolders: afterFolders.length,
    },
    differences,
    errors,
    issues: [...differences, ...errors],
  };
}

function buildIntendedStepsForOperation(operationType, spec, { driveTokenValid = false } = {}) {
  const steps = [];
  if (operationType === 'organization' || operationType === 'move_resource') {
    for (const f of spec.plan?.foldersToCreate || []) {
      steps.push({
        stepId: `create_folder_firestore_${f.id}`,
        service: 'firestore',
        action: 'create_folder',
        targetId: f.id,
        targetName: f.name,
        intendedAfter: { id: f.id, name: f.name, parentId: f.parentId || null },
        status: 'pending',
      });
      if (driveTokenValid) {
        steps.push({
          stepId: `create_folder_drive_${f.id}`,
          service: 'google_drive',
          action: 'ensure_drive_folder',
          targetId: f.id,
          targetName: f.name,
          intendedAfter: { folderId: f.id, parentId: f.parentId || null },
          status: 'pending',
        });
      }
    }
    for (const m of spec.plan?.moves || []) {
      if (driveTokenValid && m.driveFileId) {
        steps.push({
          stepId: `move_drive_${m.resourceId}`,
          service: 'google_drive',
          action: 'move_drive_file',
          targetId: m.resourceId,
          driveFileId: m.driveFileId,
          before: { folderId: m.fromFolderId, driveFolderId: m.previousDriveFolderId || '' },
          intendedAfter: { folderId: m.toFolderId, folderName: m.toFolderName },
          status: 'pending',
        });
      }
      steps.push({
        stepId: `move_firestore_${m.resourceId}`,
        service: 'firestore',
        action: 'move_resource',
        targetId: m.resourceId,
        before: { folderId: m.fromFolderId, folderName: m.fromFolderName },
        intendedAfter: { folderId: m.toFolderId, folderName: m.toFolderName },
        status: 'pending',
      });
    }
    return steps;
  }

  if (operationType === 'create_folder') {
    const f = spec.folderToCreate;
    if (!spec.reusedExisting) {
      if (driveTokenValid) {
        steps.push({
          stepId: `create_folder_drive_${f.id}`,
          service: 'google_drive',
          action: 'ensure_drive_folder',
          targetId: f.id,
          targetName: f.name,
          intendedAfter: { folderId: f.id, parentId: f.parentId || null },
          status: 'pending',
        });
      }
      steps.push({
        stepId: `create_folder_firestore_${f.id}`,
        service: 'firestore',
        action: 'create_folder',
        targetId: f.id,
        targetName: f.name,
        intendedAfter: { id: f.id, name: f.name, parentId: f.parentId || null },
        status: 'pending',
      });
    }
    return steps;
  }

  if (operationType === 'delete_resource') {
    for (const r of spec.targetResources || []) {
      if (driveTokenValid && r.driveFileId) {
        steps.push({
          stepId: `delete_drive_${r.id}`,
          service: 'google_drive',
          action: 'delete_drive_file',
          targetId: r.id,
          driveFileId: r.driveFileId,
          status: 'pending',
        });
      }
      steps.push({
        stepId: `delete_firestore_${r.id}`,
        service: 'firestore',
        action: 'delete_resource',
        targetId: r.id,
        before: { folderId: r.folderId, title: r.title },
        intendedAfter: { deleted: true },
        status: 'pending',
      });
    }
    return steps;
  }

  if (operationType === 'delete_folder') {
    for (const r of spec.containedResources || []) {
      if (driveTokenValid && r.driveFileId) {
        steps.push({
          stepId: `evacuate_drive_${r.id}`,
          service: 'google_drive',
          action: 'move_drive_file',
          targetId: r.id,
          driveFileId: r.driveFileId,
          intendedAfter: { folderId: 'folder_general', folderName: 'General' },
          status: 'pending',
        });
      }
      steps.push({
        stepId: `evacuate_firestore_${r.id}`,
        service: 'firestore',
        action: 'move_resource',
        targetId: r.id,
        before: { folderId: r.folderId, folderName: r.folderName },
        intendedAfter: { folderId: 'folder_general', folderName: 'General' },
        status: 'pending',
      });
    }
    if (driveTokenValid && spec.targetFolder?.driveFolderId) {
      steps.push({
        stepId: `delete_folder_drive_${spec.targetFolder.id}`,
        service: 'google_drive',
        action: 'delete_drive_folder',
        targetId: spec.targetFolder.id,
        driveFileId: spec.targetFolder.driveFolderId,
        status: 'pending',
      });
    }
    steps.push({
      stepId: `delete_folder_firestore_${spec.targetFolder.id}`,
      service: 'firestore',
      action: 'delete_folder',
      targetId: spec.targetFolder.id,
      intendedAfter: { deleted: true },
      status: 'pending',
    });
    return steps;
  }

  if (operationType === 'undo_organization') {
    for (const rev of spec.revertMoves || []) {
      if (driveTokenValid && rev.driveFileId) {
        steps.push({
          stepId: `undo_drive_${rev.resourceId}`,
          service: 'google_drive',
          action: 'move_drive_file',
          targetId: rev.resourceId,
          driveFileId: rev.driveFileId,
          intendedAfter: { folderId: rev.previousFolderId, folderName: rev.previousFolderName },
          status: 'pending',
        });
      }
      steps.push({
        stepId: `undo_firestore_${rev.resourceId}`,
        service: 'firestore',
        action: 'revert_resource',
        targetId: rev.resourceId,
        intendedAfter: { folderId: rev.previousFolderId, folderName: rev.previousFolderName },
        status: 'pending',
      });
    }
    return steps;
  }

  if (operationType === 'create_note' || operationType === 'save_study_summary') {
    steps.push({
      stepId: `create_note_firestore_${spec.noteToCreate.id}`,
      service: 'firestore',
      action: operationType,
      targetId: spec.noteToCreate.id,
      intendedAfter: { id: spec.noteToCreate.id, title: spec.noteToCreate.title, folderId: spec.noteToCreate.folderId },
      status: 'pending',
    });
    return steps;
  }

  if (operationType === 'add_tags' || operationType === 'toggle_favorite') {
    steps.push({
      stepId: `${operationType}_firestore_${spec.resourceId}`,
      service: 'firestore',
      action: operationType,
      targetId: spec.resourceId,
      intendedAfter: spec.expectedStateSummary,
      status: 'pending',
    });
    return steps;
  }

  return steps;
}

function summarizeServiceStatuses(executedSteps = [], defaultDrive = 'not_applicable') {
  const fsSteps = executedSteps.filter((s) => s.service === 'firestore');
  const drSteps = executedSteps.filter((s) => s.service === 'google_drive');

  const computeStatus = (list, fallback) => {
    if (list.length === 0) return fallback;
    const completed = list.filter((s) => s.status === 'completed').length;
    const failed = list.filter((s) => s.status === 'failed').length;
    const skipped = list.filter((s) => s.status === 'skipped').length;
    if (failed > 0 && completed > 0) return 'partial';
    if (failed > 0) return 'failed';
    if (completed > 0) return 'completed';
    if (skipped === list.length) return 'skipped';
    return 'pending';
  };

  return {
    firestoreStatus: computeStatus(fsSteps, 'not_applicable'),
    driveStatus: computeStatus(drSteps, defaultDrive),
  };
}

// UNIVERSAL EXECUTION CONTROLLER — All modifying operations MUST pass through this controller.
export async function executeManagedOperation({
  uid,
  conversationId = '',
  operationType = 'organization',
  plan = null,
  params = {},
  opId = null,
  logicalOperationId = null,
  requireConfirmation = false,
  consumeConfirmation = null,
  getConfirmationRecord = null,
  getAuthoritativeVault,
  commitVaultDelta,
  saveActivityRecord,
  getActivityRecord = null,
  reserveOperation = null,
  updateJournal = null,
  upsertResourceRecord = null,
  deleteResourceRecord = null,
  deleteStorageFile = null,
  saveExtractedContent = null,
  upsertSearchIndexRecord = null,
  deleteSearchIndexRecord = null,
  fetchResourceRecord = null,
  fetchSearchIndexRecord = null,
  moveDriveFile = null,
  ensureDriveFolder = null,
  deleteDriveItem = null,
  verifyDriveItem = null,
  driveTokenValid = false,
  extractedCache = null,
  legacyActivityStatus = false,
  throwOnError = true,
  allowRetryFailed = false,
  nowFn = () => Date.now(),
}) {
  const failClosed = (err) => {
    if (throwOnError) throw err;
    return { ok: false, error: err?.message || String(err), status: OPERATION_STATES.FAILED };
  };

  if (!uid) {
    return failClosed(new Error('Fail-closed: Sign in with Google required for resource modifications.'));
  }
  if (!SUPPORTED_MODIFYING_OPERATIONS.has(operationType)) {
    return failClosed(new Error(`Fail-closed: Unsupported modifying operation "${operationType}".`));
  }
  if (typeof getAuthoritativeVault !== 'function' || typeof commitVaultDelta !== 'function' || typeof saveActivityRecord !== 'function') {
    return failClosed(new Error('Fail-closed: Universal controller missing required authoritative vault or journal dependencies.'));
  }

  const normalizedAction = normalizeOperationActionType(operationType);
  const effectiveOpId = String(opId || logicalOperationId || '').trim() || generateSecureOperationId();
  const activityId = effectiveOpId;
  const now = nowFn();

  // Default confirmation enforcement for destructive operations
  const confirmationMandatory = Boolean(
    requireConfirmation || normalizedAction === 'delete_resource' || normalizedAction === 'delete_folder'
  );
  if (confirmationMandatory && typeof consumeConfirmation !== 'function') {
    return failClosed(new Error(`Fail-closed: Confirmation transaction required before executing "${operationType}".`));
  }

  // Step 1: Authoritative Pre-flight Server Read
  let serverVaultBefore;
  try {
    serverVaultBefore = await getAuthoritativeVault(uid);
  } catch (err) {
    return failClosed(new Error(`Fail-closed: Could not read authoritative vault before execution: ${err?.message || err}`));
  }

  const serverResources = Array.isArray(serverVaultBefore?.resources) ? serverVaultBefore.resources : [];
  const serverFolders = Array.isArray(serverVaultBefore?.folders) ? serverVaultBefore.folders : [];
  const serverResourceMap = new Map(serverResources.map((r) => [r.id, r]));
  const serverFolderMap = new Map(serverFolders.map((f) => [f.id, f]));

  // Step 2: Plan & Validate against authoritative server state (ID-based, fail-closed on ambiguity/missing)
  let spec = null;
  let affectedResourceIds = [];
  let targetFolderIds = [];
  let hashExtraPayload = null;
  let summary = '';

  try {
    if (normalizedAction === 'organization' || normalizedAction === 'move_resource') {
      let resolvedPlan = plan;
      if (normalizedAction === 'move_resource' && !resolvedPlan) {
        const resId = String(params?.resourceId || '').trim();
        const targetFolderIdOrName = String(params?.targetFolderIdOrName || params?.targetFolderId || '').trim();
        const exactRes = serverResourceMap.get(resId);
        if (!exactRes) {
          throw new Error(`Resource ID "${resId}" was not found in authoritative cloud library.`);
        }
        const targetFolder =
          serverFolderMap.get(targetFolderIdOrName) || resolveTargetFolder(serverFolders, targetFolderIdOrName);
        if (!targetFolder) {
          throw new Error(`Target folder "${targetFolderIdOrName}" could not be resolved.`);
        }
        resolvedPlan = buildOrganizationPlan({
          existingResources: serverResources,
          existingFolders: serverFolders,
          foldersToCreate: [],
          moves: [{ resourceId: exactRes.id, targetFolderIdOrName: targetFolder.id }],
          planSummary: params?.planSummary || `Move "${exactRes.title}" to "${targetFolder.name}"`,
        });
      } else if (normalizedAction === 'organization' && !resolvedPlan) {
        resolvedPlan = buildOrganizationPlan({
          existingResources: serverResources,
          existingFolders: serverFolders,
          foldersToCreate: params?.foldersToCreate || [],
          moves: params?.moves || [],
          planSummary: params?.planSummary || 'Bulk organization plan',
        });
      }

      if (!resolvedPlan) {
        throw new Error('Organization plan is required.');
      }
      if (!resolvedPlan.valid) {
        const msg = `Plan validation failed: ${(resolvedPlan.errors || ['Invalid plan']).join('; ')}`;
        const failedRecord = {
          activityId,
          operationId: effectiveOpId,
          conversationId,
          operationType,
          timestamp: now,
          createdAt: now,
          updatedAt: now,
          status: legacyActivityStatus ? 'failed' : OPERATION_STATES.FAILED,
          lifecycleState: OPERATION_STATES.FAILED,
          summary: resolvedPlan.planSummary || 'Plan validation failed',
          affectedResourceIds: (resolvedPlan.moves || []).map((m) => m.resourceId),
          affectedFolderIds: (resolvedPlan.foldersToCreate || []).map((f) => f.id),
          beforeState: resolvedPlan.beforeState || {},
          afterState: {},
          successfulOperations: [],
          failedOperations: resolvedPlan.errors || [msg],
          verificationResults: { verified: false, issues: resolvedPlan.errors || [msg] },
          errorDetails: msg,
        };
        await saveActivityRecord(uid, failedRecord).catch(() => {});
        if (throwOnError && !legacyActivityStatus) throw new Error(msg);
        return { ok: false, activityId, operationId: effectiveOpId, error: msg, activity: failedRecord };
      }

      const missingOnServer = (resolvedPlan.moves || []).filter((m) => !serverResourceMap.has(m.resourceId));
      if (missingOnServer.length > 0) {
        const missingNames = missingOnServer.map((m) => `"${m.title}" (${m.resourceId})`).join(', ');
        const msg = `Pre-flight check failed: resource(s) ${missingNames} do not exist in authoritative cloud library. Operation aborted.`;
        const failedRecord = {
          activityId,
          operationId: effectiveOpId,
          conversationId,
          operationType,
          timestamp: now,
          createdAt: now,
          updatedAt: now,
          status: legacyActivityStatus ? 'failed' : OPERATION_STATES.FAILED,
          lifecycleState: OPERATION_STATES.FAILED,
          summary: resolvedPlan.planSummary,
          affectedResourceIds: (resolvedPlan.moves || []).map((m) => m.resourceId),
          affectedFolderIds: (resolvedPlan.foldersToCreate || []).map((f) => f.id),
          beforeState: resolvedPlan.beforeState || {},
          afterState: {},
          successfulOperations: [],
          failedOperations: [msg],
          verificationResults: { verified: false, issues: [msg] },
          errorDetails: msg,
        };
        await saveActivityRecord(uid, failedRecord).catch(() => {});
        if (throwOnError && !legacyActivityStatus) throw new Error(msg);
        return { ok: false, activityId, operationId: effectiveOpId, error: msg, activity: failedRecord };
      }

      affectedResourceIds = (resolvedPlan.moves || []).map((m) => m.resourceId);
      targetFolderIds = [
        ...(resolvedPlan.foldersToCreate || []).map((f) => f.id),
        ...(resolvedPlan.moves || []).map((m) => m.toFolderId),
      ];
      targetFolderIds = [...new Set(targetFolderIds.filter(Boolean))];
      summary = resolvedPlan.planSummary;
      spec = {
        plan: resolvedPlan,
        executedFolders: [],
        executedMoves: [],
        updatedResources: [],
        beforeState: resolvedPlan.beforeState || {},
      };
    } else if (operationType === 'create_folder') {
      const cleanName = String(params?.name || '').trim();
      if (!cleanName) throw new Error('Folder name is required.');
      let parentId = params?.parentId || null;
      if (!parentId && params?.parentFolderNameOrId) {
        const parent = resolveTargetFolder(serverFolders, params.parentFolderNameOrId);
        if (!parent) {
          throw new Error(`Parent folder "${params.parentFolderNameOrId}" not found.`);
        }
        parentId = parent.id;
      }
      if (parentId && !serverFolderMap.has(parentId)) {
        throw new Error(`Parent folder ID "${parentId}" does not exist.`);
      }
      const existing = serverFolders.find(
        (f) => f.name.toLowerCase() === cleanName.toLowerCase() && (f.parentId || null) === (parentId || null)
      );
      const folderObj = existing || {
        id: String(params?.folderId || `folder_${now}_${generateSecureTokenHex(2)}`),
        name: cleanName,
        parentId: parentId || null,
        icon: String(params?.icon || '📁').trim() || '📁',
        description: String(params?.description || '').trim(),
        driveFolderId: '',
        createdAt: now,
        updatedAt: now,
      };
      affectedResourceIds = [];
      targetFolderIds = [folderObj.id];
      hashExtraPayload = { name: cleanName, parentId: parentId || null, reused: Boolean(existing) };
      summary = existing
        ? `Reused existing folder "${existing.name}"`
        : `Created folder "${folderObj.name}"${parentId ? ` under ${parentId}` : ''}`;
      spec = {
        folderToCreate: folderObj,
        reusedExisting: Boolean(existing),
        beforeState: { existingFolderCount: serverFolders.length },
        expectedStateSummary: { folderId: folderObj.id, name: folderObj.name, parentId: folderObj.parentId },
      };
    } else if (operationType === 'delete_resource') {
      const rawIds = Array.isArray(params?.resourceIds)
        ? params.resourceIds
        : params?.resourceId
          ? [params.resourceId]
          : [];
      const uniqueIds = [...new Set(rawIds.map((x) => String(x || '').trim()).filter(Boolean))];
      if (uniqueIds.length === 0) {
        throw new Error('Fail-closed: Exact resourceId is required for delete_resource.');
      }
      const targets = uniqueIds.map((id) => {
        const found = serverResourceMap.get(id);
        if (!found) {
          throw new Error(`Fail-closed: Resource "${id}" not found in authoritative cloud library.`);
        }
        return found;
      });
      affectedResourceIds = targets.map((t) => t.id);
      targetFolderIds = [];
      summary = `Delete ${targets.length} resource(s): ${targets.map((t) => `"${t.title}"`).join(', ')}`;
      spec = {
        targetResourceIds: affectedResourceIds,
        targetResources: targets,
        beforeState: {
          deletedResources: targets.map((t) => ({ id: t.id, title: t.title, folderId: t.folderId, driveFileId: t.driveFileId || '' })),
        },
        expectedStateSummary: { deletedResourceIds: affectedResourceIds },
      };
    } else if (operationType === 'delete_folder') {
      const folderId = String(params?.folderId || '').trim();
      if (!folderId) throw new Error('Fail-closed: Exact folderId is required for delete_folder.');
      if (folderId === 'folder_general') {
        throw new Error('The General root folder cannot be deleted.');
      }
      const targetFolder = serverFolderMap.get(folderId);
      if (!targetFolder) {
        throw new Error(`Fail-closed: Folder "${folderId}" not found in authoritative cloud library.`);
      }
      const subtreeIds = getDescendantFolderIds(serverFolders, folderId);
      const containedResources = serverResources.filter((r) => subtreeIds.has(r.folderId));
      affectedResourceIds = containedResources.map((r) => r.id);
      targetFolderIds = [folderId];
      summary = `Delete folder "${targetFolder.name}" (${subtreeIds.size} folder(s); move ${containedResources.length} resource(s) safely to General)`;
      spec = {
        targetFolder,
        subtreeFolderIds: Array.from(subtreeIds),
        containedResources,
        movedToGeneral: [],
        beforeState: {
          folder: { id: targetFolder.id, name: targetFolder.name, parentId: targetFolder.parentId || null },
          subtreeFolderIds: Array.from(subtreeIds),
          containedResourceIds: affectedResourceIds,
        },
        expectedStateSummary: { deletedFolderIds: Array.from(subtreeIds), evacuatedCount: containedResources.length },
      };
    } else if (operationType === 'undo_organization') {
      const targetActId = String(params?.activityId || '').trim();
      if (!targetActId || typeof getActivityRecord !== 'function') {
        throw new Error('Missing activityId or getActivityRecord for undo.');
      }
      const originalActivity = await getActivityRecord(uid, targetActId);
      if (!originalActivity) {
        throw new Error(`Activity record "${targetActId}" not found.`);
      }
      const beforeAssignments = originalActivity.beforeState?.resourceAssignments;
      if (!Array.isArray(beforeAssignments) || beforeAssignments.length === 0) {
        throw new Error(`Activity record "${targetActId}" does not contain reversible resource assignments.`);
      }
      const revertMoves = [];
      for (const b of beforeAssignments) {
        const res = serverResourceMap.get(b.resourceId);
        if (!res) {
          throw new Error(`Cannot revert: resource "${b.title || b.resourceId}" (${b.resourceId}) no longer exists.`);
        }
        const prevFid = b.previousFolderId || 'folder_general';
        if (!serverFolderMap.has(prevFid)) {
          throw new Error(`Cannot revert: prior folder "${b.previousFolderName || prevFid}" (${prevFid}) no longer exists.`);
        }
        revertMoves.push({
          resourceId: res.id,
          title: res.title,
          driveFileId: res.driveFileId || '',
          currentFolderId: res.folderId,
          previousFolderId: prevFid,
          previousFolderName: b.previousFolderName || serverFolderMap.get(prevFid)?.name || 'General',
          previousDriveFolderId: b.previousDriveFolderId || serverFolderMap.get(prevFid)?.driveFolderId || '',
        });
      }
      affectedResourceIds = revertMoves.map((m) => m.resourceId);
      targetFolderIds = [...new Set(revertMoves.map((m) => m.previousFolderId))];
      summary = `Revert activity "${targetActId}" (${revertMoves.length} resource(s))`;
      spec = {
        originalActivityId: targetActId,
        revertMoves,
        beforeState: {
          originalActivityId: targetActId,
          resourceAssignments: revertMoves.map((m) => ({
            resourceId: m.resourceId,
            previousFolderId: m.currentFolderId,
          })),
        },
        expectedStateSummary: { revertedCount: revertMoves.length },
      };
    } else if (operationType === 'create_note' || operationType === 'save_study_summary') {
      const title = String(params?.title || 'Untitled Note').trim();
      const content = String(params?.content ?? params?.summaryContent ?? '');
      if (!title) throw new Error('Note title is required.');
      let folderObj = serverFolderMap.get('folder_general') || serverFolders[0];
      if (params?.folderId && serverFolderMap.has(params.folderId)) {
        folderObj = serverFolderMap.get(params.folderId);
      } else if (params?.folderIdOrName) {
        const found = resolveTargetFolder(serverFolders, params.folderIdOrName);
        if (!found) throw new Error(`Target folder "${params.folderIdOrName}" not found.`);
        folderObj = found;
      }
      const defaultTags = operationType === 'save_study_summary' ? ['study-summary', 'mimi'] : ['note'];
      const tags = Array.isArray(params?.tags) && params.tags.length > 0
        ? params.tags.map((t) => String(t).trim()).filter(Boolean)
        : defaultTags;
      const noteId = String(params?.noteId || `res_${now}_${generateSecureTokenHex(2)}`);
      const sizeBytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(content).byteLength : content.length;
      const noteObj = toAndroidCompatibleResource({
        id: noteId,
        title,
        fileName: '',
        resourceType: 'Note',
        mimeType: 'text/markdown',
        fileExtension: 'md',
        sizeBytes,
        category: folderObj?.name || 'General',
        folderId: folderObj?.id || 'folder_general',
        folderName: folderObj?.name || 'General',
        tags,
        tagsCsv: tags.join(','),
        urlOrUri: '',
        storagePath: '',
        summaryNotes: content,
        sourceResourceIds: Array.isArray(params?.sourceResourceIds) ? params.sourceResourceIds : [],
        allowMimiAccess: true,
        isFavorite: false,
        createdAt: now,
        updatedAt: now,
        uploadStatus: 'completed',
        extractionStatus: 'extracted',
        extractionError: '',
      });
      affectedResourceIds = [];
      targetFolderIds = [noteObj.folderId];
      hashExtraPayload = { noteId: noteObj.id, title: noteObj.title, folderId: noteObj.folderId, contentLen: content.length };
      summary = `${operationType === 'save_study_summary' ? 'Saved study summary' : 'Created note'} "${noteObj.title}" in "${noteObj.folderName}"`;
      spec = {
        noteToCreate: noteObj,
        content,
        beforeState: { existingResourceCount: serverResources.length },
        expectedStateSummary: { noteId: noteObj.id, title: noteObj.title, folderId: noteObj.folderId },
      };
    } else if (operationType === 'add_tags') {
      const resId = String(params?.resourceId || '').trim();
      const resObj = serverResourceMap.get(resId);
      if (!resObj) throw new Error(`Resource "${resId}" not found.`);
      const existingTags = Array.isArray(resObj.tags) ? resObj.tags : [];
      const nextTags = Array.from(
        new Set([...existingTags, ...(params?.tags || []).map((t) => String(t).trim()).filter(Boolean)])
      );
      affectedResourceIds = [resObj.id];
      targetFolderIds = [];
      hashExtraPayload = { tags: nextTags };
      summary = `Added tags [${nextTags.join(', ')}] to "${resObj.title}"`;
      spec = {
        resourceId: resObj.id,
        rawResource: resObj,
        expectedTags: nextTags,
        beforeState: { tags: existingTags },
        expectedStateSummary: { resourceId: resObj.id, tags: nextTags },
      };
    } else if (operationType === 'toggle_favorite') {
      const resId = String(params?.resourceId || '').trim();
      const resObj = serverResourceMap.get(resId);
      if (!resObj) throw new Error(`Resource "${resId}" not found.`);
      const isFavorite = Boolean(params?.isFavorite);
      affectedResourceIds = [resObj.id];
      targetFolderIds = [];
      hashExtraPayload = { isFavorite };
      summary = `${isFavorite ? 'Starred' : 'Unstarred'} "${resObj.title}"`;
      spec = {
        resourceId: resObj.id,
        rawResource: resObj,
        isFavorite,
        beforeState: { isFavorite: Boolean(resObj.isFavorite) },
        expectedStateSummary: { resourceId: resObj.id, isFavorite },
      };
    }
  } catch (planErr) {
    return failClosed(planErr);
  }

  // Step 3: Canonical State Hashing & Request Identity Hashing (STRICTLY FAIL-CLOSED — no 'hash_error' fallback!)
  let payloadHash;
  let requestHash;
  try {
    payloadHash = await computeCanonicalStateHash(
      operationType,
      affectedResourceIds,
      targetFolderIds,
      serverResources,
      serverFolders,
      hashExtraPayload
    );
    const requestIdentityExtra =
      operationType === 'create_folder' && hashExtraPayload
        ? { name: hashExtraPayload.name, parentId: hashExtraPayload.parentId }
        : hashExtraPayload;
    requestHash = await computeCanonicalRequestHash(
      operationType,
      affectedResourceIds,
      targetFolderIds,
      requestIdentityExtra
    );
  } catch (hashErr) {
    return failClosed(hashErr);
  }

  // Step 3.5: Pre-reservation Confirmation Expiry Check
  const intendedSteps = buildIntendedStepsForOperation(operationType, spec, { driveTokenValid });
  if (confirmationMandatory) {
    let confSnap = null;
    if (typeof getConfirmationRecord === 'function') {
      confSnap = await getConfirmationRecord(uid, effectiveOpId).catch(() => null);
    }
    const nowMs = nowFn();
    const isExpired = confSnap && (confSnap.status === 'EXPIRED' || (confSnap.expiresAt && nowMs > Number(confSnap.expiresAt)));
    if (isExpired) {
      if (confSnap.status !== 'EXPIRED' && typeof consumeConfirmation === 'function') {
        await consumeConfirmation(uid, effectiveOpId, normalizedAction, affectedResourceIds, targetFolderIds, payloadHash).catch(() => {});
      }
      const existingAct = typeof getActivityRecord === 'function' ? await getActivityRecord(uid, effectiveOpId).catch(() => null) : null;
      const expiredRecord = {
        ...(existingAct || {}),
        activityId,
        operationId: effectiveOpId,
        conversationId,
        operationType,
        payloadHash: payloadHash || existingAct?.payloadHash || '',
        requestHash: requestHash || existingAct?.requestHash || '',
        status: OPERATION_STATES.EXPIRED,
        lifecycleState: OPERATION_STATES.EXPIRED,
        confirmationStatus: 'EXPIRED',
        summary: summary || existingAct?.summary || 'Operation expired before execution.',
        affectedResourceIds,
        affectedFolderIds: targetFolderIds,
        targetResourceIds: affectedResourceIds,
        targetFolderIds,
        intendedChanges: spec?.expectedStateSummary || existingAct?.intendedChanges || {},
        intendedSteps: intendedSteps || existingAct?.intendedSteps || [],
        executedSteps: existingAct?.executedSteps || [],
        firestoreStatus: 'skipped',
        driveStatus: 'skipped',
        recoveryRequired: false,
        recoveryStatus: '',
        recoveryReason: '',
        recoveryAttempts: existingAct?.recoveryAttempts || 0,
        claimToken: existingAct?.claimToken || '',
        attemptCount: existingAct?.attemptCount || 1,
        beforeState: spec?.beforeState || existingAct?.beforeState || {},
        afterState: existingAct?.afterState || {},
        successfulOperations: existingAct?.successfulOperations || [],
        failedOperations: [`Confirmation "${effectiveOpId}" has expired.`],
        verificationResults: { verified: false, issues: [`Confirmation "${effectiveOpId}" has expired.`] },
        errorDetails: `Confirmation "${effectiveOpId}" has expired.`,
        createdAt: existingAct?.createdAt || now,
        timestamp: existingAct?.timestamp || now,
        updatedAt: nowMs,
      };
      await saveActivityRecord(uid, expiredRecord).catch(() => {});
      const expErr = new Error(`Confirmation "${effectiveOpId}" has expired.`);
      expErr.code = 'CONFIRMATION_EXPIRED';
      expErr.confirmationResult = { ok: false, expired: true, status: 'EXPIRED', opId: effectiveOpId };
      return failClosed(expErr);
    }
  }

  // Step 4: Construct Initial Record & Atomically Claim Operation for Execution (prevents concurrent race)
  const initialRecord = {
    activityId,
    operationId: effectiveOpId,
    conversationId,
    operationType,
    payloadHash,
    requestHash,
    status: legacyActivityStatus ? 'in_progress' : OPERATION_STATES.EXECUTING,
    lifecycleState: OPERATION_STATES.EXECUTING,
    timestamp: now,
    createdAt: now,
    startedAt: now,
    updatedAt: now,
    summary,
    affectedResourceIds,
    affectedFolderIds: targetFolderIds,
    targetResourceIds: affectedResourceIds,
    targetFolderIds,
    intendedChanges: spec.expectedStateSummary || {},
    intendedSteps,
    executedSteps: [],
    firestoreStatus: 'pending',
    driveStatus: driveTokenValid ? 'pending' : 'not_applicable',
    beforeState: spec.beforeState || {},
    afterState: {},
    successfulOperations: [],
    failedOperations: [],
    verificationResults: {},
    recoveryRequired: false,
    errorDetails: '',
  };

  let activeClaimRecord = initialRecord;

  if (typeof reserveOperation === 'function') {
    const claim = await reserveOperation({
      uid,
      operationId: effectiveOpId,
      record: initialRecord,
      payloadHash,
      requestHash,
      allowRetryFailed,
    });
    if (claim?.alreadyCompleted) {
      return {
        ok: true,
        idempotentDuplicate: true,
        alreadyCompleted: true,
        activityId: claim.record.activityId || effectiveOpId,
        operationId: effectiveOpId,
        activity: claim.record,
        verificationResults: claim.record.verificationResults || { verified: true },
      };
    }
    if (claim?.recoveryRequired) {
      return {
        ok: false,
        recoveryRequired: true,
        activityId: claim.record.activityId || effectiveOpId,
        operationId: effectiveOpId,
        error: `Operation "${effectiveOpId}" requires recovery reconciliation before re-running.`,
        activity: claim.record,
      };
    }
    if (claim?.terminalFailed) {
      return {
        ok: false,
        duplicateRejected: true,
        activityId: claim.record.activityId || effectiveOpId,
        operationId: effectiveOpId,
        error: `Operation "${effectiveOpId}" is already in terminal state "${claim.record.status}".`,
        activity: claim.record,
      };
    }
    if (claim?.record) {
      activeClaimRecord = claim.record;
    }
  } else if (typeof getActivityRecord === 'function') {
    const fallbackClaim = await runOperationReservationTransaction({
      uid,
      operationId: effectiveOpId,
      record: initialRecord,
      payloadHash,
      requestHash,
      allowRetryFailed,
      getSnapshot: async () => {
        const ex = await getActivityRecord(uid, effectiveOpId);
        return { exists: Boolean(ex), data: ex || {} };
      },
      writeSnapshot: async (docToWrite) => {
        await saveActivityRecord(uid, docToWrite);
      },
      nowMs: now,
    });
    if (fallbackClaim?.alreadyCompleted) {
      return {
        ok: true,
        idempotentDuplicate: true,
        alreadyCompleted: true,
        activityId: fallbackClaim.record.activityId || effectiveOpId,
        operationId: effectiveOpId,
        activity: fallbackClaim.record,
        verificationResults: fallbackClaim.record.verificationResults || { verified: true },
      };
    }
    if (fallbackClaim?.recoveryRequired || fallbackClaim?.terminalFailed) {
      return {
        ok: false,
        duplicateRejected: true,
        recoveryRequired: Boolean(fallbackClaim.recoveryRequired),
        activityId: fallbackClaim.record.activityId || effectiveOpId,
        operationId: effectiveOpId,
        error: `Operation "${effectiveOpId}" cannot be claimed (status: ${fallbackClaim.record.status}).`,
        activity: fallbackClaim.record,
      };
    }
    if (fallbackClaim?.record) {
      activeClaimRecord = fallbackClaim.record;
    }
  } else {
    await saveActivityRecord(uid, initialRecord).catch(() => {});
  }

  // Step 5: Consume Durable Confirmation Atomically if required
  if (confirmationMandatory) {
    try {
      const confResult = await consumeConfirmation(
        uid,
        effectiveOpId,
        normalizedAction,
        affectedResourceIds,
        targetFolderIds,
        payloadHash
      );
      if (confResult?.expired || confResult?.ok === false) {
        const expErr = new Error(confResult?.error || `Confirmation "${effectiveOpId}" has expired.`);
        expErr.code = 'CONFIRMATION_EXPIRED';
        expErr.confirmationResult = confResult;
        throw expErr;
      }
    } catch (confErr) {
      const isExp = confErr?.code === 'CONFIRMATION_EXPIRED' || confErr?.confirmationResult?.expired || String(confErr?.message || '').toLowerCase().includes('expired');
      const errState = isExp ? OPERATION_STATES.EXPIRED : OPERATION_STATES.FAILED;
      validateStateTransition(OPERATION_STATES.EXECUTING, errState);
      const failedRecord = {
        ...activeClaimRecord,
        status: errState,
        lifecycleState: errState,
        confirmationStatus: isExp ? 'EXPIRED' : 'REJECTED',
        errorDetails: confErr?.message || 'Confirmation consumption failed.',
        failedOperations: [confErr?.message || 'Confirmation consumption failed.'],
        verificationResults: { verified: false, issues: [confErr?.message || 'Confirmation failed'] },
        updatedAt: nowFn(),
      };
      await saveActivityRecord(uid, failedRecord).catch(() => {});
      return failClosed(confErr);
    }
  }

  let journalDoc = {
    ...activeClaimRecord,
    status: legacyActivityStatus ? 'in_progress' : OPERATION_STATES.EXECUTING,
    lifecycleState: OPERATION_STATES.EXECUTING,
    startedAt: nowFn(),
    updatedAt: nowFn(),
    confirmationStatus: confirmationMandatory ? 'CONSUMED' : 'NOT_REQUIRED',
  };
  await saveActivityRecord(uid, journalDoc).catch(() => {});

  const persistStep = async (stepPatch, extraTopPatch = {}) => {
    journalDoc = mergeJournalStepUpdate(journalDoc, stepPatch, {
      ...extraTopPatch,
      updatedAt: nowFn(),
    });
    if (typeof updateJournal === 'function') {
      await updateJournal(uid, effectiveOpId, stepPatch, extraTopPatch).catch(async () => {
        await saveActivityRecord(uid, journalDoc).catch(() => {});
      });
    } else {
      await saveActivityRecord(uid, journalDoc).catch(() => {});
    }
  };

  const successfulOperations = [];
  const failedOperations = [];
  const executedFolders = [];
  const executedMoves = [];
  const updatedResources = [];
  const driveVerificationResults = [];
  const allKnownFolders = [...serverFolders];

  const mergeDriveFoldersIntoKnown = (list) => {
    for (const item of list) {
      if (!item?.id) continue;
      const idx = allKnownFolders.findIndex((f) => f.id === item.id);
      if (idx === -1) allKnownFolders.push(item);
      else allKnownFolders[idx] = { ...allKnownFolders[idx], ...item };
    }
  };

  let driveDiverged = false;

  try {
    // STEP 6: EXECUTE PER-OPERATION WITH BEFORE/AFTER STEP JOURNALING
    if (normalizedAction === 'organization' || normalizedAction === 'move_resource') {
      const p = spec.plan;

      // 6a. Create Folders (Firestore + optional Drive)
      if (p.foldersToCreate.length > 0) {
        const preparedFolders = p.foldersToCreate.map((f) => ({
          id: f.id,
          name: f.name,
          parentId: f.parentId || null,
          icon: f.icon || '📁',
          description: f.description || '',
          driveFolderId: f.driveFolderId || '',
          createdAt: f.createdAt || now,
          updatedAt: advanceMonotonicTimestamp(f.updatedAt || now, nowFn()),
        }));
        mergeDriveFoldersIntoKnown(preparedFolders);

        if (driveTokenValid && typeof ensureDriveFolder === 'function') {
          for (const pf of preparedFolders) {
            const stepId = `create_folder_drive_${pf.id}`;
            await persistStep({ stepId, service: 'google_drive', action: 'ensure_drive_folder', targetId: pf.id, status: 'in_progress', startedAt: nowFn() });
            try {
              const driveFolderId = await ensureDriveFolder(pf, allKnownFolders);
              if (!driveFolderId) {
                throw new Error(`Google Drive folder ID missing after creation for "${pf.name}".`);
              }
              pf.driveFolderId = driveFolderId;
              mergeDriveFoldersIntoKnown([pf]);
              await persistStep({
                stepId,
                service: 'google_drive',
                action: 'ensure_drive_folder',
                targetId: pf.id,
                status: 'completed',
                completedAt: nowFn(),
                actualOutcome: { driveFolderId },
              });
            } catch (drvErr) {
              await persistStep({
                stepId,
                service: 'google_drive',
                action: 'ensure_drive_folder',
                targetId: pf.id,
                status: 'failed',
                completedAt: nowFn(),
                error: drvErr?.message || 'Drive folder creation failed.',
              });
              throw drvErr;
            }
          }
        }

        // Journal Firestore folder step before commit
        for (const pf of preparedFolders) {
          await persistStep({
            stepId: `create_folder_firestore_${pf.id}`,
            service: 'firestore',
            action: 'create_folder',
            targetId: pf.id,
            status: 'in_progress',
            startedAt: nowFn(),
          });
        }

        try {
          await commitVaultDelta(uid, { upsertFolders: preparedFolders });
          for (const pf of preparedFolders) {
            await persistStep({
              stepId: `create_folder_firestore_${pf.id}`,
              service: 'firestore',
              action: 'create_folder',
              targetId: pf.id,
              status: 'completed',
              completedAt: nowFn(),
              actualOutcome: { folderId: pf.id, name: pf.name, driveFolderId: pf.driveFolderId || '' },
            });
            executedFolders.push(pf);
            successfulOperations.push({
              type: 'create_folder',
              folderId: pf.id,
              name: pf.name,
              parentId: pf.parentId || null,
            });
          }
        } catch (fsErr) {
          for (const pf of preparedFolders) {
            await persistStep({
              stepId: `create_folder_firestore_${pf.id}`,
              service: 'firestore',
              action: 'create_folder',
              targetId: pf.id,
              status: 'failed',
              completedAt: nowFn(),
              error: fsErr?.message || 'Firestore folder commit failed.',
            });
          }
          throw fsErr;
        }
      }

      // 6b. Move Resources (Drive first with full folder pool, then Firestore commit; record successfulOperations ONLY AFTER commit!)
      if (p.moves.length > 0) {
        const pendingUpdates = [];
        for (const move of p.moves) {
          const rawRes = serverResourceMap.get(move.resourceId);
          if (!rawRes) {
            throw new Error(`Resource "${move.resourceId}" disappeared before move step.`);
          }

          let nextDriveFolderId = rawRes.driveFolderId || '';
          if (driveTokenValid && typeof moveDriveFile === 'function' && rawRes.driveFileId) {
            const driveStepId = `move_drive_${move.resourceId}`;
            await persistStep({
              stepId: driveStepId,
              service: 'google_drive',
              action: 'move_drive_file',
              targetId: move.resourceId,
              driveFileId: rawRes.driveFileId,
              status: 'in_progress',
              startedAt: nowFn(),
            });
            try {
              const driveMoveOutcome = await moveDriveFile(
                rawRes.driveFileId,
                move.toFolderId,
                rawRes.folderId || '',
                {
                  allFolders: allKnownFolders,
                  previousDriveFolderId: rawRes.driveFolderId || '',
                  move,
                }
              );
              if (driveMoveOutcome && driveMoveOutcome.skipped) {
                await persistStep({
                  stepId: driveStepId,
                  service: 'google_drive',
                  action: 'move_drive_file',
                  targetId: move.resourceId,
                  status: 'skipped',
                  completedAt: nowFn(),
                  actualOutcome: driveMoveOutcome,
                });
              } else {
                if (driveMoveOutcome?.targetDriveFolderId) {
                  nextDriveFolderId = driveMoveOutcome.targetDriveFolderId;
                }
                if (typeof verifyDriveItem === 'function') {
                  const meta = await verifyDriveItem(rawRes.driveFileId).catch(() => null);
                  if (meta && nextDriveFolderId && (!Array.isArray(meta.parents) || !meta.parents.includes(nextDriveFolderId))) {
                    throw new Error(
                      `Google Drive parent check failed for "${rawRes.title}" (${rawRes.driveFileId}): expected parent "${nextDriveFolderId}", got ${JSON.stringify(meta.parents || [])}.`
                    );
                  }
                }
                driveVerificationResults.push({
                  verified: true,
                  driveFileId: rawRes.driveFileId,
                  targetDriveFolderId: nextDriveFolderId,
                });
                await persistStep({
                  stepId: driveStepId,
                  service: 'google_drive',
                  action: 'move_drive_file',
                  targetId: move.resourceId,
                  status: 'completed',
                  completedAt: nowFn(),
                  actualOutcome: { targetDriveFolderId: nextDriveFolderId, moved: true },
                });
              }
            } catch (drvErr) {
              driveDiverged = executedMoves.length > 0 || driveVerificationResults.length > 0;
              await persistStep({
                stepId: driveStepId,
                service: 'google_drive',
                action: 'move_drive_file',
                targetId: move.resourceId,
                status: 'failed',
                completedAt: nowFn(),
                error: drvErr?.message || 'Google Drive move failed.',
              });
              throw drvErr;
            }
          }

          const updated = toAndroidCompatibleResource({
            ...rawRes,
            folderId: move.toFolderId,
            folderName: move.toFolderName,
            category: move.toFolderName,
            driveFolderId: nextDriveFolderId,
            updatedAt: advanceMonotonicTimestamp(rawRes.updatedAt, nowFn()),
          });

          pendingUpdates.push({ move, updated });
          await persistStep({
            stepId: `move_firestore_${move.resourceId}`,
            service: 'firestore',
            action: 'move_resource',
            targetId: move.resourceId,
            status: 'in_progress',
            startedAt: nowFn(),
          });
        }

        const commitList = pendingUpdates.map((item) => item.updated);
        try {
          const txRes = await commitVaultDelta(uid, { upsertResources: commitList });
          if (txRes?.skippedResourceIds?.length > 0) {
            throw new Error(
              `Concurrent write conflict skipped Firestore update for resource(s): ${txRes.skippedResourceIds.join(', ')}.`
            );
          }
          for (const { move, updated } of pendingUpdates) {
            if (typeof upsertResourceRecord === 'function') {
              await upsertResourceRecord(uid, updated).catch((err) => {
                console.warn('Subcollection record notice:', err);
              });
            }
            if (typeof upsertSearchIndexRecord === 'function') {
              const cachedText = extractedCache?.get?.(updated.id)?.extractedText || updated.summaryNotes || '';
              await upsertSearchIndexRecord(uid, updated, cachedText).catch(() => {});
            }
            await persistStep({
              stepId: `move_firestore_${move.resourceId}`,
              service: 'firestore',
              action: 'move_resource',
              targetId: move.resourceId,
              status: 'completed',
              completedAt: nowFn(),
              actualOutcome: { folderId: updated.folderId, folderName: updated.folderName, updatedAt: updated.updatedAt },
            });
            updatedResources.push(updated);
            executedMoves.push(move);
            successfulOperations.push({
              type: 'move_resource',
              resourceId: move.resourceId,
              title: move.title,
              fromFolder: move.fromFolderName,
              toFolder: move.toFolderName,
            });
          }
        } catch (fsErr) {
          if (driveVerificationResults.length > 0) {
            driveDiverged = true;
          }
          for (const { move } of pendingUpdates) {
            await persistStep({
              stepId: `move_firestore_${move.resourceId}`,
              service: 'firestore',
              action: 'move_resource',
              targetId: move.resourceId,
              status: 'failed',
              completedAt: nowFn(),
              error: fsErr?.message || 'Firestore move commit failed.',
            });
          }
          throw fsErr;
        }
      }
      spec.executedFolders = executedFolders;
      spec.executedMoves = executedMoves;
      spec.updatedResources = updatedResources;
    } else if (operationType === 'create_folder') {
      const f = { ...spec.folderToCreate };
      if (!spec.reusedExisting) {
        if (driveTokenValid && typeof ensureDriveFolder === 'function') {
          const stepId = `create_folder_drive_${f.id}`;
          await persistStep({ stepId, service: 'google_drive', action: 'ensure_drive_folder', targetId: f.id, status: 'in_progress', startedAt: nowFn() });
          try {
            const driveFolderId = await ensureDriveFolder(f, allKnownFolders);
            f.driveFolderId = driveFolderId || '';
            await persistStep({
              stepId,
              service: 'google_drive',
              action: 'ensure_drive_folder',
              targetId: f.id,
              status: 'completed',
              completedAt: nowFn(),
              actualOutcome: { driveFolderId: f.driveFolderId },
            });
          } catch (drvErr) {
            await persistStep({ stepId, service: 'google_drive', action: 'ensure_drive_folder', targetId: f.id, status: 'failed', completedAt: nowFn(), error: drvErr?.message });
            throw drvErr;
          }
        }
        const fsStepId = `create_folder_firestore_${f.id}`;
        await persistStep({ stepId: fsStepId, service: 'firestore', action: 'create_folder', targetId: f.id, status: 'in_progress', startedAt: nowFn() });
        try {
          await commitVaultDelta(uid, { upsertFolders: [f] });
          await persistStep({
            stepId: fsStepId,
            service: 'firestore',
            action: 'create_folder',
            targetId: f.id,
            status: 'completed',
            completedAt: nowFn(),
            actualOutcome: { folderId: f.id, name: f.name, driveFolderId: f.driveFolderId || '' },
          });
        } catch (fsErr) {
          if (f.driveFolderId) driveDiverged = true;
          await persistStep({ stepId: fsStepId, service: 'firestore', action: 'create_folder', targetId: f.id, status: 'failed', completedAt: nowFn(), error: fsErr?.message });
          throw fsErr;
        }
      }
      spec.folderToCreate = f;
      executedFolders.push(f);
      successfulOperations.push({ type: 'create_folder', folderId: f.id, name: f.name, parentId: f.parentId || null });
    } else if (operationType === 'delete_resource') {
      let skippedDriveDeletes = 0;
      for (const target of spec.targetResources) {
        if (target.driveFileId) {
          const drvStepId = `delete_drive_${target.id}`;
          if (driveTokenValid && typeof deleteDriveItem === 'function') {
            await persistStep({ stepId: drvStepId, service: 'google_drive', action: 'delete_drive_file', targetId: target.id, status: 'in_progress', startedAt: nowFn() });
            try {
              await deleteDriveItem(target.driveFileId);
              if (typeof verifyDriveItem === 'function') {
                const afterMeta = await verifyDriveItem(target.driveFileId).catch(() => null);
                if (afterMeta && !afterMeta.trashed) {
                  throw new Error(`Drive file "${target.driveFileId}" still active after delete.`);
                }
              }
              driveVerificationResults.push({ verified: true, driveFileId: target.driveFileId });
              await persistStep({ stepId: drvStepId, service: 'google_drive', action: 'delete_drive_file', targetId: target.id, status: 'completed', completedAt: nowFn() });
            } catch (drvErr) {
              await persistStep({ stepId: drvStepId, service: 'google_drive', action: 'delete_drive_file', targetId: target.id, status: 'failed', completedAt: nowFn(), error: drvErr?.message });
              throw drvErr;
            }
          } else {
            skippedDriveDeletes++;
          }
        } else if (target.storagePath && typeof deleteStorageFile === 'function') {
          await deleteStorageFile(target.storagePath).catch((err) => {
            console.warn('Legacy Firebase Storage delete warning:', err);
          });
        }

        await persistStep({
          stepId: `delete_firestore_${target.id}`,
          service: 'firestore',
          action: 'delete_resource',
          targetId: target.id,
          status: 'in_progress',
          startedAt: nowFn(),
        });
      }

      try {
        await commitVaultDelta(uid, {
          deleteResourceIds: spec.targetResourceIds,
          deleteRequestedAt: nowFn(),
        });
        for (const target of spec.targetResources) {
          if (typeof deleteResourceRecord === 'function') {
            await deleteResourceRecord(uid, target.id).catch(() => {});
          }
          if (typeof deleteSearchIndexRecord === 'function') {
            await deleteSearchIndexRecord(uid, target.id).catch(() => {});
          }
          await persistStep({
            stepId: `delete_firestore_${target.id}`,
            service: 'firestore',
            action: 'delete_resource',
            targetId: target.id,
            status: 'completed',
            completedAt: nowFn(),
            actualOutcome: { deleted: true },
          });
          successfulOperations.push({ type: 'delete_resource', resourceId: target.id, title: target.title });
        }
      } catch (fsErr) {
        if (driveVerificationResults.length > 0) driveDiverged = true;
        for (const target of spec.targetResources) {
          await persistStep({
            stepId: `delete_firestore_${target.id}`,
            service: 'firestore',
            action: 'delete_resource',
            targetId: target.id,
            status: 'failed',
            completedAt: nowFn(),
            error: fsErr?.message,
          });
        }
        throw fsErr;
      }
      spec.skippedDriveDeletes = skippedDriveDeletes;
    } else if (operationType === 'delete_folder') {
      const generalFolder = serverFolderMap.get('folder_general') || {
        id: 'folder_general',
        name: 'General',
        parentId: null,
        driveFolderId: '',
      };
      let generalDriveFolderId = generalFolder.driveFolderId || '';
      if (driveTokenValid && spec.containedResources.some((r) => r.driveFileId) && typeof ensureDriveFolder === 'function') {
        generalDriveFolderId = await ensureDriveFolder(generalFolder, allKnownFolders);
      }

      const evacuatedList = [];
      for (const r of spec.containedResources) {
        let nextDriveFolderId = r.driveFolderId || '';
        if (driveTokenValid && r.driveFileId && typeof moveDriveFile === 'function') {
          const drvEvacStep = `evacuate_drive_${r.id}`;
          await persistStep({ stepId: drvEvacStep, service: 'google_drive', action: 'move_drive_file', targetId: r.id, status: 'in_progress', startedAt: nowFn() });
          try {
            const resDrv = await moveDriveFile(r.driveFileId, 'folder_general', r.folderId || '', {
              allFolders: allKnownFolders,
              previousDriveFolderId: r.driveFolderId || '',
            });
            nextDriveFolderId = resDrv?.targetDriveFolderId || generalDriveFolderId || nextDriveFolderId;
            await persistStep({ stepId: drvEvacStep, service: 'google_drive', action: 'move_drive_file', targetId: r.id, status: 'completed', completedAt: nowFn() });
          } catch (drvErr) {
            await persistStep({ stepId: drvEvacStep, service: 'google_drive', action: 'move_drive_file', targetId: r.id, status: 'failed', completedAt: nowFn(), error: drvErr?.message });
            throw drvErr;
          }
        }
        evacuatedList.push(
          toAndroidCompatibleResource({
            ...r,
            folderId: 'folder_general',
            folderName: generalFolder.name || 'General',
            category: generalFolder.name || 'General',
            driveFolderId: nextDriveFolderId,
            updatedAt: advanceMonotonicTimestamp(r.updatedAt, nowFn()),
          })
        );
        await persistStep({
          stepId: `evacuate_firestore_${r.id}`,
          service: 'firestore',
          action: 'move_resource',
          targetId: r.id,
          status: 'in_progress',
          startedAt: nowFn(),
        });
      }

      if (driveTokenValid && spec.targetFolder?.driveFolderId && typeof deleteDriveItem === 'function') {
        const drvDelStep = `delete_folder_drive_${spec.targetFolder.id}`;
        await persistStep({ stepId: drvDelStep, service: 'google_drive', action: 'delete_drive_folder', targetId: spec.targetFolder.id, status: 'in_progress', startedAt: nowFn() });
        try {
          await deleteDriveItem(spec.targetFolder.driveFolderId);
          await persistStep({ stepId: drvDelStep, service: 'google_drive', action: 'delete_drive_folder', targetId: spec.targetFolder.id, status: 'completed', completedAt: nowFn() });
        } catch (drvErr) {
          await persistStep({ stepId: drvDelStep, service: 'google_drive', action: 'delete_drive_folder', targetId: spec.targetFolder.id, status: 'failed', completedAt: nowFn(), error: drvErr?.message });
          throw drvErr;
        }
      }

      const fsFolderStep = `delete_folder_firestore_${spec.targetFolder.id}`;
      await persistStep({ stepId: fsFolderStep, service: 'firestore', action: 'delete_folder', targetId: spec.targetFolder.id, status: 'in_progress', startedAt: nowFn() });
      try {
        await commitVaultDelta(uid, {
          upsertResources: evacuatedList,
          deleteFolderIds: spec.subtreeFolderIds,
          deleteRequestedAt: nowFn(),
        });
        for (const r of evacuatedList) {
          if (typeof upsertResourceRecord === 'function') await upsertResourceRecord(uid, r).catch(() => {});
          if (typeof upsertSearchIndexRecord === 'function') {
            await upsertSearchIndexRecord(uid, r, extractedCache?.get?.(r.id)?.extractedText || r.summaryNotes || '').catch(() => {});
          }
          await persistStep({ stepId: `evacuate_firestore_${r.id}`, service: 'firestore', action: 'move_resource', targetId: r.id, status: 'completed', completedAt: nowFn() });
        }
        await persistStep({ stepId: fsFolderStep, service: 'firestore', action: 'delete_folder', targetId: spec.targetFolder.id, status: 'completed', completedAt: nowFn() });
        spec.movedToGeneral = evacuatedList;
        updatedResources.push(...evacuatedList);
        successfulOperations.push({ type: 'delete_folder', folderId: spec.targetFolder.id, evacuatedCount: evacuatedList.length });
      } catch (fsErr) {
        driveDiverged = true;
        await persistStep({ stepId: fsFolderStep, service: 'firestore', action: 'delete_folder', targetId: spec.targetFolder.id, status: 'failed', completedAt: nowFn(), error: fsErr?.message });
        throw fsErr;
      }
    } else if (operationType === 'undo_organization') {
      const revertedResources = [];
      for (const rev of spec.revertMoves) {
        const rawRes = serverResourceMap.get(rev.resourceId);
        let nextDriveFolderId = rawRes.driveFolderId || '';
        if (driveTokenValid && rev.driveFileId && typeof moveDriveFile === 'function') {
          const drvStep = `undo_drive_${rev.resourceId}`;
          await persistStep({ stepId: drvStep, service: 'google_drive', action: 'move_drive_file', targetId: rev.resourceId, status: 'in_progress', startedAt: nowFn() });
          try {
            const drvOut = await moveDriveFile(rev.driveFileId, rev.previousFolderId, rawRes.folderId || '', {
              allFolders: allKnownFolders,
              previousDriveFolderId: rawRes.driveFolderId || '',
            });
            if (drvOut?.skipped) {
              await persistStep({ stepId: drvStep, service: 'google_drive', action: 'move_drive_file', targetId: rev.resourceId, status: 'skipped', completedAt: nowFn(), actualOutcome: drvOut });
            } else {
              if (drvOut?.targetDriveFolderId) nextDriveFolderId = drvOut.targetDriveFolderId;
              if (typeof verifyDriveItem === 'function') {
                const meta = await verifyDriveItem(rev.driveFileId).catch(() => null);
                if (meta && nextDriveFolderId && (!Array.isArray(meta.parents) || !meta.parents.includes(nextDriveFolderId))) {
                  throw new Error(`Google Drive undo parent check failed for "${rev.title}" (${rev.driveFileId}).`);
                }
              }
              driveVerificationResults.push({ verified: true, driveFileId: rev.driveFileId, targetDriveFolderId: nextDriveFolderId });
              await persistStep({ stepId: drvStep, service: 'google_drive', action: 'move_drive_file', targetId: rev.resourceId, status: 'completed', completedAt: nowFn(), actualOutcome: { targetDriveFolderId: nextDriveFolderId } });
            }
          } catch (drvErr) {
            driveDiverged = revertedResources.length > 0 || driveVerificationResults.length > 0;
            await persistStep({ stepId: drvStep, service: 'google_drive', action: 'move_drive_file', targetId: rev.resourceId, status: 'failed', completedAt: nowFn(), error: drvErr?.message });
            throw drvErr;
          }
        }
        revertedResources.push(
          toAndroidCompatibleResource({
            ...rawRes,
            folderId: rev.previousFolderId,
            folderName: rev.previousFolderName,
            category: rev.previousFolderName,
            driveFolderId: nextDriveFolderId,
            updatedAt: advanceMonotonicTimestamp(rawRes.updatedAt, nowFn()),
          })
        );
        await persistStep({
          stepId: `undo_firestore_${rev.resourceId}`,
          service: 'firestore',
          action: 'revert_resource',
          targetId: rev.resourceId,
          status: 'in_progress',
          startedAt: nowFn(),
        });
      }
      try {
        await commitVaultDelta(uid, { upsertResources: revertedResources });
        for (const rev of revertedResources) {
          if (typeof upsertResourceRecord === 'function') await upsertResourceRecord(uid, rev).catch(() => {});
          if (typeof upsertSearchIndexRecord === 'function') {
            await upsertSearchIndexRecord(uid, rev, extractedCache?.get?.(rev.id)?.extractedText || rev.summaryNotes || '').catch(() => {});
          }
          await persistStep({ stepId: `undo_firestore_${rev.id}`, service: 'firestore', action: 'revert_resource', targetId: rev.id, status: 'completed', completedAt: nowFn() });
          updatedResources.push(rev);
          successfulOperations.push({ resourceId: rev.id, title: rev.title, revertedToFolder: rev.folderName });
        }
      } catch (fsErr) {
        if (driveVerificationResults.length > 0) driveDiverged = true;
        throw fsErr;
      }
    } else if (operationType === 'create_note' || operationType === 'save_study_summary') {
      const noteObj = spec.noteToCreate;
      const stepId = `create_note_firestore_${noteObj.id}`;
      await persistStep({ stepId, service: 'firestore', action: operationType, targetId: noteObj.id, status: 'in_progress', startedAt: nowFn() });
      try {
        await commitVaultDelta(uid, { upsertResources: [noteObj] });
        if (typeof upsertResourceRecord === 'function') await upsertResourceRecord(uid, noteObj).catch(() => {});
        if (typeof saveExtractedContent === 'function') {
          await saveExtractedContent(uid, noteObj.id, { status: 'extracted', text: spec.content || '', error: '', meta: {} }).catch(() => {});
        }
        if (typeof upsertSearchIndexRecord === 'function') {
          await upsertSearchIndexRecord(uid, noteObj, spec.content || '').catch(() => {});
        }
        await persistStep({ stepId, service: 'firestore', action: operationType, targetId: noteObj.id, status: 'completed', completedAt: nowFn() });
        updatedResources.push(noteObj);
        successfulOperations.push({ type: operationType, resourceId: noteObj.id, title: noteObj.title, folderName: noteObj.folderName });
      } catch (fsErr) {
        await persistStep({ stepId, service: 'firestore', action: operationType, targetId: noteObj.id, status: 'failed', completedAt: nowFn(), error: fsErr?.message });
        throw fsErr;
      }
    } else if (operationType === 'add_tags' || operationType === 'toggle_favorite') {
      const rawRes = spec.rawResource;
      const updated = toAndroidCompatibleResource({
        ...rawRes,
        ...(operationType === 'add_tags'
          ? { tags: spec.expectedTags, tagsCsv: spec.expectedTags.join(',') }
          : { isFavorite: spec.isFavorite }),
        updatedAt: advanceMonotonicTimestamp(rawRes.updatedAt, nowFn()),
      });
      const stepId = `${operationType}_firestore_${updated.id}`;
      await persistStep({ stepId, service: 'firestore', action: operationType, targetId: updated.id, status: 'in_progress', startedAt: nowFn() });
      try {
        const txRes = await commitVaultDelta(uid, { upsertResources: [updated] });
        if (txRes?.skippedResourceIds?.includes(updated.id)) {
          throw new Error(`Concurrent modification prevented ${operationType} for "${updated.title}".`);
        }
        if (typeof upsertResourceRecord === 'function') await upsertResourceRecord(uid, updated).catch(() => {});
        if (typeof upsertSearchIndexRecord === 'function') {
          await upsertSearchIndexRecord(uid, updated, extractedCache?.get?.(updated.id)?.extractedText || updated.summaryNotes || '').catch(() => {});
        }
        await persistStep({ stepId, service: 'firestore', action: operationType, targetId: updated.id, status: 'completed', completedAt: nowFn() });
        updatedResources.push(updated);
        successfulOperations.push({ type: operationType, resourceId: updated.id, title: updated.title });
      } catch (fsErr) {
        await persistStep({ stepId, service: 'firestore', action: operationType, targetId: updated.id, status: 'failed', completedAt: nowFn(), error: fsErr?.message });
        throw fsErr;
      }
    }

    // STEP 7: POST-EXECUTION AUTHORITATIVE VERIFICATION
    validateStateTransition(OPERATION_STATES.EXECUTING, OPERATION_STATES.VERIFYING);
    journalDoc.lifecycleState = OPERATION_STATES.VERIFYING;

    const serverVaultAfter = await getAuthoritativeVault(uid);
    const verificationResults = await verifyOperationOutcome({
      uid,
      operationType: normalizedAction,
      spec,
      serverVaultBefore,
      serverVaultAfter,
      driveVerificationResults,
      fetchResourceRecord,
      fetchSearchIndexRecord,
    });

    const verifiedState = verificationResults.verified
      ? OPERATION_STATES.COMPLETED
      : driveDiverged
        ? OPERATION_STATES.RECOVERY_REQUIRED
        : successfulOperations.length > 0
          ? OPERATION_STATES.PARTIALLY_COMPLETED
          : OPERATION_STATES.FAILED;

    validateStateTransition(OPERATION_STATES.VERIFYING, verifiedState);

    const statusSummary = summarizeServiceStatuses(
      journalDoc.executedSteps,
      driveTokenValid ? 'not_applicable' : (affectedResourceIds.some((id) => serverResourceMap.get(id)?.driveFileId) ? 'skipped_disconnected' : 'not_applicable')
    );

    const legacyMap = {
      [OPERATION_STATES.COMPLETED]: 'success',
      [OPERATION_STATES.PARTIALLY_COMPLETED]: 'partial',
      [OPERATION_STATES.RECOVERY_REQUIRED]: 'partial',
      [OPERATION_STATES.FAILED]: 'failed',
    };

    const finalizedRecord = {
      ...journalDoc,
      status: legacyActivityStatus ? legacyMap[verifiedState] : verifiedState,
      lifecycleState: verifiedState,
      firestoreStatus: statusSummary.firestoreStatus,
      driveStatus: statusSummary.driveStatus,
      recoveryRequired: verifiedState === OPERATION_STATES.RECOVERY_REQUIRED,
      recoveryReason: verifiedState === OPERATION_STATES.RECOVERY_REQUIRED ? verificationResults.issues.join('; ') : '',
      completedAt: nowFn(),
      updatedAt: nowFn(),
      afterState: {
        completedAt: nowFn(),
        folderCount: (serverVaultAfter?.folders || []).length,
        resourceCount: (serverVaultAfter?.resources || []).length,
        ...(executedMoves.length > 0
          ? {
              movedResources: executedMoves.map((m) => ({
                resourceId: m.resourceId,
                title: m.title,
                toFolderId: m.toFolderId,
                toFolderName: m.toFolderName,
              })),
            }
          : {}),
        ...(spec.expectedStateSummary || {}),
      },
      successfulOperations,
      failedOperations: verificationResults.verified ? failedOperations : [...failedOperations, ...verificationResults.issues],
      verificationResults,
      errorDetails: verificationResults.issues.join('; '),
    };

    await saveActivityRecord(uid, finalizedRecord);

    return {
      ok: verificationResults.verified,
      status: finalizedRecord.status,
      lifecycleState: verifiedState,
      activityId,
      operationId: effectiveOpId,
      activity: finalizedRecord,
      verificationResults,
      executedFolders,
      executedMoves,
      updatedResources,
      createdFolder: spec.folderToCreate || executedFolders[0] || null,
      createdNote: spec.noteToCreate || updatedResources[0] || null,
      revertedCount: operationType === 'undo_organization' ? successfulOperations.length : 0,
      failedCount: verificationResults.verified ? 0 : Math.max(1, verificationResults.issues.length),
      undoActivityId: operationType === 'undo_organization' ? activityId : undefined,
      undoRecord: operationType === 'undo_organization' ? finalizedRecord : undefined,
      skippedDriveDeletes: spec.skippedDriveDeletes || 0,
      error: verificationResults.verified ? '' : verificationResults.issues.join('; '),
    };
  } catch (err) {
    const errorDetails = err?.message || 'Managed operation execution failed.';
    failedOperations.push(errorDetails);

    const statusSummary = summarizeServiceStatuses(
      journalDoc.executedSteps,
      driveTokenValid ? 'failed' : 'not_applicable'
    );
    const hasCompletedDriveSteps = (journalDoc.executedSteps || []).some(
      (s) => s.service === 'google_drive' && s.status === 'completed'
    );
    const hasCompletedFsSteps = (journalDoc.executedSteps || []).some(
      (s) => s.service === 'firestore' && s.status === 'completed'
    );
    const needsRecovery = Boolean(
      driveDiverged ||
        (hasCompletedDriveSteps && statusSummary.firestoreStatus !== 'completed') ||
        (hasCompletedFsSteps && statusSummary.driveStatus === 'failed') ||
        successfulOperations.length > 0
    );

    const terminalState = needsRecovery ? OPERATION_STATES.RECOVERY_REQUIRED : OPERATION_STATES.FAILED;
    const legacyErrStatus = needsRecovery && successfulOperations.length > 0 ? 'partial' : 'failed';

    const errorRecord = {
      ...activeClaimRecord,
      ...journalDoc,
      status: legacyActivityStatus ? legacyErrStatus : terminalState,
      lifecycleState: terminalState,
      firestoreStatus: statusSummary.firestoreStatus,
      driveStatus: statusSummary.driveStatus,
      recoveryRequired: needsRecovery,
      recoveryReason: needsRecovery
        ? `Cross-service or mid-execution failure requires authoritative reconciliation: ${errorDetails}`
        : '',
      recoveryStatus: needsRecovery ? 'pending_reconciliation' : '',
      updatedAt: nowFn(),
      afterState: {
        interruptedAt: nowFn(),
        movedResources: executedMoves,
      },
      successfulOperations,
      failedOperations,
      verificationResults: { verified: false, issues: [errorDetails] },
      errorDetails,
    };

    await saveActivityRecord(uid, errorRecord).catch(() => {});

    if (throwOnError && !legacyActivityStatus) {
      throw err;
    }

    return {
      ok: false,
      status: errorRecord.status,
      lifecycleState: terminalState,
      activityId,
      operationId: effectiveOpId,
      error: errorDetails,
      activity: errorRecord,
      successfulOperations,
      failedOperations,
      recoveryRequired: needsRecovery,
    };
  }
}

// Executes a verified bulk organization operation via the single universal controller
export async function executeSafeOrganization(options = {}) {
  return await executeManagedOperation({
    ...options,
    operationType: 'organization',
    legacyActivityStatus: true,
    throwOnError: false,
  });
}

// Revert a past organization or move activity safely via the single universal controller
export async function revertOrganizationActivity({
  uid,
  activityId,
  conversationId = '',
  opId = null,
  getActivityRecord,
  getAuthoritativeVault,
  commitVaultDelta,
  reserveOperation = null,
  updateJournal = null,
  upsertResourceRecord = null,
  upsertSearchIndexRecord = null,
  fetchResourceRecord = null,
  fetchSearchIndexRecord = null,
  saveActivityRecord,
  moveDriveFile = null,
  verifyDriveItem = null,
  driveTokenValid = false,
  throwOnError = true,
}) {
  return await executeManagedOperation({
    uid,
    conversationId,
    operationType: 'undo_organization',
    params: { activityId },
    opId,
    getActivityRecord,
    getAuthoritativeVault,
    commitVaultDelta,
    reserveOperation,
    updateJournal,
    upsertResourceRecord,
    upsertSearchIndexRecord,
    fetchResourceRecord,
    fetchSearchIndexRecord,
    saveActivityRecord,
    moveDriveFile,
    verifyDriveItem,
    driveTokenValid,
    legacyActivityStatus: true,
    throwOnError,
  });
}

// Browser-Refresh & Startup Recovery Reconciliation
// Detects EXECUTING, in_progress, VERIFYING, RECOVERY_REQUIRED, PARTIALLY_COMPLETED operations
// and reconciles safely against authoritative Firestore + Drive state without blind repeats or destructive actions.
export async function recoverInterruptedOperations({
  uid,
  listActivityHistory,
  getAuthoritativeVault,
  commitVaultDelta = null,
  upsertResourceRecord = null,
  upsertSearchIndexRecord = null,
  saveActivityRecord,
  verifyDriveItem = null,
  moveDriveFile = null,
  driveTokenValid = false,
  nowFn = () => Date.now(),
}) {
  if (!uid || typeof listActivityHistory !== 'function' || typeof getAuthoritativeVault !== 'function' || typeof saveActivityRecord !== 'function') {
    return { checked: 0, recovered: [], needsUserAction: [], items: [] };
  }

  const history = await listActivityHistory(uid, { maxItems: 30 }).catch(() => []);
  const interruptedStatuses = new Set([
    OPERATION_STATES.EXECUTING,
    OPERATION_STATES.VERIFYING,
    OPERATION_STATES.RECOVERY_REQUIRED,
    OPERATION_STATES.PARTIALLY_COMPLETED,
    OPERATION_STATES.RECOVERING,
    'in_progress',
    'partial',
  ]);

  const candidates = (history || []).filter((a) => interruptedStatuses.has(a?.status) || a?.recoveryRequired === true);
  if (candidates.length === 0) {
    return { checked: 0, recovered: [], needsUserAction: [], items: [] };
  }

  const vault = await getAuthoritativeVault(uid);
  const resMap = new Map((vault?.resources || []).map((r) => [r.id, r]));
  const folderMap = new Map((vault?.folders || []).map((f) => [f.id, f]));

  const recovered = [];
  const needsUserAction = [];
  const items = [];

  for (const act of candidates) {
    const actId = act.activityId || act.operationId;
    const intendedSteps = Array.isArray(act.intendedSteps) ? act.intendedSteps : [];
    const executedSteps = Array.isArray(act.executedSteps) ? act.executedSteps : [];
    const execMap = new Map(executedSteps.map((s) => [s.stepId, s]));

    const completedStepIds = [];
    const incompleteSteps = [];

    for (const step of intendedSteps) {
      const execEntry = execMap.get(step.stepId);
      if (execEntry?.status === 'completed') {
        completedStepIds.push(step.stepId);
        continue;
      }
      // Inspect actual authoritative Firestore / Drive state for non-destructive verification
      if (step.service === 'firestore' && (step.action === 'move_resource' || step.action === 'revert_resource')) {
        const cur = resMap.get(step.targetId);
        if (cur && step.intendedAfter?.folderId && cur.folderId === step.intendedAfter.folderId) {
          completedStepIds.push(step.stepId);
          continue;
        }
      } else if (step.service === 'firestore' && step.action === 'create_folder') {
        if (folderMap.has(step.targetId)) {
          completedStepIds.push(step.stepId);
          continue;
        }
      } else if (step.service === 'google_drive' && step.action === 'move_drive_file' && driveTokenValid && typeof verifyDriveItem === 'function') {
        const destFolder = folderMap.get(step.intendedAfter?.folderId);
        if (step.driveFileId && destFolder?.driveFolderId) {
          const meta = await verifyDriveItem(step.driveFileId).catch(() => null);
          if (meta && Array.isArray(meta.parents) && meta.parents.includes(destFolder.driveFolderId)) {
            completedStepIds.push(step.stepId);
            continue;
          }
        }
      }
      incompleteSteps.push(step);
    }

    // Never auto-reconcile destructive delete operations or incomplete folder creations silently
    const isDestructive = ['delete_resource', 'delete_folder'].includes(act.operationType);
    let resolution = null;

    if (intendedSteps.length > 0 && incompleteSteps.length === 0 && !isDestructive) {
      // All intended steps are already reflected in authoritative state -> safe idempotent completion
      const updatedAct = {
        ...act,
        status: OPERATION_STATES.COMPLETED,
        lifecycleState: OPERATION_STATES.COMPLETED,
        recoveryRequired: false,
        recoveryStatus: 'reconciled_already_applied',
        recoveredAt: nowFn(),
        recoveryAttempts: (Number(act.recoveryAttempts) || 0) + 1,
        updatedAt: nowFn(),
        verificationResults: {
          verified: true,
          checkedAt: nowFn(),
          source: 'startup_recovery',
          issues: [],
        },
      };
      await saveActivityRecord(uid, updatedAct).catch(() => {});
      recovered.push(updatedAct);
      resolution = { activityId: actId, outcome: 'reconciled_completed', completedSteps: completedStepIds.length, incompleteSteps: 0 };
    } else if (
      !isDestructive &&
      ['organization', 'move_resource', 'undo_organization'].includes(normalizeOperationActionType(act.operationType))
    ) {
      // Attempt safe non-destructive reconciliation of incomplete move steps when destination folders exist
      let blockedReason = '';
      const firestoreFixups = [];
      const driveStepsFixed = [];
      const fixedDriveFolderMap = new Map();

      for (const step of incompleteSteps) {
        if (step.service === 'google_drive' && step.action === 'move_drive_file') {
          if (!driveTokenValid || typeof moveDriveFile !== 'function') {
            blockedReason = 'Google Drive reconnection required to reconcile interrupted Drive file move.';
            break;
          }
          const curRes = resMap.get(step.targetId);
          const destFolderId = step.intendedAfter?.folderId;
          if (!curRes || !destFolderId || !folderMap.has(destFolderId)) {
            blockedReason = `Target resource or destination folder missing for interrupted step "${step.stepId}".`;
            break;
          }
          try {
            const drvOut = await moveDriveFile(step.driveFileId, destFolderId, curRes.folderId || '', {
              allFolders: vault.folders || [],
              previousDriveFolderId: curRes.driveFolderId || '',
            });
            if (drvOut?.skipped) {
              blockedReason = `Google Drive reconciliation skipped (${drvOut.reason || 'DRIVE_DISCONNECTED'}).`;
              break;
            }
            if (drvOut?.targetDriveFolderId) {
              fixedDriveFolderMap.set(step.targetId, drvOut.targetDriveFolderId);
            }
            driveStepsFixed.push({ stepId: step.stepId, targetDriveFolderId: drvOut?.targetDriveFolderId || '' });
          } catch (err) {
            blockedReason = `Drive reconciliation failed: ${err?.message || err}`;
            break;
          }
        } else if (step.service === 'firestore' && (step.action === 'move_resource' || step.action === 'revert_resource')) {
          const curRes = resMap.get(step.targetId);
          const destFolderId = step.intendedAfter?.folderId;
          const destFolder = folderMap.get(destFolderId);
          if (!curRes || !destFolder) {
            blockedReason = `Target resource or destination folder missing for interrupted Firestore step "${step.stepId}".`;
            break;
          }
          firestoreFixups.push(
            toAndroidCompatibleResource({
              ...curRes,
              folderId: destFolder.id,
              folderName: destFolder.name,
              category: destFolder.name,
              driveFolderId: fixedDriveFolderMap.get(curRes.id) || destFolder.driveFolderId || curRes.driveFolderId || '',
              updatedAt: advanceMonotonicTimestamp(curRes.updatedAt, nowFn()),
            })
          );
        } else {
          blockedReason = `Step "${step.stepId}" (${step.action}) requires manual review.`;
          break;
        }
      }

      if (!blockedReason && (firestoreFixups.length === 0 || typeof commitVaultDelta === 'function')) {
        try {
          if (firestoreFixups.length > 0) {
            await commitVaultDelta(uid, { upsertResources: firestoreFixups });
            for (const fRes of firestoreFixups) {
              if (typeof upsertResourceRecord === 'function') await upsertResourceRecord(uid, fRes).catch(() => {});
              if (typeof upsertSearchIndexRecord === 'function') {
                await upsertSearchIndexRecord(uid, fRes, fRes.summaryNotes || '').catch(() => {});
              }
            }
          }
          const updatedAct = {
            ...act,
            status: OPERATION_STATES.COMPLETED,
            lifecycleState: OPERATION_STATES.COMPLETED,
            recoveryRequired: false,
            recoveryStatus: 'reconciled_completed',
            recoveredAt: nowFn(),
            recoveryAttempts: (Number(act.recoveryAttempts) || 0) + 1,
            updatedAt: nowFn(),
            verificationResults: {
              verified: true,
              checkedAt: nowFn(),
              source: 'startup_recovery',
              issues: [],
            },
          };
          await saveActivityRecord(uid, updatedAct).catch(() => {});
          recovered.push(updatedAct);
          resolution = {
            activityId: actId,
            outcome: 'reconciled_completed',
            completedSteps: completedStepIds.length + driveStepsFixed.length + firestoreFixups.length,
            incompleteSteps: 0,
          };
        } catch (recErr) {
          blockedReason = recErr?.message || 'Reconciliation commit failed.';
        }
      }

      if (!resolution) {
        const flagged = {
          ...act,
          status: OPERATION_STATES.RECOVERY_REQUIRED,
          lifecycleState: OPERATION_STATES.RECOVERY_REQUIRED,
          recoveryRequired: true,
          recoveryStatus: 'needs_user_action',
          recoveryReason: blockedReason || 'Operation interrupted mid-flight; manual review required.',
          recoveryAttempts: (Number(act.recoveryAttempts) || 0) + 1,
          updatedAt: nowFn(),
        };
        await saveActivityRecord(uid, flagged).catch(() => {});
        needsUserAction.push(flagged);
        resolution = {
          activityId: actId,
          outcome: 'needs_user_action',
          reason: flagged.recoveryReason,
          completedStepIds,
          incompleteStepIds: incompleteSteps.map((s) => s.stepId),
        };
      }
    } else {
      const reason = isDestructive
        ? 'Destructive deletion was interrupted; no automatic deletion or recreation performed.'
        : 'Interrupted operation has unverified steps and requires manual inspection.';
      const flagged = {
        ...act,
        status: OPERATION_STATES.RECOVERY_REQUIRED,
        lifecycleState: OPERATION_STATES.RECOVERY_REQUIRED,
        recoveryRequired: true,
        recoveryStatus: 'needs_user_action',
        recoveryReason: reason,
        recoveryAttempts: (Number(act.recoveryAttempts) || 0) + 1,
        updatedAt: nowFn(),
      };
      await saveActivityRecord(uid, flagged).catch(() => {});
      needsUserAction.push(flagged);
      resolution = {
        activityId: actId,
        outcome: 'needs_user_action',
        reason,
        completedStepIds,
        incompleteStepIds: incompleteSteps.map((s) => s.stepId),
      };
    }

    items.push(resolution);
  }

  return {
    checked: candidates.length,
    recovered,
    needsUserAction,
    items,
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
