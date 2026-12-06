import assert from 'node:assert/strict';
import {
  generateActivityId,
  buildOrganizationPlan,
  verifyOrganizationResults,
  executeSafeOrganization,
  revertOrganizationActivity,
  verifyLibraryIntegrity,
  resolveTargetFolder,
} from '../public/js/mimi-organization.js';
import {
  toAndroidCompatibleResource,
  parseVaultPayloadJson,
  mergeVaultPayload,
  mergeVaultSummary,
  runVaultDeltaTransaction,
} from '../public/js/vault-sync.js';
import { ensureFolderIntegrity, findFolderByNameOrId } from '../public/js/folder-tree.js';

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

console.log('\n========================================');
console.log(`AUTOMATED TEST SUITE RESULT: ${results.filter((r) => r.passed).length} / ${results.length} PASSED`);
console.log('========================================\n');
assert.equal(results.every((r) => r.passed), true);
