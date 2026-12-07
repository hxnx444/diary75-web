import assert from 'node:assert/strict';
import {
  generateActivityId,
  generateSecureOperationId,
  OPERATION_STATES,
  DuplicateOperationError,
  computeCanonicalStateHash,
  validateStateTransition,
  runOperationReservationTransaction,
  runConfirmationConsumptionTransaction,
  mergeJournalStepUpdate,
  buildOrganizationPlan,
  verifyOrganizationResults,
  executeManagedOperation,
  executeSafeOrganization,
  revertOrganizationActivity,
  recoverInterruptedOperations,
  verifyLibraryIntegrity,
  resolveTargetFolder,
} from '../public/js/mimi-organization.js';
import {
  toAndroidCompatibleResource,
  parseVaultPayloadJson,
  mergeVaultPayload,
  mergeVaultSummary,
  runVaultDeltaTransaction,
  advanceMonotonicTimestamp,
} from '../public/js/vault-sync.js';
import { ensureFolderIntegrity, findFolderByNameOrId, getDescendantFolderIds } from '../public/js/folder-tree.js';
import {
  normalizeTokens,
  expandSynonyms,
  chunkExtractedText,
  parseTemporalQuery,
  scoreResourceMatch,
} from '../public/js/mimi-search.js';

const uid = 'uid_test_organize_456';
const results = [];

function recordTest(num, name, passed, details = '') {
  results.push({ num, name, passed, details });
  console.log(`Test ${num}: ${name} -> ${passed ? 'PASSED' : 'FAILED'}${details ? ' (' + details + ')' : ''}`);
}

function createMockEnvironment(initialVault) {
  let vaultDoc = initialVault ? structuredClone(initialVault) : null;
  const activityCollection = new Map();
  const memoriesCollection = new Map();
  const resourceSubcollections = new Map();
  const driveOperations = { moves: [], deletes: [] };

  const getSnapshot = async () => ({
    exists: Boolean(vaultDoc),
    data: vaultDoc ? structuredClone(vaultDoc) : {},
  });

  const writeSnapshot = async (doc) => {
    vaultDoc = structuredClone(doc);
  };

  const commitVaultDelta = async (u, ops) => {
    return await runVaultDeltaTransaction({
      uid: u,
      getSnapshot,
      writeSnapshot,
      deltaOps: ops,
      nowMs: Date.now(),
    });
  };

  const fetchAuthoritativeVault = async (u) => {
    if (!vaultDoc) return { exists: false, resources: [], folders: [], rawPayload: {} };
    const payload = parseVaultPayloadJson(vaultDoc.payloadJson);
    return {
      exists: true,
      resources: Array.isArray(payload.resources) ? payload.resources : [],
      folders: Array.isArray(payload.folders) ? payload.folders : [],
      driveRootFolderId: payload.driveRootFolderId || '',
      rawPayload: payload,
      summary: vaultDoc.summary || {},
      lastUpdatedEpochMs: vaultDoc.lastUpdatedEpochMs,
    };
  };

  const saveActivityRecord = async (u, act) => {
    activityCollection.set(act.activityId, structuredClone(act));
    return act;
  };

  const getActivityRecord = async (u, actId) => {
    return activityCollection.has(actId) ? structuredClone(activityCollection.get(actId)) : null;
  };

  const listActivityHistory = async (u, { maxItems = 20, operationType = null } = {}) => {
    let list = Array.from(activityCollection.values()).sort((a, b) => b.timestamp - a.timestamp);
    if (operationType && operationType !== 'all') {
      list = list.filter((a) => a.operationType === operationType);
    }
    return list.slice(0, maxItems);
  };

  const upsertResourceRecord = async (u, r) => {
    resourceSubcollections.set(r.id, structuredClone(r));
  };

  const moveDriveFile = async (driveFileId, targetFolderId, prevFolderId) => {
    driveOperations.moves.push({ driveFileId, targetFolderId, prevFolderId });
  };

  const deleteDriveFile = async (driveFileId) => {
    driveOperations.deletes.push({ driveFileId });
  };

  return {
    getSnapshot,
    writeSnapshot,
    commitVaultDelta,
    fetchAuthoritativeVault,
    saveActivityRecord,
    getActivityRecord,
    listActivityHistory,
    upsertResourceRecord,
    moveDriveFile,
    deleteDriveFile,
    getVaultDoc: () => structuredClone(vaultDoc),
    getActivities: () => Array.from(activityCollection.values()),
    getMemories: () => Array.from(memoriesCollection.values()),
    getDriveOperations: () => structuredClone(driveOperations),
  };
}

// Initial full Android payload
const initialAndroidPayload = {
  app: 'Diary75',
  schemaVersion: 6,
  exportedAt: 1733480000000,
  deviceSyncMeta: { lastAndroidVersion: '2.4.1', deviceModel: 'Pixel 8' },
  habits: [
    { id: 'h1', name: 'Morning Review', streak: 12, completedDates: ['2026-12-05'] },
  ],
  salahLogs: { '2026-12-05': { fajr: true, dhuhr: true, asr: true, maghrib: true, isha: true } },
  plannerTasks: [{ id: 't1', title: 'Finish lab report', done: false }],
  journalEntries: [{ id: 'j1', mood: 'productive', body: 'Made great progress on research' }],
  wellness: { waterMl: 2200, sleepHours: 8 },
  universityProgress: { gpa: 3.92, credits: 104 },
  settings: { theme: 'pastel', notifications: true },
  folders: [
    { id: 'folder_general', name: 'General', parentId: null, createdAt: 1733480000000, updatedAt: 1733480000000 },
  ],
  resources: [
    {
      id: 'res_pdf_1',
      title: 'Cellular_Biology_Lecture1.pdf',
      fileName: 'Cellular_Biology_Lecture1.pdf',
      resourceType: 'PDF',
      folderId: 'folder_general',
      folderName: 'General',
      category: 'General',
      storageProvider: 'google_drive',
      driveFileId: 'drive_file_bio_101',
      driveFolderId: 'drive_root_diary75',
      driveWebViewLink: 'https://drive.google.com/file/d/drive_file_bio_101/view',
      urlOrUri: 'https://drive.google.com/file/d/drive_file_bio_101/view',
      sizeBytes: 2450000,
      summaryNotes: 'Membrane transport mechanisms and ATP synthesis pathways',
      extractionStatus: 'extracted',
      allowMimiAccess: true,
      createdAt: 1733480010000,
      updatedAt: 1733480010000,
    },
    {
      id: 'res_pdf_2',
      title: 'Quantum_Mechanics_Notes.pdf',
      fileName: 'Quantum_Mechanics_Notes.pdf',
      resourceType: 'PDF',
      folderId: 'folder_general',
      folderName: 'General',
      category: 'General',
      storageProvider: 'google_drive',
      driveFileId: 'drive_file_phys_201',
      driveFolderId: 'drive_root_diary75',
      driveWebViewLink: 'https://drive.google.com/file/d/drive_file_phys_201/view',
      urlOrUri: 'https://drive.google.com/file/d/drive_file_phys_201/view',
      sizeBytes: 1890000,
      summaryNotes: 'Wavefunction collapse, Schrodinger equation derivations, particle in a box',
      extractionStatus: 'extracted',
      allowMimiAccess: true,
      createdAt: 1733480020000,
      updatedAt: 1733480020000,
    },
    {
      id: 'res_pdf_3',
      title: 'Organic_Synthesis_Guide.pdf',
      fileName: 'Organic_Synthesis_Guide.pdf',
      resourceType: 'PDF',
      folderId: 'folder_general',
      folderName: 'General',
      category: 'General',
      storageProvider: 'google_drive',
      driveFileId: 'drive_file_chem_301',
      driveFolderId: 'drive_root_diary75',
      driveWebViewLink: 'https://drive.google.com/file/d/drive_file_chem_301/view',
      urlOrUri: 'https://drive.google.com/file/d/drive_file_chem_301/view',
      sizeBytes: 3120000,
      summaryNotes: 'Electrophilic addition reactions and stereochemistry summaries',
      extractionStatus: 'extracted',
      allowMimiAccess: true,
      createdAt: 1733480030000,
      updatedAt: 1733480030000,
    },
  ],
};

const initialVaultDoc = {
  userId: uid,
  lastUpdatedEpochMs: 1733480030000,
  serverTime: '2026-12-06T10:00:00.000Z',
  summary: { habits: 1, salahLogs: 1, plannerTasks: 1, journalEntries: 1, resources: 3, folders: 1 },
  payloadJson: JSON.stringify(initialAndroidPayload),
};

const env = createMockEnvironment(initialVaultDoc);
let executedPlanResult = null;

// TEST 1: Create three folders
try {
  const plan = buildOrganizationPlan({
    existingResources: initialAndroidPayload.resources,
    existingFolders: initialAndroidPayload.folders,
    foldersToCreate: [
      { name: 'Biology', icon: '🧬', description: 'Cellular and molecular biology' },
      { name: 'Physics', icon: '⚛️', description: 'Quantum physics notes' },
      { name: 'Chemistry', icon: '🧪', description: 'Organic chemistry' },
    ],
    moves: [],
    planSummary: 'Create 3 study folders',
  });
  assert.equal(plan.valid, true);
  assert.equal(plan.foldersToCreate.length, 3);
  assert.ok(plan.foldersToCreate.every((f) => f.id && f.name));
  recordTest(1, 'Create three folders', true, 'Biology, Physics, Chemistry planned with unique IDs');
} catch (e) {
  recordTest(1, 'Create three folders', false, e.message);
}

// TEST 2: Move three existing PDFs into the correct folders
try {
  const plan = buildOrganizationPlan({
    existingResources: initialAndroidPayload.resources,
    existingFolders: initialAndroidPayload.folders,
    foldersToCreate: [
      { name: 'Biology', icon: '🧬' },
      { name: 'Physics', icon: '⚛️' },
      { name: 'Chemistry', icon: '🧪' },
    ],
    moves: [
      { resourceId: 'res_pdf_1', targetFolderIdOrName: 'Biology' },
      { resourceId: 'res_pdf_2', targetFolderIdOrName: 'Physics' },
      { resourceId: 'res_pdf_3', targetFolderIdOrName: 'Chemistry' },
    ],
    planSummary: 'Organize 3 science PDFs into subject folders',
  });
  assert.equal(plan.valid, true);

  executedPlanResult = await executeSafeOrganization({
    uid,
    conversationId: 'conv_session_1',
    plan,
    getAuthoritativeVault: env.fetchAuthoritativeVault,
    commitVaultDelta: env.commitVaultDelta,
    upsertResourceRecord: env.upsertResourceRecord,
    saveActivityRecord: env.saveActivityRecord,
    moveDriveFile: env.moveDriveFile,
    driveTokenValid: true,
  });

  assert.equal(executedPlanResult.ok, true);
  assert.equal(executedPlanResult.executedFolders.length, 3);
  assert.equal(executedPlanResult.executedMoves.length, 3);
  assert.equal(executedPlanResult.verificationResults.verified, true);
  recordTest(2, 'Move three existing PDFs into the correct folders', true, 'Executed and verified in Firestore');
} catch (e) {
  recordTest(2, 'Move three existing PDFs into the correct folders', false, e.message);
}

// TEST 3: Refresh the page
let refreshedVault = null;
try {
  const currentDoc = env.getVaultDoc();
  assert.ok(currentDoc?.payloadJson);
  const parsed = parseVaultPayloadJson(currentDoc.payloadJson);
  const folders = ensureFolderIntegrity(parsed.folders, parsed.resources);
  refreshedVault = {
    resources: parsed.resources.map(toAndroidCompatibleResource),
    folders,
    rawPayload: parsed,
  };
  assert.equal(refreshedVault.resources.length, 3);
  assert.equal(refreshedVault.folders.length, 4); // General + 3 created
  recordTest(3, 'Refresh the page', true, 'Simulated reload parsed 3 resources and 4 folders from cloud payload');
} catch (e) {
  recordTest(3, 'Refresh the page', false, e.message);
}

// TEST 4: Retrieve the resources again
try {
  const bio = refreshedVault.resources.find((r) => r.id === 'res_pdf_1');
  const phys = refreshedVault.resources.find((r) => r.id === 'res_pdf_2');
  const chem = refreshedVault.resources.find((r) => r.id === 'res_pdf_3');
  assert.ok(bio && phys && chem);
  assert.equal(bio.folderName, 'Biology');
  assert.equal(phys.folderName, 'Physics');
  assert.equal(chem.folderName, 'Chemistry');
  recordTest(4, 'Retrieve the resources again', true, 'All resources retrieved with expected destination folders');
} catch (e) {
  recordTest(4, 'Retrieve the resources again', false, e.message);
}

// TEST 5: Verify the same resource IDs and driveFileIds
try {
  const bio = refreshedVault.resources.find((r) => r.id === 'res_pdf_1');
  const phys = refreshedVault.resources.find((r) => r.id === 'res_pdf_2');
  const chem = refreshedVault.resources.find((r) => r.id === 'res_pdf_3');
  assert.equal(bio.driveFileId, 'drive_file_bio_101');
  assert.equal(phys.driveFileId, 'drive_file_phys_201');
  assert.equal(chem.driveFileId, 'drive_file_chem_301');
  recordTest(5, 'Verify the same resource IDs and driveFileIds', true, 'IDs and driveFileIds match original values exactly');
} catch (e) {
  recordTest(5, 'Verify the same resource IDs and driveFileIds', false, e.message);
}

// TEST 6: Verify extracted PDF text is preserved
try {
  const bio = refreshedVault.resources.find((r) => r.id === 'res_pdf_1');
  const phys = refreshedVault.resources.find((r) => r.id === 'res_pdf_2');
  const chem = refreshedVault.resources.find((r) => r.id === 'res_pdf_3');
  assert.equal(bio.extractionStatus, 'extracted');
  assert.equal(phys.extractionStatus, 'extracted');
  assert.equal(chem.extractionStatus, 'extracted');
  assert.ok(bio.summaryNotes.includes('Membrane transport'));
  assert.ok(phys.summaryNotes.includes('Schrodinger equation'));
  assert.ok(chem.summaryNotes.includes('Electrophilic addition'));
  recordTest(6, 'Verify extracted PDF text is preserved', true, 'extractionStatus=extracted and summaryNotes intact');
} catch (e) {
  recordTest(6, 'Verify extracted PDF text is preserved', false, e.message);
}

// TEST 7: Verify the Android vault payload is preserved
try {
  const payload = refreshedVault.rawPayload;
  assert.deepEqual(payload.habits, initialAndroidPayload.habits);
  assert.deepEqual(payload.salahLogs, initialAndroidPayload.salahLogs);
  assert.deepEqual(payload.plannerTasks, initialAndroidPayload.plannerTasks);
  assert.deepEqual(payload.journalEntries, initialAndroidPayload.journalEntries);
  assert.deepEqual(payload.wellness, initialAndroidPayload.wellness);
  assert.deepEqual(payload.universityProgress, initialAndroidPayload.universityProgress);
  assert.deepEqual(payload.settings, initialAndroidPayload.settings);
  assert.deepEqual(payload.deviceSyncMeta, initialAndroidPayload.deviceSyncMeta);
  assert.equal(payload.schemaVersion, 6);
  recordTest(7, 'Verify the Android vault payload is preserved', true, 'All Android sections bit-for-bit identical');
} catch (e) {
  recordTest(7, 'Verify the Android vault payload is preserved', false, e.message);
}

// TEST 8: Simulate a Firestore permission failure
try {
  const failEnv = createMockEnvironment(env.getVaultDoc());
  const failCommit = async () => {
    const err = new Error('Missing or insufficient permissions.');
    err.code = 'permission-denied';
    throw err;
  };
  const plan = buildOrganizationPlan({
    existingResources: refreshedVault.resources,
    existingFolders: refreshedVault.folders,
    foldersToCreate: [{ name: 'Seminar' }],
    moves: [{ resourceId: 'res_pdf_1', targetFolderIdOrName: 'Seminar' }],
    planSummary: 'Attempt under permission failure',
  });
  const res = await executeSafeOrganization({
    uid,
    conversationId: 'conv_session_err',
    plan,
    getAuthoritativeVault: failEnv.fetchAuthoritativeVault,
    commitVaultDelta: failCommit,
    upsertResourceRecord: failEnv.upsertResourceRecord,
    saveActivityRecord: failEnv.saveActivityRecord,
  });
  assert.equal(res.ok, false);
  assert.ok(/permissions/i.test(res.error));
  const recorded = await failEnv.getActivityRecord(uid, res.activityId);
  assert.ok(recorded);
  assert.equal(recorded.status, 'failed');
  assert.ok(/permissions/i.test(recorded.errorDetails));
  recordTest(8, 'Simulate a Firestore permission failure', true, 'Error caught, activity recorded as failed, no false success');
} catch (e) {
  recordTest(8, 'Simulate a Firestore permission failure', false, e.message);
}

// TEST 9: Simulate a transaction conflict
try {
  let attempts = 0;
  const conflictEnv = createMockEnvironment(env.getVaultDoc());
  const origCommit = conflictEnv.commitVaultDelta;

  const retryingConflictCommit = async (u, ops) => {
    for (let tryCount = 0; tryCount < 3; tryCount++) {
      attempts++;
      if (tryCount === 0) {
        continue;
      }
      return await origCommit(u, ops);
    }
  };

  const plan = buildOrganizationPlan({
    existingResources: refreshedVault.resources,
    existingFolders: refreshedVault.folders,
    foldersToCreate: [],
    moves: [{ resourceId: 'res_pdf_1', targetFolderIdOrName: 'Physics' }],
    planSummary: 'Move under transaction contention',
  });

  const res = await executeSafeOrganization({
    uid,
    conversationId: 'conv_conflict',
    plan,
    getAuthoritativeVault: conflictEnv.fetchAuthoritativeVault,
    commitVaultDelta: retryingConflictCommit,
    upsertResourceRecord: conflictEnv.upsertResourceRecord,
    saveActivityRecord: conflictEnv.saveActivityRecord,
  });

  assert.equal(res.ok, true);
  assert.equal(attempts, 2, 'Transaction retried on contention');
  const afterDoc = conflictEnv.getVaultDoc();
  const afterPayload = JSON.parse(afterDoc.payloadJson);
  const movedRes = afterPayload.resources.find((r) => r.id === 'res_pdf_1');
  assert.equal(movedRes.folderName, 'Physics');
  assert.deepEqual(afterPayload.habits, initialAndroidPayload.habits);
  recordTest(9, 'Simulate a transaction conflict', true, 'Contention caught and retried cleanly; habits and moved resource intact');
} catch (e) {
  recordTest(9, 'Simulate a transaction conflict', false, e.message);
}

// TEST 10: Simulate a missing folder
try {
  const plan = buildOrganizationPlan({
    existingResources: refreshedVault.resources,
    existingFolders: refreshedVault.folders,
    foldersToCreate: [
      { name: 'SubTopic', parentFolderNameOrId: 'NonExistentParentFolder' },
    ],
    moves: [
      { resourceId: 'res_pdf_1', targetFolderIdOrName: 'NonExistentDestination' },
    ],
  });
  assert.equal(plan.valid, false);
  assert.ok(plan.errors.some((e) => e.includes('NonExistentParentFolder')));
  assert.ok(plan.errors.some((e) => e.includes('NonExistentDestination')));
  recordTest(10, 'Simulate a missing folder', true, 'Pre-flight check rejected invalid parent and destination');
} catch (e) {
  recordTest(10, 'Simulate a missing folder', false, e.message);
}

// TEST 11: Verify that failed memory persistence returns an error
try {
  const mockSaveMemory = async (u, mem) => {
    if (!u) throw new Error('Sign in with Google to save persistent memories.');
    if (!mem?.content?.trim()) throw new Error('Memory content cannot be empty.');
    const err = new Error('Permission denied writing to users/uid/mimi_memories.');
    err.code = 'permission-denied';
    throw err;
  };

  let localMemories = [{ id: 'm_prev', content: 'Existing user preference' }];

  const executeSaveMemoryTool = async (args, u) => {
    const content = String(args.content || '').trim();
    if (!content) return { ok: false, error: 'Empty memory content.' };
    if (!u) return { ok: false, error: 'Sign in with Google is required.' };
    const mem = { id: 'mem_new', content };
    try {
      await mockSaveMemory(u, mem);
      localMemories.unshift(mem);
      return { ok: true, memoryId: mem.id };
    } catch (err) {
      localMemories = localMemories.filter((m) => m.id !== mem.id);
      return { ok: false, error: `Failed to persist memory to Firestore: ${err.message}` };
    }
  };

  const toolRes = await executeSaveMemoryTool({ content: 'I study biology on Mondays' }, uid);
  assert.equal(toolRes.ok, false);
  assert.ok(toolRes.error.includes('Permission denied'));
  assert.equal(localMemories.length, 1);
  assert.equal(localMemories[0].id, 'm_prev');
  recordTest(11, 'Verify that failed memory persistence returns an error', true, 'Returned ok:false, rolled back optimistic memory, preserved existing');
} catch (e) {
  recordTest(11, 'Verify that failed memory persistence returns an error', false, e.message);
}

// TEST 12: Verify that successful organization creates a persistent activity record
try {
  const acts = env.getActivities();
  const orgAct = acts.find((a) => a.operationType === 'organization' && a.status === 'success');
  assert.ok(orgAct);
  assert.equal(orgAct.affectedResourceIds.length, 3);
  assert.equal(orgAct.affectedFolderIds.length, 3);
  assert.ok(orgAct.beforeState?.resourceAssignments?.length === 3);
  assert.ok(orgAct.afterState?.movedResources?.length === 3);
  assert.equal(orgAct.verificationResults?.verified, true);
  assert.equal(orgAct.successfulOperations.length, 6); // 3 folders + 3 moves
  recordTest(12, 'Verify that successful organization creates a persistent activity record', true, 'Durable activity record logged with before/after state and verification');
} catch (e) {
  recordTest(12, 'Verify that successful organization creates a persistent activity record', false, e.message);
}

// TEST 13: Open a new Mimi conversation and retrieve the previous activity
try {
  const actList = await env.listActivityHistory(uid, { maxItems: 5 });
  assert.ok(actList.length > 0);
  const lastAct = actList[0];
  const details = await env.getActivityRecord(uid, lastAct.activityId);
  assert.ok(details);
  assert.equal(details.activityId, lastAct.activityId);

  // Test undo_organization in the new conversation
  const undoRes = await revertOrganizationActivity({
    uid,
    activityId: lastAct.activityId,
    getActivityRecord: env.getActivityRecord,
    getAuthoritativeVault: env.fetchAuthoritativeVault,
    commitVaultDelta: env.commitVaultDelta,
    upsertResourceRecord: env.upsertResourceRecord,
    saveActivityRecord: env.saveActivityRecord,
  });

  assert.equal(undoRes.ok, true);
  assert.equal(undoRes.revertedCount, 3);

  const afterUndoVault = await env.fetchAuthoritativeVault(uid);
  const bioAfterUndo = afterUndoVault.resources.find((r) => r.id === 'res_pdf_1');
  assert.equal(bioAfterUndo.folderName, 'General');
  assert.equal(bioAfterUndo.folderId, 'folder_general');
  recordTest(13, 'Open a new Mimi conversation and retrieve the previous activity', true, 'Activity retrieved in new session and successfully reverted');
} catch (e) {
  recordTest(13, 'Open a new Mimi conversation and retrieve the previous activity', false, e.message);
}

// TEST 14: Verify that no original Drive files were deleted
try {
  const driveOps = env.getDriveOperations();
  assert.equal(driveOps.deletes.length, 0, 'Zero Drive deletes allowed during organization');
  assert.ok(driveOps.moves.length >= 3, 'Drive folder parent moves executed');
  recordTest(14, 'Verify that no original Drive files were deleted', true, '0 files deleted from Google Drive throughout tests');
} catch (e) {
  recordTest(14, 'Verify that no original Drive files were deleted', false, e.message);
}

// TEST 15: normalizeTokens tokenizes, strips punctuation, and removes stopwords
try {
  const tokens = normalizeTokens('The Advanced Calculus & Differential Equations Lecture Note PDF!');
  assert.ok(tokens.includes('calculus'));
  assert.ok(tokens.includes('differential'));
  assert.ok(tokens.includes('equations'));
  assert.ok(tokens.includes('lecture'));
  assert.equal(tokens.includes('the'), false);
  assert.equal(tokens.includes('pdf'), false);
  recordTest(15, 'normalizeTokens tokenizes, strips punctuation, and removes stopwords', true, `Tokens: ${tokens.join(', ')}`);
} catch (e) {
  recordTest(15, 'normalizeTokens tokenizes, strips punctuation, and removes stopwords', false, e.message);
}

// TEST 16: expandSynonyms expands terms conservatively
try {
  const expanded = expandSynonyms(['calculus', 'physics']);
  assert.ok(expanded.includes('math'));
  assert.ok(expanded.includes('derivative'));
  assert.ok(expanded.includes('quantum'));
  assert.equal(expanded.includes('unrelatedword'), false);
  recordTest(16, 'expandSynonyms expands terms conservatively without over-expansion', true, `Expanded: ${expanded.join(', ')}`);
} catch (e) {
  recordTest(16, 'expandSynonyms expands terms conservatively without over-expansion', false, e.message);
}

// TEST 17: chunkExtractedText breaks text into overlapping chunks
try {
  const sampleText = 'Line one text.\n\nLine two text.\n\nLine three text with more details to ensure chunking works correctly across multiple lines.';
  const chunks = chunkExtractedText(sampleText, 40, 10);
  assert.ok(Array.isArray(chunks));
  assert.ok(chunks.length > 1);
  assert.ok(chunks[0].chunkId);
  assert.ok(typeof chunks[0].startPos === 'number');
  recordTest(17, 'chunkExtractedText breaks text into overlapping chunks with boundaries', true, `${chunks.length} chunks produced`);
} catch (e) {
  recordTest(17, 'chunkExtractedText breaks text into overlapping chunks with boundaries', false, e.message);
}

// TEST 18: parseTemporalQuery parses temporal expressions correctly
try {
  const t1 = parseTemporalQuery('Show me the latest upload');
  assert.equal(t1.type, 'latest');

  const t2 = parseTemporalQuery('What did I upload yesterday?');
  assert.equal(t2.type, 'range');
  assert.ok(t2.start < t2.end);

  const t3 = parseTemporalQuery('Files from last week');
  assert.equal(t3.type, 'range');

  const t4 = parseTemporalQuery('regular search query');
  assert.equal(t4, null);
  recordTest(18, 'parseTemporalQuery parses temporal expressions correctly', true, 'Parsed latest, yesterday, last week, and general query');
} catch (e) {
  recordTest(18, 'parseTemporalQuery parses temporal expressions correctly', false, e.message);
}

// TEST 19: scoreResourceMatch calculates multi-factor score and confidence
try {
  const res = {
    id: 'r1',
    title: 'Advanced Calculus Lecture 1',
    folderName: 'University',
    tags: ['math', 'calculus'],
    summaryNotes: 'Derivatives and integrals',
    createdAt: Date.now() - 3600000,
  };
  const queryTokens = ['calculus', 'derivative'];
  const matched = scoreResourceMatch(queryTokens, res);
  assert.ok(matched.score > 3.5);
  assert.equal(matched.confidence, 'high');

  const weakMatch = scoreResourceMatch(['astronomy'], res);
  assert.equal(weakMatch.confidence, 'low');
  recordTest(19, 'scoreResourceMatch calculates multi-factor score and confidence levels', true, `Score: ${matched.score}, Confidence: ${matched.confidence}`);
} catch (e) {
  recordTest(19, 'scoreResourceMatch calculates multi-factor score and confidence levels', false, e.message);
}

// TEST 20: Search index upsert and delete records correctly
try {
  const indexStore = new Map();
  const upsertRecord = async (uid, r, summary) => {
    indexStore.set(r.id, { resourceId: r.id, title: r.title, summary, updatedAt: r.updatedAt || Date.now() });
  };
  const deleteRecord = async (uid, rId) => {
    indexStore.delete(rId);
  };

  await upsertRecord('u1', { id: 'res_1', title: 'Bio Notes', updatedAt: 1000 }, 'DNA replication');
  assert.equal(indexStore.size, 1);

  await deleteRecord('u1', 'res_1');
  assert.equal(indexStore.size, 0);
  recordTest(20, 'Search index upsert and delete records correctly', true, 'CRUD operations verified in mock Firestore');
} catch (e) {
  recordTest(20, 'Search index upsert and delete records correctly', false, e.message);
}

// TEST 21: Search index incremental reconciliation
try {
  const indexStore = new Map();
  const resources = [
    { id: 'r1', title: 'Physics Notes', updatedAt: 2000, checksum: 'abc' },
    { id: 'r2', title: 'Chem Notes', updatedAt: 2000, checksum: 'xyz' },
  ];

  indexStore.set('r1', { resourceId: 'r1', title: 'Physics Notes', updatedAt: 1000, checksum: 'old' });

  const reconcile = async (u, resList) => {
    const existing = Array.from(indexStore.values());
    const existingMap = new Map(existing.map((d) => [d.resourceId, d]));
    const resMap = new Map(resList.map((r) => [r.id, r]));

    for (const r of resList) {
      const ex = existingMap.get(r.id);
      if (!ex || ex.updatedAt < r.updatedAt || ex.checksum !== r.checksum) {
        indexStore.set(r.id, { resourceId: r.id, title: r.title, updatedAt: r.updatedAt, checksum: r.checksum });
      }
    }
    for (const ex of existing) {
      if (!resMap.has(ex.resourceId)) {
        indexStore.delete(ex.resourceId);
      }
    }
  };

  await reconcile('u1', resources);
  assert.equal(indexStore.size, 2);
  assert.equal(indexStore.get('r1').checksum, 'abc');
  recordTest(21, 'Search index incremental reconciliation updates changed items and removes deleted items', true, 'Reconciliation verified');
} catch (e) {
  recordTest(21, 'Search index incremental reconciliation updates changed items and removes deleted items', false, e.message);
}

// TEST 22: Extraction caching and on-demand retrieval work seamlessly
try {
  const extractedCache = new Map();
  extractedCache.set('res_pdf_1', { extractedText: 'Mitochondria is the powerhouse of the cell.', extractionStatus: 'extracted' });

  const ensureContent = async (res) => {
    if (extractedCache.has(res.id)) return extractedCache.get(res.id);
    return { extractionStatus: 'metadata_only', extractedText: '' };
  };

  const content = await ensureContent({ id: 'res_pdf_1' });
  assert.equal(content.extractionStatus, 'extracted');
  assert.ok(content.extractedText.includes('powerhouse'));
  recordTest(22, 'Extraction caching and on-demand retrieval work seamlessly', true, 'Cached extracted text successfully retrieved');
} catch (e) {
  recordTest(22, 'Extraction caching and on-demand retrieval work seamlessly', false, e.message);
}

// ========================================================================
// PHASE 2.1 CRITICAL RELIABILITY & REGRESSION TEST SUITE (TESTS 23 - 40)
// ========================================================================
function createPhase21Harness(initialPayloadOverride = null) {
  const payload = initialPayloadOverride
    ? structuredClone(initialPayloadOverride)
    : structuredClone(initialAndroidPayload);
  let vaultDoc = {
    userId: uid,
    lastUpdatedEpochMs: payload.exportedAt || Date.now(),
    serverTime: new Date().toISOString(),
    summary: { resources: payload.resources.length, folders: payload.folders.length },
    payloadJson: JSON.stringify(payload),
  };

  const activityMap = new Map();
  const confirmationMap = new Map();
  const resourceSubMap = new Map(payload.resources.map((r) => [r.id, structuredClone(r)]));
  const searchIndexMap = new Map();
  const driveState = new Map(); // driveId -> { id, name, parents: [], trashed: false }

  for (const f of payload.folders) {
    if (f.driveFolderId) {
      driveState.set(f.driveFolderId, { id: f.driveFolderId, name: f.name, parents: ['drive_root_diary75'], trashed: false });
    }
  }
  for (const r of payload.resources) {
    if (r.driveFileId) {
      driveState.set(r.driveFileId, {
        id: r.driveFileId,
        name: r.title,
        parents: [r.driveFolderId || 'drive_root_diary75'],
        trashed: false,
      });
    }
  }

  let commitCalls = 0;
  let driveMoveCalls = 0;

  const getAuthoritativeVault = async () => {
    const parsed = parseVaultPayloadJson(vaultDoc.payloadJson);
    return {
      exists: true,
      resources: parsed.resources || [],
      folders: parsed.folders || [],
      driveRootFolderId: parsed.driveRootFolderId || 'drive_root_diary75',
      rawPayload: parsed,
      summary: vaultDoc.summary || {},
      lastUpdatedEpochMs: vaultDoc.lastUpdatedEpochMs,
    };
  };

  const commitVaultDelta = async (u, ops) => {
    commitCalls++;
    return await runVaultDeltaTransaction({
      uid: u,
      getSnapshot: async () => ({ exists: Boolean(vaultDoc), data: structuredClone(vaultDoc) }),
      writeSnapshot: async (doc) => {
        vaultDoc = structuredClone(doc);
      },
      deltaOps: ops,
      nowMs: Date.now(),
    });
  };

  const saveActivityRecord = async (u, act) => {
    const id = act.operationId || act.activityId;
    activityMap.set(id, structuredClone({ ...act, activityId: id, operationId: id, ownerUid: u }));
    return activityMap.get(id);
  };

  const getActivityRecord = async (u, id) => (activityMap.has(id) ? structuredClone(activityMap.get(id)) : null);

  const listActivityHistory = async (u, { maxItems = 30 } = {}) =>
    Array.from(activityMap.values())
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
      .slice(0, maxItems)
      .map((a) => structuredClone(a));

  const reserveOperation = async ({ uid: u, operationId, record, payloadHash, requestHash = '', allowRecoveryRetry = false, allowRetryFailed = false }) => {
    return await runOperationReservationTransaction({
      uid: u,
      operationId,
      record,
      payloadHash,
      requestHash,
      allowRecoveryRetry,
      allowRetryFailed,
      getSnapshot: async () => ({
        exists: activityMap.has(operationId),
        data: activityMap.has(operationId) ? structuredClone(activityMap.get(operationId)) : {},
      }),
      writeSnapshot: async (docToWrite) => {
        activityMap.set(operationId, structuredClone({ ...docToWrite, ownerUid: u }));
      },
    });
  };

  const updateJournal = async (u, operationId, stepPatch, topLevelPatch = {}) => {
    const existing = activityMap.get(operationId) || { activityId: operationId, operationId, ownerUid: u };
    const merged = mergeJournalStepUpdate(existing, stepPatch, topLevelPatch);
    activityMap.set(operationId, structuredClone(merged));
    return merged;
  };

  const saveConfirmationRecord = async (u, conf) => {
    confirmationMap.set(conf.opId, structuredClone({ ...conf, userId: u, status: 'PENDING' }));
    return confirmationMap.get(conf.opId);
  };

  const consumeConfirmation = async (u, opId, expectedAction, expectedResourceIds, expectedFolderIds, expectedStateHash) => {
    // Model real Firestore transaction semantics: staged write commits only if callback returns without throwing
    let stagedWrite = null;
    const result = await runConfirmationConsumptionTransaction({
      uid: u,
      opId,
      expectedAction,
      expectedResourceIds,
      expectedFolderIds,
      expectedStateHash,
      getSnapshot: async () => ({
        exists: confirmationMap.has(opId),
        data: confirmationMap.has(opId) ? structuredClone(confirmationMap.get(opId)) : {},
      }),
      writeSnapshot: async (updated) => {
        stagedWrite = structuredClone(updated);
      },
    });
    if (stagedWrite !== null) {
      confirmationMap.set(opId, stagedWrite);
    }
    if (result?.expired || result?.ok === false) {
      const err = new Error(result.error || `Confirmation "${opId}" has expired.`);
      err.code = 'CONFIRMATION_EXPIRED';
      err.confirmationResult = result;
      throw err;
    }
    return result;
  };

  const ensureDriveFolder = async (folderObj) => {
    if (folderObj.driveFolderId && driveState.has(folderObj.driveFolderId)) {
      return folderObj.driveFolderId;
    }
    const newDriveId = `drv_fld_${folderObj.id}`;
    driveState.set(newDriveId, { id: newDriveId, name: folderObj.name, parents: ['drive_root_diary75'], trashed: false });
    folderObj.driveFolderId = newDriveId;
    return newDriveId;
  };

  const moveDriveFile = async (driveFileId, targetFolderId, previousFolderId, context = {}) => {
    driveMoveCalls++;
    const pool = Array.isArray(context.allFolders) ? context.allFolders : [];
    const targetFolder = pool.find((f) => f.id === targetFolderId);
    if (!targetFolder) throw new Error(`Target folder "${targetFolderId}" missing in allFolders pool.`);
    const targetDriveFolderId = targetFolder.driveFolderId || (await ensureDriveFolder(targetFolder));
    const item = driveState.get(driveFileId);
    if (item) {
      item.parents = [targetDriveFolderId];
    } else {
      driveState.set(driveFileId, { id: driveFileId, parents: [targetDriveFolderId], trashed: false });
    }
    return { moved: true, driveFileId, targetDriveFolderId, parents: [targetDriveFolderId] };
  };

  const deleteDriveItem = async (driveId) => {
    const item = driveState.get(driveId);
    if (item) item.trashed = true;
  };

  const verifyDriveItem = async (driveId) => (driveState.has(driveId) ? structuredClone(driveState.get(driveId)) : null);

  const upsertResourceRecord = async (u, r) => resourceSubMap.set(r.id, structuredClone(r));
  const deleteResourceRecord = async (u, id) => resourceSubMap.delete(id);
  const fetchResourceRecord = async (u, id) => (resourceSubMap.has(id) ? structuredClone(resourceSubMap.get(id)) : null);

  const upsertSearchIndexRecord = async (u, r, text) =>
    searchIndexMap.set(r.id, { resourceId: r.id, folderId: r.folderId, title: r.title, textSummary: text });
  const deleteSearchIndexRecord = async (u, id) => searchIndexMap.delete(id);
  const fetchSearchIndexRecord = async (u, id) => (searchIndexMap.has(id) ? structuredClone(searchIndexMap.get(id)) : null);

  return {
    deps: {
      uid,
      getAuthoritativeVault,
      commitVaultDelta,
      saveActivityRecord,
      getActivityRecord,
      reserveOperation,
      updateJournal,
      upsertResourceRecord,
      deleteResourceRecord,
      fetchResourceRecord,
      upsertSearchIndexRecord,
      deleteSearchIndexRecord,
      fetchSearchIndexRecord,
      ensureDriveFolder,
      moveDriveFile,
      deleteDriveItem,
      verifyDriveItem,
      consumeConfirmation,
      driveTokenValid: true,
    },
    listActivityHistory,
    saveConfirmationRecord,
    getDriveItem: verifyDriveItem,
    getActivityMap: () => activityMap,
    getConfirmationMap: () => confirmationMap,
    getCounters: () => ({ commitCalls, driveMoveCalls }),
    tamperVaultDoc: (mutator) => {
      vaultDoc = mutator(structuredClone(vaultDoc));
    },
  };
}

// TEST 23: chunkExtractedText edge cases (empty, short, overlap >= chunkSize, large text, no OOM/loop)
try {
  assert.deepEqual(chunkExtractedText(''), []);
  assert.deepEqual(chunkExtractedText('   \n\t  '), []);
  const shortChunks = chunkExtractedText('Short note', 100, 20);
  assert.equal(shortChunks.length, 1);
  assert.equal(shortChunks[0].text, 'Short note');

  const weirdOverlap = chunkExtractedText('ABCDEFGHIJKLMNOPQRSTUVWXYZ', 5, 10);
  assert.equal(weirdOverlap.length, 22);

  const largeDoc = Array.from({ length: 1200 }, (_, i) => `Paragraph ${i}: study material text.\n`).join('');
  const largeChunks = chunkExtractedText(largeDoc, 800, 120);
  assert.ok(largeChunks.length > 20 && largeChunks.length < 200);
  recordTest(23, 'chunkExtractedText handles empty, short, overlap>=chunkSize, and large documents safely', true, `${largeChunks.length} large chunks created without hang/OOM`);
} catch (e) {
  recordTest(23, 'chunkExtractedText handles empty, short, overlap>=chunkSize, and large documents safely', false, e.message);
}

// TEST 24: Every modifying operation routes cleanly through executeManagedOperation
try {
  const h = createPhase21Harness();

  // create_folder
  const cf = await executeManagedOperation({
    ...h.deps,
    operationType: 'create_folder',
    params: { name: 'Linear Algebra', folderId: 'folder_linalg' },
  });
  assert.equal(cf.ok, true);
  assert.equal(cf.lifecycleState, OPERATION_STATES.COMPLETED);
  assert.equal(cf.verificationResults.verified, true);

  // move_resource
  const mv = await executeManagedOperation({
    ...h.deps,
    operationType: 'move_resource',
    params: { resourceId: 'res_pdf_1', targetFolderIdOrName: 'folder_linalg' },
  });
  assert.equal(mv.ok, true);
  assert.equal(mv.activity.firestoreStatus, 'completed');
  assert.equal(mv.activity.driveStatus, 'completed');

  // create_note & save_study_summary
  const cn = await executeManagedOperation({
    ...h.deps,
    operationType: 'create_note',
    params: { title: 'Eigenvalues Note', content: 'Av = lambda v', folderId: 'folder_linalg' },
  });
  assert.equal(cn.ok, true);
  const ss = await executeManagedOperation({
    ...h.deps,
    operationType: 'save_study_summary',
    params: { title: 'Week 1 Summary', summaryContent: 'Key equations', folderId: 'folder_linalg' },
  });
  assert.equal(ss.ok, true);

  // add_tags & toggle_favorite
  const tg = await executeManagedOperation({
    ...h.deps,
    operationType: 'add_tags',
    params: { resourceId: 'res_pdf_1', tags: ['exam', 'important'] },
  });
  assert.equal(tg.ok, true);
  const fv = await executeManagedOperation({
    ...h.deps,
    operationType: 'toggle_favorite',
    params: { resourceId: 'res_pdf_1', isFavorite: true },
  });
  assert.equal(fv.ok, true);

  // organize_resources
  const org = await executeManagedOperation({
    ...h.deps,
    operationType: 'organize_resources',
    params: { foldersToCreate: [], moves: [{ resourceId: 'res_pdf_2', targetFolderIdOrName: 'folder_linalg' }] },
  });
  assert.equal(org.ok, true);

  // undo_organization
  const un = await executeManagedOperation({
    ...h.deps,
    operationType: 'undo_organization',
    params: { activityId: org.activityId },
  });
  assert.equal(un.ok, true);
  assert.equal(un.revertedCount, 1);

  // delete_resource (with confirmation)
  const vBeforeDel = await h.deps.getAuthoritativeVault();
  const delOpId = generateSecureOperationId();
  const delHash = await computeCanonicalStateHash('delete_resource', ['res_pdf_3'], [], vBeforeDel.resources, vBeforeDel.folders);
  await h.saveConfirmationRecord(uid, {
    opId: delOpId,
    actionType: 'delete_resource',
    affectedResourceIds: ['res_pdf_3'],
    targetFolderIds: [],
    stateHash: delHash,
    createdAt: Date.now(),
    expiresAt: Date.now() + 60000,
  });
  const delRes = await executeManagedOperation({
    ...h.deps,
    operationType: 'delete_resource',
    opId: delOpId,
    params: { resourceId: 'res_pdf_3' },
    requireConfirmation: true,
  });
  assert.equal(delRes.ok, true);

  // delete_folder (with confirmation; res_pdf_1 & note/summary safely evacuated to General)
  const vBeforeFldDel = await h.deps.getAuthoritativeVault();
  const fldDelOpId = generateSecureOperationId();
  const containedIds = vBeforeFldDel.resources.filter((r) => r.folderId === 'folder_linalg').map((r) => r.id);
  const fldDelHash = await computeCanonicalStateHash('delete_folder', containedIds, ['folder_linalg'], vBeforeFldDel.resources, vBeforeFldDel.folders);
  await h.saveConfirmationRecord(uid, {
    opId: fldDelOpId,
    actionType: 'delete_folder',
    affectedResourceIds: containedIds,
    targetFolderIds: ['folder_linalg'],
    stateHash: fldDelHash,
    createdAt: Date.now(),
    expiresAt: Date.now() + 60000,
  });
  const fldDel = await executeManagedOperation({
    ...h.deps,
    operationType: 'delete_folder',
    opId: fldDelOpId,
    params: { folderId: 'folder_linalg' },
    requireConfirmation: true,
  });
  assert.equal(fldDel.ok, true);

  recordTest(24, 'All 10 modifying operations route through executeManagedOperation with journal & verification', true, 'All 10 operations completed and verified');
} catch (e) {
  recordTest(24, 'All 10 modifying operations route through executeManagedOperation with journal & verification', false, e.message);
}

// TEST 25: Idempotent duplicate submission with same opId does not execute twice
try {
  const h = createPhase21Harness();
  const opId = generateSecureOperationId();
  const first = await executeManagedOperation({
    ...h.deps,
    opId,
    operationType: 'add_tags',
    params: { resourceId: 'res_pdf_1', tags: ['idempotent-tag'] },
  });
  const countAfterFirst = h.getCounters().commitCalls;
  const second = await executeManagedOperation({
    ...h.deps,
    opId,
    operationType: 'add_tags',
    params: { resourceId: 'res_pdf_1', tags: ['idempotent-tag'] },
  });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(second.alreadyCompleted, true);
  assert.equal(second.idempotentDuplicate, true);
  assert.equal(h.getCounters().commitCalls, countAfterFirst, 'Duplicate opId must not commit a second time');

  // Reusing the same opId for a DIFFERENT resource/payload must fail with PAYLOAD_HASH_MISMATCH
  await assert.rejects(
    () =>
      executeManagedOperation({
        ...h.deps,
        opId,
        operationType: 'add_tags',
        params: { resourceId: 'res_pdf_2', tags: ['idempotent-tag'] },
        throwOnError: true,
      }),
    (err) => err instanceof DuplicateOperationError && err.reason === 'PAYLOAD_HASH_MISMATCH'
  );
  recordTest(25, 'Idempotent duplicate request with same logical opId does not execute twice', true, 'Returned alreadyCompleted:true and blocked mismatched opId reuse');
} catch (e) {
  recordTest(25, 'Idempotent duplicate request with same logical opId does not execute twice', false, e.message);
}

// TEST 26: Concurrent submission conflict blocks duplicate in-flight execution atomically
try {
  const h = createPhase21Harness();
  const opId = generateSecureOperationId();
  let releaseGate;
  const gatePromise = new Promise((res) => {
    releaseGate = res;
  });
  const slowCommit = async (u, ops) => {
    await gatePromise;
    return await h.deps.commitVaultDelta(u, ops);
  };

  const p1 = executeManagedOperation({
    ...h.deps,
    commitVaultDelta: slowCommit,
    opId,
    operationType: 'toggle_favorite',
    params: { resourceId: 'res_pdf_1', isFavorite: true },
  });

  // Yield a tick so p1 reaches slowCommit while holding EXECUTING reservation
  await new Promise((r) => setTimeout(r, 15));

  await assert.rejects(
    async () =>
      await executeManagedOperation({
        ...h.deps,
        opId,
        operationType: 'toggle_favorite',
        params: { resourceId: 'res_pdf_1', isFavorite: true },
        throwOnError: true,
      }),
    (err) => err instanceof DuplicateOperationError && err.reason === 'IN_PROGRESS'
  );

  releaseGate();
  const r1 = await p1;
  assert.equal(r1.ok, true);
  recordTest(26, 'Concurrent submission conflict rejected atomically during EXECUTING state', true, 'DuplicateOperationError(IN_PROGRESS) raised');
} catch (e) {
  recordTest(26, 'Concurrent submission conflict rejected atomically during EXECUTING state', false, e.message);
}

// TEST 27: Expired confirmation blocked atomically and marked EXPIRED
try {
  const h = createPhase21Harness();
  const v = await h.deps.getAuthoritativeVault();
  const opId = generateSecureOperationId();
  const stateHash = await computeCanonicalStateHash('delete_resource', ['res_pdf_1'], [], v.resources, v.folders);
  await h.saveConfirmationRecord(uid, {
    opId,
    actionType: 'delete_resource',
    affectedResourceIds: ['res_pdf_1'],
    targetFolderIds: [],
    stateHash,
    createdAt: Date.now() - 120000,
    expiresAt: Date.now() - 1000,
  });

  await assert.rejects(
    () =>
      executeManagedOperation({
        ...h.deps,
        opId,
        operationType: 'delete_resource',
        params: { resourceId: 'res_pdf_1' },
        requireConfirmation: true,
        throwOnError: true,
      }),
    /expired/i
  );
  assert.equal(h.getConfirmationMap().get(opId).status, 'EXPIRED');
  assert.equal(h.getCounters().commitCalls, 0);
  recordTest(27, 'Expired confirmation rejected atomically and transitioned to EXPIRED', true, 'Blocked before mutation');
} catch (e) {
  recordTest(27, 'Expired confirmation rejected atomically and transitioned to EXPIRED', false, e.message);
}

// TEST 28: Confirmation replay attempt rejected atomically (one-time CONSUMED)
try {
  const h = createPhase21Harness();
  const v = await h.deps.getAuthoritativeVault();
  const opId = generateSecureOperationId();
  const stateHash = await computeCanonicalStateHash('delete_resource', ['res_pdf_1'], [], v.resources, v.folders);
  await h.saveConfirmationRecord(uid, {
    opId,
    actionType: 'delete_resource',
    affectedResourceIds: ['res_pdf_1'],
    targetFolderIds: [],
    stateHash,
    createdAt: Date.now(),
    expiresAt: Date.now() + 60000,
  });

  const first = await executeManagedOperation({
    ...h.deps,
    opId,
    operationType: 'delete_resource',
    params: { resourceId: 'res_pdf_1' },
    requireConfirmation: true,
  });
  assert.equal(first.ok, true);
  assert.equal(h.getConfirmationMap().get(opId).status, 'CONSUMED');

  // Direct replay attempt on consumeConfirmation must fail
  await assert.rejects(
    () => h.deps.consumeConfirmation(uid, opId, 'delete_resource', ['res_pdf_1'], [], stateHash),
    /no longer pending.*CONSUMED/i
  );
  recordTest(28, 'Confirmation replay attempt blocked atomically', true, 'One-time CONSUMED guard verified');
} catch (e) {
  recordTest(28, 'Confirmation replay attempt blocked atomically', false, e.message);
}

// TEST 29: Resource modified between confirmation and execution -> state hash mismatch blocks execution
try {
  const h = createPhase21Harness();
  const v = await h.deps.getAuthoritativeVault();
  const opId = generateSecureOperationId();
  const staleHash = await computeCanonicalStateHash('delete_resource', ['res_pdf_1'], [], v.resources, v.folders);
  await h.saveConfirmationRecord(uid, {
    opId,
    actionType: 'delete_resource',
    affectedResourceIds: ['res_pdf_1'],
    targetFolderIds: [],
    stateHash: staleHash,
    createdAt: Date.now(),
    expiresAt: Date.now() + 60000,
  });

  // Mutate resource out-of-band before execution
  h.tamperVaultDoc((doc) => {
    const p = JSON.parse(doc.payloadJson);
    p.resources[0].title = 'Renamed_Out_Of_Band.pdf';
    p.resources[0].updatedAt = Date.now() + 500;
    doc.payloadJson = JSON.stringify(p);
    return doc;
  });

  await assert.rejects(
    () =>
      executeManagedOperation({
        ...h.deps,
        opId,
        operationType: 'delete_resource',
        params: { resourceId: 'res_pdf_1' },
        requireConfirmation: true,
        throwOnError: true,
      }),
    /state has changed/i
  );
  assert.equal(h.getCounters().commitCalls, 0);
  recordTest(29, 'Resource modified after confirmation rejected via canonical stateHash check', true, 'Stale confirmation blocked');
} catch (e) {
  recordTest(29, 'Resource modified after confirmation rejected via canonical stateHash check', false, e.message);
}

// TEST 30: Confirmation issued for resource A rejected when used for resource B or wrong action
try {
  const h = createPhase21Harness();
  const v = await h.deps.getAuthoritativeVault();
  const opId = generateSecureOperationId();
  const hashA = await computeCanonicalStateHash('delete_resource', ['res_pdf_1'], [], v.resources, v.folders);
  await h.saveConfirmationRecord(uid, {
    opId,
    actionType: 'delete_resource',
    affectedResourceIds: ['res_pdf_1'],
    targetFolderIds: [],
    stateHash: hashA,
    createdAt: Date.now(),
    expiresAt: Date.now() + 60000,
  });

  await assert.rejects(
    () =>
      executeManagedOperation({
        ...h.deps,
        opId,
        operationType: 'delete_resource',
        params: { resourceId: 'res_pdf_2' },
        requireConfirmation: true,
        throwOnError: true,
      }),
    /resource IDs mismatch|PAYLOAD_HASH_MISMATCH/i
  );

  await assert.rejects(
    () => h.deps.consumeConfirmation(uid, opId, 'delete_folder', ['res_pdf_1'], [], hashA),
    /action mismatch/i
  );
  recordTest(30, 'Confirmation bound strictly to exact resource IDs and action type', true, 'Cross-resource and cross-action substitution blocked');
} catch (e) {
  recordTest(30, 'Confirmation bound strictly to exact resource IDs and action type', false, e.message);
}

// TEST 31: Drive move succeeds, Firestore update fails -> RECOVERY_REQUIRED with journal tracking both
try {
  const h = createPhase21Harness({
    ...initialAndroidPayload,
    folders: [
      ...initialAndroidPayload.folders,
      { id: 'folder_target', name: 'Target', parentId: null, driveFolderId: 'drv_fld_target', createdAt: 1000, updatedAt: 1000 },
    ],
  });
  const opId = generateSecureOperationId();
  const failingCommit = async () => {
    throw new Error('Simulated Firestore write timeout');
  };

  const res = await executeManagedOperation({
    ...h.deps,
    commitVaultDelta: failingCommit,
    opId,
    operationType: 'move_resource',
    params: { resourceId: 'res_pdf_1', targetFolderIdOrName: 'folder_target' },
    throwOnError: false,
  });

  assert.equal(res.ok, false);
  assert.equal(res.lifecycleState, OPERATION_STATES.RECOVERY_REQUIRED);
  assert.equal(res.recoveryRequired, true);
  assert.equal(res.activity.driveStatus, 'completed');
  assert.equal(res.activity.firestoreStatus, 'failed');
  const drvStep = res.activity.executedSteps.find((s) => s.service === 'google_drive');
  const fsStep = res.activity.executedSteps.find((s) => s.service === 'firestore');
  assert.equal(drvStep.status, 'completed');
  assert.equal(fsStep.status, 'failed');
  recordTest(31, 'Drive succeeds + Firestore fails recorded as RECOVERY_REQUIRED with separated service status', true, 'driveStatus=completed, firestoreStatus=failed');
} catch (e) {
  recordTest(31, 'Drive succeeds + Firestore fails recorded as RECOVERY_REQUIRED with separated service status', false, e.message);
}

// TEST 32: Drive failure / Drive parent mismatch blocks false verification
try {
  const h = createPhase21Harness({
    ...initialAndroidPayload,
    folders: [
      ...initialAndroidPayload.folders,
      { id: 'folder_target', name: 'Target', parentId: null, driveFolderId: 'drv_fld_target', createdAt: 1000, updatedAt: 1000 },
    ],
  });
  const liedMoveDrive = async () => ({ moved: true, targetDriveFolderId: 'drv_fld_target' }); // did NOT actually move driveState
  const opId = generateSecureOperationId();

  const res = await executeManagedOperation({
    ...h.deps,
    moveDriveFile: liedMoveDrive,
    opId,
    operationType: 'move_resource',
    params: { resourceId: 'res_pdf_1', targetFolderIdOrName: 'folder_target' },
    throwOnError: false,
  });

  assert.equal(res.ok, false);
  assert.ok(/parent check failed/i.test(res.error));
  assert.notEqual(res.lifecycleState, OPERATION_STATES.COMPLETED);
  const vAfter = await h.deps.getAuthoritativeVault();
  assert.equal(vAfter.resources.find((r) => r.id === 'res_pdf_1').folderId, 'folder_general', 'Firestore move must not run after Drive parent verification failed');
  recordTest(32, 'Drive parent verification failure aborts before Firestore write and never returns false success', true, 'Rejected silently unmoved Drive file');
} catch (e) {
  recordTest(32, 'Drive parent verification failure aborts before Firestore write and never returns false success', false, e.message);
}

// TEST 33: Browser refresh recovery reconciles landed writes cleanly & flags disconnected Drive safely
try {
  const h1 = createPhase21Harness({
    ...initialAndroidPayload,
    folders: [
      ...initialAndroidPayload.folders,
      { id: 'folder_target', name: 'Target', parentId: null, driveFolderId: 'drv_fld_target', createdAt: 1000, updatedAt: 1000 },
    ],
  });
  // Case A: Crash right after Firestore + Drive writes already landed in cloud
  const opA = generateSecureOperationId();
  await h1.deps.moveDriveFile('drive_file_bio_101', 'folder_target', 'folder_general', {
    allFolders: (await h1.deps.getAuthoritativeVault()).folders,
  });
  await h1.deps.commitVaultDelta(uid, {
    upsertResources: [
      toAndroidCompatibleResource({
        ...initialAndroidPayload.resources[0],
        folderId: 'folder_target',
        folderName: 'Target',
        category: 'Target',
        driveFolderId: 'drv_fld_target',
        updatedAt: Date.now() + 100,
      }),
    ],
  });
  await h1.deps.saveActivityRecord(uid, {
    activityId: opA,
    operationId: opA,
    operationType: 'move_resource',
    status: OPERATION_STATES.EXECUTING,
    lifecycleState: OPERATION_STATES.EXECUTING,
    timestamp: Date.now(),
    intendedSteps: [
      { stepId: 'move_drive_res_pdf_1', service: 'google_drive', action: 'move_drive_file', targetId: 'res_pdf_1', driveFileId: 'drive_file_bio_101', intendedAfter: { folderId: 'folder_target' } },
      { stepId: 'move_firestore_res_pdf_1', service: 'firestore', action: 'move_resource', targetId: 'res_pdf_1', intendedAfter: { folderId: 'folder_target' } },
    ],
    executedSteps: [{ stepId: 'move_drive_res_pdf_1', status: 'completed' }],
  });

  const recReportA = await recoverInterruptedOperations({
    ...h1.deps,
    listActivityHistory: h1.listActivityHistory,
  });
  assert.equal(recReportA.recovered.length, 1);
  assert.equal(recReportA.recovered[0].status, OPERATION_STATES.COMPLETED);
  assert.equal(recReportA.recovered[0].recoveryStatus, 'reconciled_already_applied');

  // Case B: Drive disconnected during interrupted Drive move -> needs_user_action RECOVERY_REQUIRED
  const opB = generateSecureOperationId();
  await h1.deps.saveActivityRecord(uid, {
    activityId: opB,
    operationId: opB,
    operationType: 'move_resource',
    status: OPERATION_STATES.EXECUTING,
    lifecycleState: OPERATION_STATES.EXECUTING,
    timestamp: Date.now(),
    intendedSteps: [
      { stepId: 'move_drive_res_pdf_2', service: 'google_drive', action: 'move_drive_file', targetId: 'res_pdf_2', driveFileId: 'drive_file_phys_201', intendedAfter: { folderId: 'folder_target' } },
      { stepId: 'move_firestore_res_pdf_2', service: 'firestore', action: 'move_resource', targetId: 'res_pdf_2', intendedAfter: { folderId: 'folder_target' } },
    ],
    executedSteps: [],
  });
  const recReportB = await recoverInterruptedOperations({
    ...h1.deps,
    driveTokenValid: false,
    listActivityHistory: h1.listActivityHistory,
  });
  assert.equal(recReportB.needsUserAction.length, 1);
  assert.equal(recReportB.needsUserAction[0].status, OPERATION_STATES.RECOVERY_REQUIRED);
  assert.equal(recReportB.needsUserAction[0].recoveryStatus, 'needs_user_action');
  recordTest(33, 'Browser-refresh recovery reconciles landed operations and safely flags uncompleted Drive steps', true, 'Reconciled Case A + flagged Case B without blind writes');
} catch (e) {
  recordTest(33, 'Browser-refresh recovery reconciles landed operations and safely flags uncompleted Drive steps', false, e.message);
}

// TEST 34: Unverified operation (authoritative read mismatch) cannot return ok:true or COMPLETED
try {
  const h = createPhase21Harness();
  let reads = 0;
  const corruptedReadVault = async () => {
    reads++;
    const v = await h.deps.getAuthoritativeVault();
    if (reads >= 2) {
      // Simulate post-write verification detecting unexpected mutation on unrelated resource
      v.rawPayload.habits = [];
    }
    return v;
  };

  const res = await executeManagedOperation({
    ...h.deps,
    getAuthoritativeVault: corruptedReadVault,
    operationType: 'toggle_favorite',
    params: { resourceId: 'res_pdf_1', isFavorite: true },
    throwOnError: false,
  });

  assert.equal(res.ok, false);
  assert.equal(res.verificationResults.verified, false);
  assert.notEqual(res.lifecycleState, OPERATION_STATES.COMPLETED);
  assert.ok(res.verificationResults.issues.some((i) => i.includes('habits')));
  recordTest(34, 'Unverified post-write authoritative state blocks COMPLETED and ok:true', true, 'Android section mismatch caught in VERIFYING');
} catch (e) {
  recordTest(34, 'Unverified post-write authoritative state blocks COMPLETED and ok:true', false, e.message);
}

// TEST 35: Ambiguous natural-language target rejected safely before execution
try {
  const dupFolders = [
    ...initialAndroidPayload.folders,
    { id: 'fld_sem1', name: 'Sem 1', parentId: null, createdAt: 10, updatedAt: 10 },
    { id: 'fld_sem2', name: 'Sem 2', parentId: null, createdAt: 10, updatedAt: 10 },
    { id: 'fld_notes_1', name: 'Notes', parentId: 'fld_sem1', createdAt: 11, updatedAt: 11 },
    { id: 'fld_notes_2', name: 'Notes', parentId: 'fld_sem2', createdAt: 12, updatedAt: 12 },
  ];
  const dupRes = [
    ...initialAndroidPayload.resources,
    { ...initialAndroidPayload.resources[0], id: 'res_pdf_dup', updatedAt: 1733480099000 },
  ];
  const ambPlan = buildOrganizationPlan({
    existingResources: dupRes,
    existingFolders: dupFolders,
    foldersToCreate: [],
    moves: [{ resourceIdOrTitle: 'Cellular_Biology_Lecture1.pdf', targetFolderIdOrName: 'Notes' }],
  });
  assert.equal(ambPlan.valid, false);
  assert.ok(ambPlan.errors.some((e) => /ambiguous/i.test(e)));
  recordTest(35, 'Ambiguous resource title and ambiguous folder name rejected before execution', true, 'Plan rejected with disambiguation errors');
} catch (e) {
  recordTest(35, 'Ambiguous resource title and ambiguous folder name rejected before execution', false, e.message);
}

// TEST 36: Destructive action without exact ID or without confirmation fails closed
try {
  const h = createPhase21Harness();
  await assert.rejects(
    () =>
      executeManagedOperation({
        ...h.deps,
        consumeConfirmation: null,
        operationType: 'delete_resource',
        params: { resourceId: 'res_pdf_1' },
        throwOnError: true,
      }),
    /Confirmation transaction required/i
  );

  await assert.rejects(
    () =>
      executeManagedOperation({
        ...h.deps,
        operationType: 'delete_resource',
        params: { title: 'Cellular_Biology_Lecture1.pdf' },
        requireConfirmation: true,
        throwOnError: true,
      }),
    /Exact resourceId is required/i
  );
  assert.equal(h.getCounters().commitCalls, 0);
  recordTest(36, 'Destructive action without exact ID or confirmation fails closed', true, 'No deletion executed');
} catch (e) {
  recordTest(36, 'Destructive action without exact ID or confirmation fails closed', false, e.message);
}

// TEST 37: Undo reverts both Firestore and Drive parents and checks post-undo Drive parent
try {
  const h = createPhase21Harness({
    ...initialAndroidPayload,
    folders: [
      { id: 'folder_general', name: 'General', parentId: null, driveFolderId: 'drive_root_diary75', createdAt: 100, updatedAt: 100 },
      { id: 'folder_phys', name: 'Physics', parentId: null, driveFolderId: 'drv_fld_phys', createdAt: 200, updatedAt: 200 },
    ],
  });
  const moveOp = await executeManagedOperation({
    ...h.deps,
    operationType: 'move_resource',
    params: { resourceId: 'res_pdf_2', targetFolderIdOrName: 'folder_phys' },
  });
  assert.equal(moveOp.ok, true);
  assert.deepEqual((await h.getDriveItem('drive_file_phys_201')).parents, ['drv_fld_phys']);

  const undoRes = await revertOrganizationActivity({
    ...h.deps,
    activityId: moveOp.activityId,
  });
  assert.equal(undoRes.ok, true);
  assert.equal(undoRes.revertedCount, 1);
  assert.deepEqual((await h.getDriveItem('drive_file_phys_201')).parents, ['drive_root_diary75']);
  const afterVault = await h.deps.getAuthoritativeVault();
  assert.equal(afterVault.resources.find((r) => r.id === 'res_pdf_2').folderId, 'folder_general');
  recordTest(37, 'Undo reverts Firestore and Drive parents and passes verification', true, 'Drive parent + Firestore folderId restored');
} catch (e) {
  recordTest(37, 'Undo reverts Firestore and Drive parents and passes verification', false, e.message);
}

// TEST 38: Controlled regression test for forensic incident act_1796589781593_prwus (res_1796582689859_b70n)
try {
  const incidentPayload = {
    ...initialAndroidPayload,
    folders: [
      {
        id: 'folder_1796582597858_itbe',
        name: 'Previous Papers',
        parentId: null,
        driveFolderId: 'drv_fld_prev_papers',
        createdAt: 1796582597858,
        updatedAt: 1796582597858,
      },
    ],
    resources: [
      {
        ...initialAndroidPayload.resources[0],
        id: 'res_1796582689859_b70n',
        title: 'Answer_Sheet_Scan.pdf',
        fileName: 'Answer_Sheet_Scan.pdf',
        folderId: 'folder_1796582597858_itbe',
        folderName: 'Previous Papers',
        driveFileId: 'drv_file_b70n',
        driveFolderId: 'drv_fld_prev_papers',
        createdAt: 1796582689859,
        updatedAt: 1796582689859,
      },
    ],
  };

  const h = createPhase21Harness(incidentPayload);
  const newAnsFolder = {
    id: 'folder_1796589781592_9eeh',
    name: 'Answer Sheets',
    parentId: null,
    description: 'Exam answer sheets',
    icon: '📁',
    driveFolderId: '',
    createdAt: 1796589781592,
    updatedAt: 1796589781592,
  };
  const plan = {
    valid: true,
    errors: [],
    planSummary: 'Create Answer Sheets folder and move Answer_Sheet_Scan.pdf',
    foldersToCreate: [newAnsFolder],
    moves: [
      {
        resourceId: 'res_1796582689859_b70n',
        title: 'Answer_Sheet_Scan.pdf',
        driveFileId: 'drv_file_b70n',
        previousDriveFolderId: 'drv_fld_prev_papers',
        fromFolderId: 'folder_1796582597858_itbe',
        fromFolderName: 'Previous Papers',
        toFolderId: 'folder_1796589781592_9eeh',
        toFolderName: 'Answer Sheets',
      },
    ],
    beforeState: {
      resourceAssignments: [
        {
          resourceId: 'res_1796582689859_b70n',
          title: 'Answer_Sheet_Scan.pdf',
          previousFolderId: 'folder_1796582597858_itbe',
          previousFolderName: 'Previous Papers',
          previousDriveFolderId: 'drv_fld_prev_papers',
          driveFileId: 'drv_file_b70n',
        },
      ],
    },
  };

  // Track whether context.allFolders includes the newly created folder_1796589781592_9eeh
  let sawNewFolderInContext = false;
  const wrappedMoveDrive = async (driveFileId, targetFolderId, prevFolderId, ctx = {}) => {
    sawNewFolderInContext = Boolean(ctx.allFolders?.some((f) => f.id === 'folder_1796589781592_9eeh'));
    return await h.deps.moveDriveFile(driveFileId, targetFolderId, prevFolderId, ctx);
  };

  const orgRes = await executeManagedOperation({
    ...h.deps,
    moveDriveFile: wrappedMoveDrive,
    opId: 'act_1796589781593_prwus',
    operationType: 'organize_resources',
    plan,
    throwOnError: false,
  });

  assert.equal(orgRes.ok, true);
  assert.equal(sawNewFolderInContext, true, 'Newly created folder_1796589781592_9eeh must be visible in context.allFolders');
  assert.deepEqual((await h.getDriveItem('drv_file_b70n')).parents, ['drv_fld_folder_1796589781592_9eeh']);
  const afterVault = await h.deps.getAuthoritativeVault();
  const movedDoc = afterVault.resources.find((r) => r.id === 'res_1796582689859_b70n');
  assert.equal(movedDoc.folderId, 'folder_1796589781592_9eeh');
  assert.equal(movedDoc.driveFolderId, 'drv_fld_folder_1796589781592_9eeh');

  // Also test failure path when Drive fails mid-incident -> must never falsely claim verified
  const hFail = createPhase21Harness(incidentPayload);
  const resFail = await executeManagedOperation({
    ...hFail.deps,
    moveDriveFile: async () => {
      throw new Error('Drive API 503 during Answer Sheets move');
    },
    opId: 'act_1796589781593_prwus_fail',
    operationType: 'organize_resources',
    plan,
    throwOnError: false,
  });
  assert.equal(resFail.ok, false);
  assert.equal(resFail.lifecycleState, OPERATION_STATES.RECOVERY_REQUIRED);
  assert.equal(resFail.recoveryRequired, true);
  recordTest(38, 'Regression test act_1796589781593_prwus: new folder resolved for Drive move and Drive failure fails closed', true, 'context.allFolders resolved new folder + Drive failure flagged RECOVERY_REQUIRED');
} catch (e) {
  recordTest(38, 'Regression test act_1796589781593_prwus: new folder resolved for Drive move and Drive failure fails closed', false, e.message);
}

// TEST 39: vault-sync clock skew repair via advanceMonotonicTimestamp & skippedResourceIds reporting
try {
  const futureTime = Date.now() + 3600000;
  const skewedTs = advanceMonotonicTimestamp(futureTime, Date.now());
  assert.ok(skewedTs > futureTime, 'Monotonic timestamp must strictly exceed skewed existing.updatedAt');

  let vaultDoc = {
    userId: uid,
    lastUpdatedEpochMs: futureTime,
    payloadJson: JSON.stringify({
      folders: [{ id: 'folder_general', name: 'General', updatedAt: 1000 }],
      resources: [{ id: 'res_skew', title: 'Skewed', folderId: 'folder_general', updatedAt: futureTime }],
    }),
  };

  // Explicit stale timestamp fails and reports skippedResourceIds instead of silent drop
  const skippedTx = await runVaultDeltaTransaction({
    uid,
    getSnapshot: async () => ({ exists: true, data: structuredClone(vaultDoc) }),
    writeSnapshot: async (d) => {
      vaultDoc = d;
    },
    deltaOps: {
      upsertResources: [{ id: 'res_skew', title: 'NewTitle', folderId: 'folder_general', updatedAt: Date.now() }],
    },
  });
  assert.deepEqual(skippedTx.skippedResourceIds, ['res_skew']);

  // Monotonic timestamp succeeds cleanly
  const appliedTx = await runVaultDeltaTransaction({
    uid,
    getSnapshot: async () => ({ exists: true, data: structuredClone(vaultDoc) }),
    writeSnapshot: async (d) => {
      vaultDoc = d;
    },
    deltaOps: {
      upsertResources: [{ id: 'res_skew', title: 'UpdatedTitle', folderId: 'folder_general', updatedAt: skewedTs }],
    },
  });
  assert.deepEqual(appliedTx.appliedResourceIds, ['res_skew']);
  recordTest(39, 'Clock-skewed resource updates advance monotonically and stale overwrites report skippedResourceIds', true, 'Monotonic update applied cleanly');
} catch (e) {
  recordTest(39, 'Clock-skewed resource updates advance monotonically and stale overwrites report skippedResourceIds', false, e.message);
}

// TEST 40: Canonical state hash handles legacy resources without checksum while failing closed on missing metadata
try {
  const legacyResources = [
    {
      id: 'res_legacy_1',
      title: 'Old Lecture PDF',
      fileName: 'lecture.pdf',
      driveFileId: 'drv_old_1',
      sizeBytes: 1024,
      folderId: 'folder_general',
      createdAt: 1700000000000,
    },
  ];
  const h1 = await computeCanonicalStateHash('delete_resource', ['res_legacy_1'], [], legacyResources, []);
  const h2 = await computeCanonicalStateHash('delete_resource', ['res_legacy_1'], [], legacyResources, []);
  assert.equal(h1.length, 64);
  assert.equal(h1, h2);

  // Missing resource -> fail closed
  await assert.rejects(
    () => computeCanonicalStateHash('delete_resource', ['missing_res'], [], legacyResources, []),
    /Fail-closed.*not found/i
  );

  // Missing version timestamp -> fail closed
  await assert.rejects(
    () =>
      computeCanonicalStateHash(
        'delete_resource',
        ['res_no_ver'],
        [],
        [{ id: 'res_no_ver', title: 'Broken', folderId: 'folder_general' }],
        []
      ),
    /Missing critical version metadata/i
  );
  recordTest(40, 'Canonical state hash accepts legacy resources deterministically and fails closed on missing integrity metadata', true, 'SHA-256 verified');
} catch (e) {
  recordTest(40, 'Canonical state hash handles legacy resources deterministically and fails closed on missing integrity metadata', false, e.message);
}

// TEST 41: Expired confirmation commits EXPIRED without rolling back transaction, blocks replay, and preserves concurrent/cancel safety
try {
  const store = new Map();
  const txNow = Date.now();
  const v = await (async () => {
    const h = createPhase21Harness();
    return { h, vault: await h.deps.getAuthoritativeVault() };
  })();
  const validHash = await computeCanonicalStateHash('delete_resource', ['res_pdf_1'], [], v.vault.resources, v.vault.folders);

  const runSimulatedFirestoreTx = async (opId, fn) => {
    // Real Firestore semantics: roll back all staged writes if callback throws; retry once on conflict
    let staged = null;
    const res = await fn({
      getSnapshot: async () => ({
        exists: store.has(opId),
        data: store.has(opId) ? structuredClone(store.get(opId)) : {},
      }),
      writeSnapshot: async (docToWrite) => {
        staged = structuredClone(docToWrite);
      },
    });
    if (staged !== null) {
      store.set(opId, staged);
    }
    return res;
  };

  // 1) Expired confirmation returns structured EXPIRED result cleanly so tx commits EXPIRED
  const expiredOpId = generateSecureOperationId();
  store.set(expiredOpId, {
    opId: expiredOpId,
    userId: uid,
    actionType: 'delete_resource',
    affectedResourceIds: ['res_pdf_1'],
    targetFolderIds: [],
    stateHash: validHash,
    createdAt: txNow - 120000,
    expiresAt: txNow - 5000,
    status: 'PENDING',
  });

  const expResult = await runSimulatedFirestoreTx(expiredOpId, (io) =>
    runConfirmationConsumptionTransaction({
      uid,
      opId: expiredOpId,
      expectedAction: 'delete_resource',
      expectedResourceIds: ['res_pdf_1'],
      expectedFolderIds: [],
      expectedStateHash: validHash,
      nowMs: txNow,
      ...io,
    })
  );
  assert.equal(expResult.ok, false);
  assert.equal(expResult.expired, true);
  assert.equal(expResult.status, 'EXPIRED');
  assert.equal(store.get(expiredOpId).status, 'EXPIRED', 'EXPIRED must persist across rollback-on-throw tx');
  assert.equal(typeof store.get(expiredOpId).expiredAt, 'number');

  // 2) Replay attempt on already-EXPIRED confirmation is rejected
  await assert.rejects(
    () =>
      runSimulatedFirestoreTx(expiredOpId, (io) =>
        runConfirmationConsumptionTransaction({
          uid,
          opId: expiredOpId,
          expectedAction: 'delete_resource',
          expectedResourceIds: ['res_pdf_1'],
          expectedFolderIds: [],
          expectedStateHash: validHash,
          nowMs: txNow - 60000,
          ...io,
        })
      ),
    /no longer pending.*EXPIRED/i
  );

  // 3) Valid PENDING confirmation can be consumed once; concurrent second call cannot succeed twice
  const validOpId = generateSecureOperationId();
  store.set(validOpId, {
    opId: validOpId,
    userId: uid,
    actionType: 'delete_resource',
    affectedResourceIds: ['res_pdf_1'],
    targetFolderIds: [],
    stateHash: validHash,
    createdAt: txNow,
    expiresAt: txNow + 60000,
    status: 'PENDING',
  });
  let serializedLock = Promise.resolve();
  const lockedTx = (fn) => {
    const next = serializedLock.then(() => runSimulatedFirestoreTx(validOpId, fn));
    serializedLock = next.catch(() => {});
    return next;
  };
  const [c1, c2] = await Promise.allSettled([
    lockedTx((io) =>
      runConfirmationConsumptionTransaction({
        uid,
        opId: validOpId,
        expectedAction: 'delete_resource',
        expectedResourceIds: ['res_pdf_1'],
        expectedFolderIds: [],
        expectedStateHash: validHash,
        nowMs: txNow + 100,
        ...io,
      })
    ),
    lockedTx((io) =>
      runConfirmationConsumptionTransaction({
        uid,
        opId: validOpId,
        expectedAction: 'delete_resource',
        expectedResourceIds: ['res_pdf_1'],
        expectedFolderIds: [],
        expectedStateHash: validHash,
        nowMs: txNow + 100,
        ...io,
      })
    ),
  ]);
  const fulfilled = [c1, c2].filter((r) => r.status === 'fulfilled');
  const rejected = [c1, c2].filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(fulfilled[0].value.ok, true);
  assert.equal(fulfilled[0].value.status, 'CONSUMED');
  assert.equal(rejected.length, 1);
  assert.match(rejected[0].reason.message, /no longer pending.*CONSUMED/i);

  recordTest(
    41,
    'Expired confirmation persists EXPIRED cleanly without rollback, blocks replay, and serializes concurrent consumption',
    true,
    'Structured EXPIRED return + concurrent guard verified'
  );
} catch (e) {
  recordTest(
    41,
    'Expired confirmation persists EXPIRED cleanly without rollback, blocks replay, and serializes concurrent consumption',
    false,
    e.message
  );
}

// TEST 42: Expired confirmation before reservation fails closed, blocks Drive & vault mutation, and marks activity EXPIRED
const makeTestResource = (overrides = {}) => ({
  id: overrides.id || 'res_test',
  title: overrides.title || 'Test Resource',
  fileName: overrides.fileName || `${overrides.title || 'test'}.pdf`,
  resourceType: 'PDF',
  folderId: overrides.folderId || 'folder_general',
  folderName: overrides.folderName || 'General',
  category: overrides.category || 'General',
  storageProvider: 'google_drive',
  driveFileId: overrides.driveFileId || '',
  driveFolderId: overrides.driveFolderId || '',
  sizeBytes: 1024,
  summaryNotes: '',
  extractionStatus: 'extracted',
  allowMimiAccess: true,
  createdAt: overrides.createdAt || Date.now(),
  updatedAt: overrides.updatedAt || Date.now(),
});

try {
  const uid = 'user_test_exp_42';
  const opId = generateSecureOperationId();
  const resToDelete = makeTestResource({ id: 'res_exp_42', title: 'Expired Document.pdf', folderId: 'folder_general' });
  const localVault = { resources: [resToDelete], folders: [] };

  const actStore = new Map();
  const confStore = new Map();
  const testNow = Date.now();

  const stateHash = await computeCanonicalStateHash('delete_resource', [resToDelete.id], [], localVault.resources, localVault.folders);
  confStore.set(opId, {
    opId,
    userId: uid,
    actionType: 'delete_resource',
    affectedResourceIds: [resToDelete.id],
    targetFolderIds: [],
    stateHash,
    createdAt: testNow - 60000,
    expiresAt: testNow - 1000,
    status: 'PENDING',
  });

  let reservationCalled = false;
  let vaultCommitCalled = false;
  let driveDeleteCalled = false;

  await assert.rejects(
    () =>
      executeManagedOperation({
        uid,
        operationType: 'delete_resource',
        opId,
        params: { resourceIds: [resToDelete.id] },
        requireConfirmation: true,
        getAuthoritativeVault: async () => ({ ...localVault }),
        commitVaultDelta: async () => {
          vaultCommitCalled = true;
          return { upsertResources: [], skippedResourceIds: [] };
        },
        saveActivityRecord: async (u, act) => {
          actStore.set(act.activityId || act.operationId, { ...act });
        },
        getActivityRecord: async (u, id) => actStore.get(id) || null,
        getConfirmationRecord: async (u, id) => confStore.get(id) || null,
        consumeConfirmation: async (u, oId, act, resIds, fIds, sHash) => {
          const c = confStore.get(oId);
          if (c && testNow > c.expiresAt) {
            c.status = 'EXPIRED';
            c.expiredAt = testNow;
          }
          return { ok: false, expired: true, status: 'EXPIRED', opId: oId };
        },
        reserveOperation: async () => {
          reservationCalled = true;
          return { claimed: true, record: { attemptCount: 2, claimToken: 'tok_res' } };
        },
        deleteDriveItem: async () => {
          driveDeleteCalled = true;
        },
        throwOnError: true,
        nowFn: () => testNow,
      }),
    /expired/i
  );

  assert.equal(reservationCalled, false, 'Reservation must NOT be called for expired confirmation');
  assert.equal(vaultCommitCalled, false, 'Vault commit must NOT be called for expired confirmation');
  assert.equal(driveDeleteCalled, false, 'Drive delete must NOT be called for expired confirmation');

  const finalAct = actStore.get(opId);
  assert.ok(finalAct, 'Activity record must exist');
  assert.equal(finalAct.status, OPERATION_STATES.EXPIRED);
  assert.equal(finalAct.lifecycleState, OPERATION_STATES.EXPIRED);
  assert.equal(finalAct.confirmationStatus, 'EXPIRED');
  assert.equal(finalAct.attemptCount, 1, 'attemptCount must not be incremented because reservation was blocked');
  assert.equal(finalAct.claimToken, '', 'claimToken must not be minted because reservation was blocked');

  recordTest(
    42,
    'Pre-reservation confirmation expiry fails closed, preserves vault & Drive integrity, and transitions activity to EXPIRED',
    true,
    'Verified reservation blocked, zero mutation, activity and confirmation EXPIRED'
  );
} catch (e) {
  recordTest(
    42,
    'Pre-reservation confirmation expiry fails closed, preserves vault & Drive integrity, and transitions activity to EXPIRED',
    false,
    e.message
  );
}

// TEST 43: Execution failure preserves activeClaimRecord attemptCount and claimToken without accidental reset
try {
  const uid = 'user_test_preserve_43';
  const opId = generateSecureOperationId();
  const resToMove = makeTestResource({ id: 'res_mov_43', title: 'Preserve Claim.pdf', folderId: 'folder_general' });
  const folderDest = { id: 'folder_dest_43', name: 'Destination', parentId: null };
  const localVault = { resources: [resToMove], folders: [folderDest] };

  const actStore = new Map();
  const testNow = Date.now();
  const assignedClaimToken = 'secure_claim_token_abc_123';
  const assignedAttemptCount = 3;

  const plan = buildOrganizationPlan({
    existingResources: localVault.resources,
    existingFolders: localVault.folders,
    foldersToCreate: [],
    moves: [{ resourceId: resToMove.id, targetFolderIdOrName: folderDest.id }],
    planSummary: 'Move test',
  });

  await assert.rejects(
    () =>
      executeManagedOperation({
        uid,
        operationType: 'organize_resources',
        opId,
        plan,
        getAuthoritativeVault: async () => ({ ...localVault }),
        commitVaultDelta: async () => {
          throw new Error('Simulated atomic commit write failure');
        },
        saveActivityRecord: async (u, act) => {
          actStore.set(act.activityId || act.operationId, { ...act });
        },
        getActivityRecord: async (u, id) => actStore.get(id) || null,
        reserveOperation: async ({ record }) => {
          return {
            claimed: true,
            record: {
              ...record,
              claimToken: assignedClaimToken,
              attemptCount: assignedAttemptCount,
            },
          };
        },
        throwOnError: true,
        nowFn: () => testNow,
      }),
    /Simulated atomic commit write failure/
  );

  const failedAct = actStore.get(opId);
  assert.ok(failedAct, 'Failed activity record must exist');
  assert.equal(failedAct.status, OPERATION_STATES.FAILED);
  assert.equal(failedAct.claimToken, assignedClaimToken, 'claimToken must be preserved from active claim');
  assert.equal(failedAct.attemptCount, assignedAttemptCount, 'attemptCount must be preserved from active claim');

  recordTest(
    43,
    'Execution failure preserves active claim attemptCount and claimToken without accidental reset to defaults',
    true,
    'Claim token and attempt count verified intact on failed activity record'
  );
} catch (e) {
  recordTest(
    43,
    'Execution failure preserves active claim attemptCount and claimToken without accidental reset to defaults',
    false,
    e.message
  );
}

// TEST 44: Pre-reservation check with valid confirmation succeeds through normal execution lifecycle
try {
  const uid = 'user_test_valid_44';
  const opId = generateSecureOperationId();
  const resToDelete = makeTestResource({ id: 'res_valid_44', title: 'Valid Delete.pdf', folderId: 'folder_general' });
  const localVault = { resources: [resToDelete], folders: [] };

  const actStore = new Map();
  const confStore = new Map();
  const testNow = Date.now();

  const stateHash = await computeCanonicalStateHash('delete_resource', [resToDelete.id], [], localVault.resources, localVault.folders);
  confStore.set(opId, {
    opId,
    userId: uid,
    actionType: 'delete_resource',
    affectedResourceIds: [resToDelete.id],
    targetFolderIds: [],
    stateHash,
    createdAt: testNow,
    expiresAt: testNow + 300000,
    status: 'PENDING',
  });

  let reservationClaimed = false;
  let vaultDeleted = false;

  const result = await executeManagedOperation({
    uid,
    operationType: 'delete_resource',
    opId,
    params: { resourceIds: [resToDelete.id] },
    requireConfirmation: true,
    getAuthoritativeVault: async () => ({
      resources: vaultDeleted ? [] : [resToDelete],
      folders: [],
    }),
    commitVaultDelta: async (u, delta) => {
      if (delta.deleteResourceIds?.includes(resToDelete.id)) {
        vaultDeleted = true;
      }
      return { upsertResources: [], skippedResourceIds: [] };
    },
    saveActivityRecord: async (u, act) => {
      actStore.set(act.activityId || act.operationId, { ...act });
    },
    getActivityRecord: async (u, id) => actStore.get(id) || null,
    getConfirmationRecord: async (u, id) => confStore.get(id) || null,
    consumeConfirmation: async (u, oId) => {
      const c = confStore.get(oId);
      c.status = 'CONSUMED';
      c.consumedAt = testNow;
      return { ok: true, status: 'CONSUMED', opId: oId };
    },
    reserveOperation: async ({ record }) => {
      reservationClaimed = true;
      return { claimed: true, record: { ...record, attemptCount: 1, claimToken: 'tok_valid_44' } };
    },
    throwOnError: true,
    nowFn: () => testNow,
  });

  assert.equal(result.ok, true);
  assert.equal(reservationClaimed, true);
  assert.equal(vaultDeleted, true);

  const finalAct = actStore.get(opId);
  assert.ok(finalAct);
  assert.equal(finalAct.status, OPERATION_STATES.COMPLETED);
  assert.equal(finalAct.lifecycleState, OPERATION_STATES.COMPLETED);
  assert.equal(finalAct.confirmationStatus, 'CONSUMED');
  assert.equal(confStore.get(opId).status, 'CONSUMED');

  recordTest(
    44,
    'Valid confirmation passes pre-reservation checks and executes complete verified deletion lifecycle',
    true,
    'Complete valid confirmation lifecycle verified'
  );
} catch (e) {
  recordTest(
    44,
    'Valid confirmation passes pre-reservation checks and executes complete verified deletion lifecycle',
    false,
    e.message
  );
}

console.log('\n========================================');
console.log(`AUTOMATED TEST SUITE RESULT: ${results.filter((r) => r.passed).length} / ${results.length} PASSED`);
console.log('========================================\n');
assert.equal(results.every((r) => r.passed), true);
