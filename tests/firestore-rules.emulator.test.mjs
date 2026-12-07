import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails,
} from '@firebase/rules-unit-testing';
import {
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  query,
  orderBy,
  limit,
  runTransaction,
  onSnapshot,
  writeBatch,
  setLogLevel,
} from 'firebase/firestore';
import {
  OPERATION_STATES,
  computeCanonicalStateHash,
  computeCanonicalRequestHash,
  runOperationReservationTransaction,
  runConfirmationConsumptionTransaction,
  mergeJournalStepUpdate,
} from '../public/js/mimi-organization.js';
import { runVaultDeltaTransaction } from '../public/js/vault-sync.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RULES_PATH = path.resolve(__dirname, '../firestore.rules.candidate');

const UID_OWNER = 'uid_owner_diary75_test';
const UID_OTHER = 'uid_other_intruder_999';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);

// Mirrors sanitizeActivityForFirestore in public/js/firebase-client.js (lines 651-707)
function sanitizeActivityForFirestore(uid, activity) {
  const docId = String(activity.activityId || activity.operationId || '').trim();
  if (!docId) throw new Error('Missing activityId.');
  const now = Date.now();
  return {
    activityId: docId,
    operationId: String(activity.operationId || docId),
    ownerUid: String(activity.ownerUid || uid),
    conversationId: String(activity.conversationId || ''),
    operationType: String(activity.operationType || 'organization'),
    payloadHash: String(activity.payloadHash || ''),
    requestHash: String(activity.requestHash || ''),
    timestamp: Number(activity.timestamp) || now,
    createdAt: Number(activity.createdAt) || Number(activity.timestamp) || now,
    updatedAt: Number(activity.updatedAt) || now,
    ...(activity.startedAt ? { startedAt: Number(activity.startedAt) } : {}),
    ...(activity.completedAt ? { completedAt: Number(activity.completedAt) } : {}),
    ...(activity.recoveredAt ? { recoveredAt: Number(activity.recoveredAt) } : {}),
    status: String(activity.status || 'PLANNED'),
    lifecycleState: String(activity.lifecycleState || activity.status || 'PLANNED'),
    summary: String(activity.summary || '').trim(),
    affectedResourceIds: Array.isArray(activity.affectedResourceIds) ? activity.affectedResourceIds : [],
    affectedFolderIds: Array.isArray(activity.affectedFolderIds) ? activity.affectedFolderIds : [],
    targetResourceIds: Array.isArray(activity.targetResourceIds)
      ? activity.targetResourceIds
      : Array.isArray(activity.affectedResourceIds)
        ? activity.affectedResourceIds
        : [],
    targetFolderIds: Array.isArray(activity.targetFolderIds)
      ? activity.targetFolderIds
      : Array.isArray(activity.affectedFolderIds)
        ? activity.affectedFolderIds
        : [],
    intendedChanges:
      activity.intendedChanges && typeof activity.intendedChanges === 'object' ? activity.intendedChanges : {},
    intendedSteps: Array.isArray(activity.intendedSteps) ? activity.intendedSteps : [],
    executedSteps: Array.isArray(activity.executedSteps) ? activity.executedSteps : [],
    firestoreStatus: String(activity.firestoreStatus || 'pending'),
    driveStatus: String(activity.driveStatus || 'not_applicable'),
    recoveryRequired: Boolean(activity.recoveryRequired),
    recoveryStatus: String(activity.recoveryStatus || ''),
    recoveryReason: String(activity.recoveryReason || ''),
    recoveryAttempts: Number(activity.recoveryAttempts) || 0,
    confirmationStatus: String(activity.confirmationStatus || ''),
    claimToken: String(activity.claimToken || ''),
    attemptCount: Number(activity.attemptCount) || 1,
    beforeState: activity.beforeState && typeof activity.beforeState === 'object' ? activity.beforeState : {},
    afterState: activity.afterState && typeof activity.afterState === 'object' ? activity.afterState : {},
    successfulOperations: Array.isArray(activity.successfulOperations) ? activity.successfulOperations : [],
    failedOperations: Array.isArray(activity.failedOperations) ? activity.failedOperations : [],
    verificationResults:
      activity.verificationResults && typeof activity.verificationResults === 'object'
        ? activity.verificationResults
        : {},
    errorDetails: String(activity.errorDetails || ''),
  };
}

function makeConfirmationRecord(uid, overrides = {}) {
  const now = overrides.createdAt ?? Date.now();
  return {
    opId: overrides.opId || 'op_confirm_001',
    userId: overrides.userId ?? uid,
    actionType: overrides.actionType || 'delete_resource',
    affectedResourceIds: overrides.affectedResourceIds ?? ['res_1'],
    targetFolderIds: overrides.targetFolderIds ?? [],
    stateHash: overrides.stateHash ?? HASH_A,
    createdAt: now,
    expiresAt: overrides.expiresAt ?? now + 15 * 60 * 1000,
    status: overrides.status ?? 'PENDING',
    ...(overrides.consumedAt !== undefined ? { consumedAt: overrides.consumedAt } : {}),
    ...(overrides.cancelledAt !== undefined ? { cancelledAt: overrides.cancelledAt } : {}),
    ...(overrides.expiredAt !== undefined ? { expiredAt: overrides.expiredAt } : {}),
  };
}

async function assertDeniedWithPermissionError(promise, label) {
  let rejectedErr = null;
  try {
    await assertFails(promise);
  } catch (err) {
    throw new Error(`[${label}] Expected operation to fail, but it threw assertion error: ${err?.message || err}`);
  }
  try {
    await promise;
  } catch (err) {
    rejectedErr = err;
  }
  if (!rejectedErr) {
    throw new Error(`[${label}] Expected PERMISSION_DENIED rejection, but succeeded.`);
  }
  const code = String(rejectedErr.code || '');
  const msg = String(rejectedErr.message || '');
  assert.ok(
    code.includes('permission-denied') || msg.includes('PERMISSION_DENIED') || msg.includes('Missing or insufficient permissions'),
    `[${label}] Expected permission-denied error, got code="${code}" msg="${msg}"`
  );
}

const results = [];
async function runCase(id, name, fn) {
  try {
    await fn();
    results.push({ id, name, passed: true, details: 'OK' });
    console.log(`${id}: ${name} -> PASSED`);
  } catch (err) {
    results.push({ id, name, passed: false, details: err?.message || String(err) });
    console.error(`${id}: ${name} -> FAILED: ${err?.stack || err}`);
  }
}

async function main() {
  setLogLevel('error');
  const rulesText = fs.readFileSync(RULES_PATH, 'utf8');
  const [host, portStr] = (process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8188').split(':');
  const port = Number(portStr) || 8188;

  const testEnv = await initializeTestEnvironment({
    projectId: 'diary75-rules-test',
    firestore: {
      rules: rulesText,
      host,
      port,
    },
  });

  const ownerCtx = () => testEnv.authenticatedContext(UID_OWNER);
  const otherCtx = () => testEnv.authenticatedContext(UID_OTHER);
  const unauthCtx = () => testEnv.unauthenticatedContext();

  try {
    // =========================================================================
    // REQUIRED ALLOWED TESTS (A1 - A12)
    // =========================================================================

    await runCase('A1', 'Shared vault sync/diary_vault read, snapshot, and delta transaction preserving Android fields', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const vaultRef = doc(db, 'users', UID_OWNER, 'sync', 'diary_vault');

      // Seed an Android-created vault containing unknown top-level & resource fields
      await testEnv.withSecurityRulesDisabled(async (adminCtx) => {
        const adminDb = adminCtx.firestore();
        await setDoc(doc(adminDb, 'users', UID_OWNER, 'sync', 'diary_vault'), {
          userId: UID_OWNER,
          lastUpdatedEpochMs: 1700000000000,
          serverTime: new Date(1700000000000).toISOString(),
          summary: { resources: 1, folders: 1, habits: 4, salahStreak: 7 },
          payloadJson: JSON.stringify({
            app: 'Diary75-Android',
            schemaVersion: 5,
            habits: [{ id: 'h1', name: 'Read daily' }],
            salahLogs: { fajr: true },
            folders: [
              { id: 'folder_general', name: 'General', parentId: null, createdAt: 1700000000000, updatedAt: 1700000000000 },
            ],
            resources: [
              {
                id: 'res_android_1',
                title: 'Android Note',
                folderId: 'folder_general',
                folderName: 'General',
                androidLocalExtra: 'keep_me',
                createdAt: 1700000000000,
                updatedAt: 1700000000000,
              },
            ],
          }),
        });
      });

      // Owner onSnapshot subscription receives initial state
      const snapshotSeen = await new Promise((resolve, reject) => {
        const unsub = onSnapshot(
          vaultRef,
          (snap) => {
            unsub();
            resolve(snap.data());
          },
          (err) => {
            unsub();
            reject(err);
          }
        );
      });
      assert.equal(snapshotSeen.summary.salahStreak, 7);

      // Exact commitVaultDelta transaction pattern
      const txResult = await assertSucceeds(
        runTransaction(db, async (tx) => {
          return await runVaultDeltaTransaction({
            uid: UID_OWNER,
            nowMs: Date.now(),
            deltaOps: {
              upsertFolders: [{ id: 'folder_study', name: 'Study', parentId: null, createdAt: 1700000001000, updatedAt: 1700000001000 }],
              upsertResources: [{ id: 'res_web_2', title: 'Web PDF', folderId: 'folder_study', folderName: 'Study', createdAt: 1700000001000, updatedAt: 1700000001000 }],
            },
            getSnapshot: async () => {
              const s = await tx.get(vaultRef);
              return { exists: s.exists(), data: s.exists() ? s.data() : {} };
            },
            writeSnapshot: async (vaultDoc) => {
              tx.set(vaultRef, vaultDoc, { merge: true });
            },
          });
        })
      );

      assert.equal(txResult.skipped, false);
      const afterSnap = await assertSucceeds(getDoc(vaultRef));
      const parsed = JSON.parse(afterSnap.data().payloadJson);
      assert.deepEqual(parsed.salahLogs, { fajr: true });
      assert.equal(parsed.habits[0].id, 'h1');
      assert.equal(parsed.resources.find((r) => r.id === 'res_android_1').androidLocalExtra, 'keep_me');
      assert.equal(afterSnap.data().summary.salahStreak, 7);
      assert.equal(afterSnap.data().summary.resources, 2);
    });

    await runCase('A2', 'Existing collections & Android subcollections owner read/write', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const now = Date.now();

      // User root document
      await assertSucceeds(setDoc(doc(db, 'users', UID_OWNER), { uid: UID_OWNER, updatedAt: now }, { merge: true }));
      assert.equal((await assertSucceeds(getDoc(doc(db, 'users', UID_OWNER)))).data().uid, UID_OWNER);

      // resources
      await assertSucceeds(
        setDoc(doc(db, 'users', UID_OWNER, 'resources', 'res_1'), {
          id: 'res_1',
          title: 'Calculus Notes',
          folderId: 'folder_general',
          updatedAt: now,
        }, { merge: true })
      );

      // resource_contents
      await assertSucceeds(
        setDoc(doc(db, 'users', UID_OWNER, 'resource_contents', 'res_1'), {
          resourceId: 'res_1',
          extractionStatus: 'extracted',
          extractedText: 'Derivatives and integrals',
          updatedAt: now,
        }, { merge: true })
      );

      // resource_search_index
      await assertSucceeds(
        setDoc(doc(db, 'users', UID_OWNER, 'resource_search_index', 'res_1'), {
          resourceId: 'res_1',
          title: 'Calculus Notes',
          normalizedTokens: ['calculus', 'notes'],
          updatedAt: now,
        }, { merge: true })
      );

      // mimi_conversations + messages subcollection + batch delete
      await assertSucceeds(
        setDoc(doc(db, 'users', UID_OWNER, 'mimi_conversations', 'conv_1'), {
          id: 'conv_1',
          title: 'Study Help',
          updatedAt: now,
        }, { merge: true })
      );
      await assertSucceeds(
        setDoc(doc(db, 'users', UID_OWNER, 'mimi_conversations', 'conv_1', 'messages', 'msg_1'), {
          id: 'msg_1',
          role: 'user',
          text: 'Hello Mimi',
          timestamp: now,
        })
      );
      const msgs = await assertSucceeds(
        getDocs(query(collection(db, 'users', UID_OWNER, 'mimi_conversations', 'conv_1', 'messages'), orderBy('timestamp', 'desc'), limit(10)))
      );
      assert.equal(msgs.size, 1);

      // mimi_memories CRUD
      await assertSucceeds(
        setDoc(doc(db, 'users', UID_OWNER, 'mimi_memories', 'mem_1'), {
          id: 'mem_1',
          content: 'Prefers concise summaries',
          category: 'preference',
          updatedAt: now,
        }, { merge: true })
      );
      await assertSucceeds(deleteDoc(doc(db, 'users', UID_OWNER, 'mimi_memories', 'mem_1')));

      // Android sibling subcollection preservation
      await assertSucceeds(
        setDoc(doc(db, 'users', UID_OWNER, 'habits', 'habit_1'), {
          id: 'habit_1',
          streak: 12,
          updatedAt: now,
        })
      );
      // Batch delete conversation + message
      const batch = writeBatch(db);
      batch.delete(doc(db, 'users', UID_OWNER, 'mimi_conversations', 'conv_1', 'messages', 'msg_1'));
      batch.delete(doc(db, 'users', UID_OWNER, 'mimi_conversations', 'conv_1'));
      await assertSucceeds(batch.commit());
    });

    await runCase('A3', 'Valid PENDING confirmation creation (delete_resource & empty delete_folder)', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();

      const conf1 = makeConfirmationRecord(UID_OWNER, {
        opId: 'op_del_res_1',
        actionType: 'delete_resource',
        affectedResourceIds: ['res_101'],
        targetFolderIds: [],
        stateHash: HASH_A,
      });
      await assertSucceeds(setDoc(doc(db, 'users', UID_OWNER, 'mimi_confirmations', conf1.opId), conf1));

      const conf2 = makeConfirmationRecord(UID_OWNER, {
        opId: 'op_del_empty_folder',
        actionType: 'delete_folder',
        affectedResourceIds: [],
        targetFolderIds: ['folder_empty_1'],
        stateHash: HASH_B,
      });
      await assertSucceeds(setDoc(doc(db, 'users', UID_OWNER, 'mimi_confirmations', conf2.opId), conf2));

      const snap = await assertSucceeds(getDoc(doc(db, 'users', UID_OWNER, 'mimi_confirmations', conf2.opId)));
      assert.equal(snap.data().status, 'PENDING');
    });

    await runCase('A4', 'Confirmation consumption via consumeConfirmationTransaction -> CONSUMED', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const now = Date.now();
      const opId = 'op_consume_1';
      const confRef = doc(db, 'users', UID_OWNER, 'mimi_confirmations', opId);
      const resources = [{ id: 'res_a', title: 'Exam', folderId: 'folder_general', driveFileId: 'drv_a', updatedAt: now }];
      const folders = [{ id: 'folder_general', name: 'General', parentId: null, driveFolderId: 'drv_root' }];
      const stateHash = await computeCanonicalStateHash('delete_resource', ['res_a'], [], resources, folders);

      await assertSucceeds(
        setDoc(
          confRef,
          makeConfirmationRecord(UID_OWNER, {
            opId,
            actionType: 'delete_resource',
            affectedResourceIds: ['res_a'],
            targetFolderIds: [],
            stateHash,
            createdAt: now,
            expiresAt: now + 300000,
          })
        )
      );

      const consumed = await assertSucceeds(
        runTransaction(db, async (tx) => {
          return await runConfirmationConsumptionTransaction({
            uid: UID_OWNER,
            opId,
            expectedAction: 'delete_resource',
            expectedResourceIds: ['res_a'],
            expectedFolderIds: [],
            expectedStateHash: stateHash,
            getSnapshot: async () => {
              const s = await tx.get(confRef);
              return { exists: s.exists(), data: s.exists() ? s.data() : {} };
            },
            writeSnapshot: async (updated) => {
              tx.set(confRef, updated, { merge: true });
            },
          });
        })
      );

      assert.equal(consumed.ok, true);
      const after = (await getDoc(confRef)).data();
      assert.equal(after.status, 'CONSUMED');
      assert.equal(typeof after.consumedAt, 'number');
      assert.equal(after.stateHash, stateHash);
    });

    await runCase('A5', 'Confirmation cancellation via cancelConfirmationRecord transaction -> CANCELLED', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const opId = 'op_cancel_1';
      const confRef = doc(db, 'users', UID_OWNER, 'mimi_confirmations', opId);

      await assertSucceeds(setDoc(confRef, makeConfirmationRecord(UID_OWNER, { opId })));

      await assertSucceeds(
        runTransaction(db, async (tx) => {
          const snap = await tx.get(confRef);
          const data = snap.data() || {};
          if (data.status === 'PENDING') {
            tx.set(confRef, { ...data, status: 'CANCELLED', cancelledAt: Date.now() }, { merge: true });
          }
        })
      );

      const after = (await getDoc(confRef)).data();
      assert.equal(after.status, 'CANCELLED');
      assert.equal(typeof after.cancelledAt, 'number');
    });

    await runCase('A6', 'Confirmation expiration commits EXPIRED cleanly in Firestore tx, handles outside tx, and blocks replay', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const opId = 'op_expire_1';
      const confRef = doc(db, 'users', UID_OWNER, 'mimi_confirmations', opId);
      const now = Date.now();

      await assertSucceeds(
        setDoc(
          confRef,
          makeConfirmationRecord(UID_OWNER, {
            opId,
            createdAt: now - 120000,
            expiresAt: now - 60000,
          })
        )
      );

      // Exact consumeConfirmationTransaction flow: returns structured expired result without throwing inside tx
      const runFixedConsumeFlow = async (clientNowMs = Date.now()) => {
        const txResult = await runTransaction(db, async (tx) => {
          return await runConfirmationConsumptionTransaction({
            uid: UID_OWNER,
            opId,
            expectedAction: 'delete_resource',
            expectedResourceIds: ['res_1'],
            expectedFolderIds: [],
            expectedStateHash: HASH_A,
            nowMs: clientNowMs,
            getSnapshot: async () => {
              const s = await tx.get(confRef);
              return { exists: s.exists(), data: s.exists() ? s.data() : {} };
            },
            writeSnapshot: async (updated) => {
              tx.set(confRef, updated, { merge: true });
            },
          });
        });
        if (txResult?.expired || txResult?.ok === false) {
          const err = new Error(txResult.error || `Confirmation "${opId}" has expired.`);
          err.code = 'CONFIRMATION_EXPIRED';
          err.confirmationResult = txResult;
          throw err;
        }
        return txResult;
      };

      await assert.rejects(
        () => runFixedConsumeFlow(now),
        (err) => err?.code === 'CONFIRMATION_EXPIRED' && /has expired/.test(err.message)
      );

      // EXPIRED status & expiredAt MUST be persisted in Firestore (not rolled back!)
      const after = (await getDoc(confRef)).data();
      assert.equal(after.status, 'EXPIRED');
      assert.equal(typeof after.expiredAt, 'number');

      // Subsequent replay attempt must fail immediately against persisted EXPIRED state
      await assert.rejects(() => runFixedConsumeFlow(now), /no longer pending.*EXPIRED/i);
      await assertDeniedWithPermissionError(
        updateDoc(confRef, { status: 'CONSUMED', consumedAt: Date.now() }),
        'consume_after_persisted_expired'
      );
    });

    await runCase('A7', 'Confirmed deletion activity lifecycle: AWAITING_CONFIRMATION -> EXECUTING -> VERIFYING -> COMPLETED', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const opId = 'op_confirmed_del_1';
      const actRef = doc(db, 'users', UID_OWNER, 'mimi_activity', opId);
      const t1 = Date.now() - 5000;
      const t2 = Date.now();
      const stateHash = await computeCanonicalStateHash(
        'delete_resource',
        ['res_x'],
        [],
        [{ id: 'res_x', title: 'X', folderId: 'folder_general', createdAt: t1, updatedAt: t1 }],
        [{ id: 'folder_general', name: 'General', parentId: null, createdAt: t1, updatedAt: t1 }]
      );
      const reqHash = await computeCanonicalRequestHash('delete_resource', ['res_x'], []);

      // Step 1: app.js:755 writes AWAITING_CONFIRMATION with empty requestHash at t1
      const awaitingDoc = sanitizeActivityForFirestore(UID_OWNER, {
        activityId: opId,
        operationId: opId,
        conversationId: 'conv_del',
        operationType: 'delete_resource',
        payloadHash: stateHash,
        status: 'AWAITING_CONFIRMATION',
        lifecycleState: 'AWAITING_CONFIRMATION',
        timestamp: t1,
        createdAt: t1,
        updatedAt: t1,
        summary: 'Awaiting confirmation to delete resource "X"',
        affectedResourceIds: ['res_x'],
        confirmationStatus: 'PENDING',
      });
      await assertSucceeds(setDoc(actRef, awaitingDoc, { merge: true }));

      // Step 2: reserveOperationTransaction transitions AWAITING_CONFIRMATION -> EXECUTING at t2 (populates requestHash)
      const initialExecRecord = sanitizeActivityForFirestore(UID_OWNER, {
        activityId: opId,
        operationId: opId,
        conversationId: 'conv_del',
        operationType: 'delete_resource',
        payloadHash: stateHash,
        requestHash: reqHash,
        status: OPERATION_STATES.EXECUTING,
        lifecycleState: OPERATION_STATES.EXECUTING,
        timestamp: t2,
        createdAt: t2,
        startedAt: t2,
        updatedAt: t2,
        summary: 'Delete 1 resource(s): "X"',
        affectedResourceIds: ['res_x'],
        intendedSteps: [{ stepId: 'delete_firestore_res_x', service: 'firestore', action: 'delete_resource', targetId: 'res_x', status: 'pending' }],
        confirmationStatus: 'CONSUMED',
      });
      const claim = await assertSucceeds(
        runTransaction(db, async (tx) => {
          return await runOperationReservationTransaction({
            uid: UID_OWNER,
            operationId: opId,
            record: initialExecRecord,
            payloadHash: stateHash,
            requestHash: reqHash,
            nowMs: t2,
            getSnapshot: async () => {
              const s = await tx.get(actRef);
              return { exists: s.exists(), data: s.exists() ? s.data() : {} };
            },
            writeSnapshot: async (docToWrite) => {
              tx.set(actRef, sanitizeActivityForFirestore(UID_OWNER, docToWrite), { merge: true });
            },
          });
        })
      );
      assert.equal(claim.claimed, true);

      // Step 3: EXECUTING + lifecycleState=VERIFYING (mirrors mimi-organization.js:2448)
      await assertSucceeds(
        setDoc(
          actRef,
          sanitizeActivityForFirestore(UID_OWNER, {
            ...claim.record,
            lifecycleState: OPERATION_STATES.VERIFYING,
            updatedAt: t2 + 10,
          }),
          { merge: true }
        )
      );

      // Step 4: Final COMPLETED
      await assertSucceeds(
        setDoc(
          actRef,
          sanitizeActivityForFirestore(UID_OWNER, {
            ...claim.record,
            status: OPERATION_STATES.COMPLETED,
            lifecycleState: OPERATION_STATES.COMPLETED,
            firestoreStatus: 'completed',
            driveStatus: 'not_applicable',
            completedAt: t2 + 20,
            updatedAt: t2 + 20,
            verificationResults: { verified: true, issues: [] },
          }),
          { merge: true }
        )
      );

      const finalDoc = (await getDoc(actRef)).data();
      assert.equal(finalDoc.status, 'COMPLETED');
      assert.equal(finalDoc.requestHash, reqHash);
    });

    await runCase('A8', 'Journal updates via updateActivityJournalStepTransaction without overwriting prior steps', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const opId = 'op_journal_steps';
      const actRef = doc(db, 'users', UID_OWNER, 'mimi_activity', opId);
      const t0 = Date.now();

      await assertSucceeds(
        setDoc(
          actRef,
          sanitizeActivityForFirestore(UID_OWNER, {
            activityId: opId,
            operationId: opId,
            operationType: 'organize_resources',
            payloadHash: HASH_A,
            requestHash: HASH_B,
            status: OPERATION_STATES.EXECUTING,
            lifecycleState: OPERATION_STATES.EXECUTING,
            timestamp: t0,
            createdAt: t0,
            updatedAt: t0,
            summary: 'Bulk organize',
            intendedSteps: [
              { stepId: 'step_1', service: 'google_drive', action: 'move_drive_file', status: 'pending' },
              { stepId: 'step_2', service: 'firestore', action: 'move_resource', status: 'pending' },
            ],
          })
        )
      );

      // Step 1 update via real transaction
      await assertSucceeds(
        runTransaction(db, async (tx) => {
          const snap = await tx.get(actRef);
          const merged = mergeJournalStepUpdate(
            snap.data(),
            { stepId: 'step_1', service: 'google_drive', action: 'move_drive_file', status: 'completed', completedAt: t0 + 10 },
            { driveStatus: 'completed', updatedAt: t0 + 10 }
          );
          tx.set(actRef, sanitizeActivityForFirestore(UID_OWNER, merged), { merge: true });
        })
      );

      // Step 2 update via real transaction
      await assertSucceeds(
        runTransaction(db, async (tx) => {
          const snap = await tx.get(actRef);
          const merged = mergeJournalStepUpdate(
            snap.data(),
            { stepId: 'step_2', service: 'firestore', action: 'move_resource', status: 'completed', completedAt: t0 + 20 },
            { firestoreStatus: 'completed', updatedAt: t0 + 20 }
          );
          tx.set(actRef, sanitizeActivityForFirestore(UID_OWNER, merged), { merge: true });
        })
      );

      const saved = (await getDoc(actRef)).data();
      assert.equal(saved.executedSteps.length, 2);
      assert.equal(saved.executedSteps[0].stepId, 'step_1');
      assert.equal(saved.executedSteps[1].stepId, 'step_2');
      assert.equal(saved.firestoreStatus, 'completed');
      assert.equal(saved.driveStatus, 'completed');
    });

    await runCase('A9', 'Legacy organization lifecycle: in_progress -> partial -> COMPLETED', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const opId = 'op_legacy_org_1';
      const actRef = doc(db, 'users', UID_OWNER, 'mimi_activity', opId);
      const t0 = Date.now();

      await assertSucceeds(
        setDoc(
          actRef,
          sanitizeActivityForFirestore(UID_OWNER, {
            activityId: opId,
            operationId: opId,
            operationType: 'organization',
            payloadHash: HASH_A,
            requestHash: HASH_B,
            status: 'in_progress',
            lifecycleState: OPERATION_STATES.EXECUTING,
            timestamp: t0,
            createdAt: t0,
            updatedAt: t0,
            summary: 'Legacy bulk org',
          })
        )
      );

      await assertSucceeds(
        setDoc(
          actRef,
          sanitizeActivityForFirestore(UID_OWNER, {
            activityId: opId,
            operationId: opId,
            operationType: 'organization',
            payloadHash: HASH_A,
            requestHash: HASH_B,
            status: 'partial',
            lifecycleState: OPERATION_STATES.PARTIALLY_COMPLETED,
            timestamp: t0,
            createdAt: t0,
            updatedAt: t0 + 50,
            summary: 'Legacy bulk org',
            recoveryRequired: true,
          }),
          { merge: true }
        )
      );

      await assertSucceeds(
        setDoc(
          actRef,
          sanitizeActivityForFirestore(UID_OWNER, {
            activityId: opId,
            operationId: opId,
            operationType: 'organization',
            payloadHash: HASH_A,
            requestHash: HASH_B,
            status: OPERATION_STATES.COMPLETED,
            lifecycleState: OPERATION_STATES.COMPLETED,
            timestamp: t0,
            createdAt: t0,
            updatedAt: t0 + 100,
            recoveredAt: t0 + 100,
            completedAt: t0 + 100,
            summary: 'Legacy bulk org recovered',
            recoveryRequired: false,
            recoveryStatus: 'reconciled_completed',
          }),
          { merge: true }
        )
      );

      assert.equal((await getDoc(actRef)).data().status, 'COMPLETED');
    });

    await runCase('A10', 'Legacy pre-Phase-2.1 activity doc recovery -> COMPLETED & RECOVERY_REQUIRED', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const opId1 = 'act_legacy_pre_p21_1';
      const opId2 = 'act_legacy_pre_p21_2';

      // Seed legacy docs missing Phase 2.1 fields (ownerUid, operationId, createdAt, payloadHash, etc.)
      await testEnv.withSecurityRulesDisabled(async (adminCtx) => {
        const adminDb = adminCtx.firestore();
        const legacyDoc = {
          activityId: opId1,
          operationType: 'organization',
          timestamp: 1690000000000,
          status: 'in_progress',
          summary: 'Old client activity',
          intendedSteps: [{ stepId: 's1', service: 'firestore', action: 'move_resource', status: 'pending' }],
          executedSteps: [],
          legacyExtraTag: 'pre_phase_2_1',
        };
        await setDoc(doc(adminDb, 'users', UID_OWNER, 'mimi_activity', opId1), legacyDoc);
        await setDoc(doc(adminDb, 'users', UID_OWNER, 'mimi_activity', opId2), { ...legacyDoc, activityId: opId2 });
      });

      const snap1 = (await assertSucceeds(getDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', opId1)))).data();
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_OWNER, 'mimi_activity', opId1),
          sanitizeActivityForFirestore(UID_OWNER, {
            ...snap1,
            status: OPERATION_STATES.COMPLETED,
            lifecycleState: OPERATION_STATES.COMPLETED,
            recoveryRequired: false,
            recoveryStatus: 'reconciled_completed',
            recoveredAt: Date.now(),
            updatedAt: Date.now(),
          }),
          { merge: true }
        )
      );

      const snap2 = (await assertSucceeds(getDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', opId2)))).data();
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_OWNER, 'mimi_activity', opId2),
          sanitizeActivityForFirestore(UID_OWNER, {
            ...snap2,
            status: OPERATION_STATES.RECOVERY_REQUIRED,
            lifecycleState: OPERATION_STATES.RECOVERY_REQUIRED,
            recoveryRequired: true,
            recoveryStatus: 'needs_user_action',
            recoveryReason: 'Drive folder missing',
            updatedAt: Date.now(),
          }),
          { merge: true }
        )
      );

      assert.equal((await getDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', opId1))).data().status, 'COMPLETED');
      assert.equal((await getDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', opId2))).data().status, 'RECOVERY_REQUIRED');
    });

    await runCase('A11', 'Failed operation retry: FAILED -> PLANNED -> EXECUTING incrementing attemptCount', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const opId = 'op_retry_failed_1';
      const actRef = doc(db, 'users', UID_OWNER, 'mimi_activity', opId);
      const t0 = Date.now() - 2000;

      // Start as EXECUTING then fail with valid payloadHash
      await assertSucceeds(
        setDoc(
          actRef,
          sanitizeActivityForFirestore(UID_OWNER, {
            activityId: opId,
            operationId: opId,
            operationType: 'move_resource',
            payloadHash: HASH_A,
            requestHash: HASH_B,
            status: OPERATION_STATES.EXECUTING,
            lifecycleState: OPERATION_STATES.EXECUTING,
            timestamp: t0,
            createdAt: t0,
            updatedAt: t0,
            attemptCount: 1,
            summary: 'Move file',
          })
        )
      );

      await assertSucceeds(
        setDoc(
          actRef,
          sanitizeActivityForFirestore(UID_OWNER, {
            activityId: opId,
            operationId: opId,
            operationType: 'move_resource',
            payloadHash: HASH_A,
            requestHash: HASH_B,
            status: OPERATION_STATES.FAILED,
            lifecycleState: OPERATION_STATES.FAILED,
            timestamp: t0,
            createdAt: t0,
            updatedAt: t0 + 100,
            attemptCount: 1,
            summary: 'Transient failure',
            errorDetails: 'Network timeout',
          }),
          { merge: true }
        )
      );

      // Retry FAILED -> PLANNED with attemptCount incremented
      const t1 = Date.now();
      await assertSucceeds(
        setDoc(
          actRef,
          sanitizeActivityForFirestore(UID_OWNER, {
            activityId: opId,
            operationId: opId,
            operationType: 'move_resource',
            payloadHash: HASH_A,
            requestHash: HASH_B,
            status: OPERATION_STATES.PLANNED,
            lifecycleState: OPERATION_STATES.PLANNED,
            timestamp: t1,
            createdAt: t1,
            updatedAt: t1,
            attemptCount: 2,
            summary: 'Retry planned',
          }),
          { merge: true }
        )
      );

      // PLANNED -> EXECUTING via reserveOperationTransaction
      const retryRecord = sanitizeActivityForFirestore(UID_OWNER, {
        activityId: opId,
        operationId: opId,
        operationType: 'move_resource',
        payloadHash: HASH_A,
        requestHash: HASH_B,
        status: OPERATION_STATES.EXECUTING,
        lifecycleState: OPERATION_STATES.EXECUTING,
        timestamp: t1 + 10,
        createdAt: t1 + 10,
        updatedAt: t1 + 10,
        summary: 'Retry executing',
      });
      const retryClaim = await assertSucceeds(
        runTransaction(db, async (tx) => {
          return await runOperationReservationTransaction({
            uid: UID_OWNER,
            operationId: opId,
            record: retryRecord,
            payloadHash: HASH_A,
            requestHash: HASH_B,
            nowMs: t1 + 10,
            getSnapshot: async () => {
              const s = await tx.get(actRef);
              return { exists: s.exists(), data: s.exists() ? s.data() : {} };
            },
            writeSnapshot: async (docToWrite) => {
              tx.set(actRef, sanitizeActivityForFirestore(UID_OWNER, docToWrite), { merge: true });
            },
          });
        })
      );
      assert.equal(retryClaim.claimed, true);
      assert.equal((await getDoc(actRef)).data().status, 'EXECUTING');
      assert.equal((await getDoc(actRef)).data().attemptCount, 3);
    });

    await runCase('A12', 'Recovery-required operation: EXECUTING -> RECOVERY_REQUIRED -> RECOVERING -> COMPLETED', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const opId = 'op_recovery_1';
      const actRef = doc(db, 'users', UID_OWNER, 'mimi_activity', opId);
      const t0 = Date.now() - 1000;

      await assertSucceeds(
        setDoc(
          actRef,
          sanitizeActivityForFirestore(UID_OWNER, {
            activityId: opId,
            operationId: opId,
            operationType: 'move_resource',
            payloadHash: HASH_A,
            requestHash: HASH_B,
            status: OPERATION_STATES.EXECUTING,
            lifecycleState: OPERATION_STATES.EXECUTING,
            timestamp: t0,
            createdAt: t0,
            updatedAt: t0,
            summary: 'Move resource',
          })
        )
      );

      // Mid-execution divergence -> RECOVERY_REQUIRED
      await assertSucceeds(
        setDoc(
          actRef,
          sanitizeActivityForFirestore(UID_OWNER, {
            activityId: opId,
            operationId: opId,
            operationType: 'move_resource',
            payloadHash: HASH_A,
            requestHash: HASH_B,
            status: OPERATION_STATES.RECOVERY_REQUIRED,
            lifecycleState: OPERATION_STATES.RECOVERY_REQUIRED,
            recoveryRequired: true,
            recoveryStatus: 'pending_reconciliation',
            recoveryReason: 'Drive moved, Firestore pending',
            timestamp: t0,
            createdAt: t0,
            updatedAt: t0 + 100,
            summary: 'Move resource',
          }),
          { merge: true }
        )
      );

      // Startup recovery flags needs_user_action while still RECOVERY_REQUIRED
      await assertSucceeds(
        setDoc(
          actRef,
          sanitizeActivityForFirestore(UID_OWNER, {
            activityId: opId,
            operationId: opId,
            operationType: 'move_resource',
            payloadHash: HASH_A,
            requestHash: HASH_B,
            status: OPERATION_STATES.RECOVERY_REQUIRED,
            lifecycleState: OPERATION_STATES.RECOVERY_REQUIRED,
            recoveryRequired: true,
            recoveryStatus: 'needs_user_action',
            recoveryReason: 'Drive reconnection required',
            recoveryAttempts: 1,
            timestamp: t0,
            createdAt: t0,
            updatedAt: t0 + 200,
            summary: 'Move resource',
          }),
          { merge: true }
        )
      );

      // Re-claim via reserveOperationTransaction with allowRecoveryRetry: true -> RECOVERING
      const recClaim = await assertSucceeds(
        runTransaction(db, async (tx) => {
          return await runOperationReservationTransaction({
            uid: UID_OWNER,
            operationId: opId,
            record: sanitizeActivityForFirestore(UID_OWNER, {
              activityId: opId,
              operationId: opId,
              operationType: 'move_resource',
              payloadHash: HASH_A,
              requestHash: HASH_B,
              status: OPERATION_STATES.RECOVERING,
              lifecycleState: OPERATION_STATES.RECOVERING,
              timestamp: t0 + 300,
              createdAt: t0 + 300,
              updatedAt: t0 + 300,
              summary: 'Recovering move',
            }),
            payloadHash: HASH_A,
            requestHash: HASH_B,
            allowRecoveryRetry: true,
            nowMs: t0 + 300,
            getSnapshot: async () => {
              const s = await tx.get(actRef);
              return { exists: s.exists(), data: s.exists() ? s.data() : {} };
            },
            writeSnapshot: async (docToWrite) => {
              tx.set(actRef, sanitizeActivityForFirestore(UID_OWNER, docToWrite), { merge: true });
            },
          });
        })
      );
      assert.equal(recClaim.recoveredClaim, true);

      // Complete recovery -> COMPLETED
      await assertSucceeds(
        setDoc(
          actRef,
          sanitizeActivityForFirestore(UID_OWNER, {
            ...recClaim.record,
            status: OPERATION_STATES.COMPLETED,
            lifecycleState: OPERATION_STATES.COMPLETED,
            recoveryRequired: false,
            recoveryStatus: 'reconciled_completed',
            recoveredAt: t0 + 400,
            completedAt: t0 + 400,
            updatedAt: t0 + 400,
          }),
          { merge: true }
        )
      );
      assert.equal((await getDoc(actRef)).data().status, 'COMPLETED');
    });

    await runCase('A13', 'Concurrent confirmation consumption in Firestore tx: only one succeeds, replay rejected', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const opId = 'op_concurrent_conf_1';
      const confRef = doc(db, 'users', UID_OWNER, 'mimi_confirmations', opId);
      const now = Date.now();

      await assertSucceeds(
        setDoc(
          confRef,
          makeConfirmationRecord(UID_OWNER, {
            opId,
            createdAt: now,
            expiresAt: now + 300000,
          })
        )
      );

      const attemptConsume = () =>
        runTransaction(db, async (tx) => {
          return await runConfirmationConsumptionTransaction({
            uid: UID_OWNER,
            opId,
            expectedAction: 'delete_resource',
            expectedResourceIds: ['res_1'],
            expectedFolderIds: [],
            expectedStateHash: HASH_A,
            nowMs: now + 100,
            getSnapshot: async () => {
              const s = await tx.get(confRef);
              return { exists: s.exists(), data: s.exists() ? s.data() : {} };
            },
            writeSnapshot: async (updated) => {
              tx.set(confRef, updated, { merge: true });
            },
          });
        });

      const [r1, r2] = await Promise.allSettled([attemptConsume(), attemptConsume()]);
      const succeeded = [r1, r2].filter((r) => r.status === 'fulfilled');
      const rejected = [r1, r2].filter((r) => r.status === 'rejected');
      assert.equal(succeeded.length, 1);
      assert.equal(succeeded[0].value.status, 'CONSUMED');
      assert.equal(rejected.length, 1);
      assert.match(
        String(rejected[0].reason?.message || rejected[0].reason),
        /(no longer pending.*CONSUMED|PERMISSION_DENIED|permission-denied)/i
      );
      assert.equal((await getDoc(confRef)).data().status, 'CONSUMED');
    });

    // =========================================================================
    // REQUIRED DENIED TESTS (D1 - D10)
    // =========================================================================

    await runCase('D1', 'Cross-user & unauthenticated access denied across all collections', async () => {
      await testEnv.clearFirestore();
      await testEnv.withSecurityRulesDisabled(async (adminCtx) => {
        const adb = adminCtx.firestore();
        await setDoc(doc(adb, 'users', UID_OWNER), { uid: UID_OWNER });
        await setDoc(doc(adb, 'users', UID_OWNER, 'sync', 'diary_vault'), { userId: UID_OWNER, payloadJson: '{}' });
        await setDoc(doc(adb, 'users', UID_OWNER, 'resources', 'r1'), { id: 'r1', title: 'Secret' });
        await setDoc(doc(adb, 'users', UID_OWNER, 'mimi_confirmations', 'c1'), makeConfirmationRecord(UID_OWNER, { opId: 'c1' }));
        await setDoc(doc(adb, 'users', UID_OWNER, 'mimi_activity', 'a1'), sanitizeActivityForFirestore(UID_OWNER, { activityId: 'a1', payloadHash: HASH_A, status: 'EXECUTING' }));
        await setDoc(doc(adb, 'users', UID_OWNER, 'mimi_memories', 'm1'), { id: 'm1', content: 'Private' });
      });

      const otherDb = otherCtx().firestore();
      const unauthDb = unauthCtx().firestore();

      for (const [label, db] of [['other', otherDb], ['unauth', unauthDb]]) {
        await assertDeniedWithPermissionError(getDoc(doc(db, 'users', UID_OWNER)), `${label}_read_root`);
        await assertDeniedWithPermissionError(getDoc(doc(db, 'users', UID_OWNER, 'sync', 'diary_vault')), `${label}_read_vault`);
        await assertDeniedWithPermissionError(setDoc(doc(db, 'users', UID_OWNER, 'sync', 'diary_vault'), { payloadJson: '{}' }), `${label}_write_vault`);
        await assertDeniedWithPermissionError(getDoc(doc(db, 'users', UID_OWNER, 'resources', 'r1')), `${label}_read_res`);
        await assertDeniedWithPermissionError(deleteDoc(doc(db, 'users', UID_OWNER, 'resources', 'r1')), `${label}_del_res`);
        await assertDeniedWithPermissionError(getDoc(doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'c1')), `${label}_read_conf`);
        await assertDeniedWithPermissionError(setDoc(doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'c2'), makeConfirmationRecord(UID_OTHER, { opId: 'c2' })), `${label}_create_conf`);
        await assertDeniedWithPermissionError(getDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'a1')), `${label}_read_act`);
        await assertDeniedWithPermissionError(setDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'a2'), sanitizeActivityForFirestore(UID_OWNER, { activityId: 'a2', payloadHash: HASH_A, status: 'EXECUTING' })), `${label}_create_act`);
        await assertDeniedWithPermissionError(getDoc(doc(db, 'users', UID_OWNER, 'mimi_memories', 'm1')), `${label}_read_mem`);
        // Global top-level unmatched path
        await assertDeniedWithPermissionError(setDoc(doc(db, 'public_loot', 'x'), { evil: true }), `${label}_top_level`);
      }
    });

    await runCase('D2', 'Confirmation replay denied (CONSUMED -> PENDING/CONSUMED, CANCELLED -> CONSUMED, EXPIRED -> CONSUMED)', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();

      await testEnv.withSecurityRulesDisabled(async (adminCtx) => {
        const adb = adminCtx.firestore();
        const now = Date.now();
        await setDoc(doc(adb, 'users', UID_OWNER, 'mimi_confirmations', 'c_consumed'), makeConfirmationRecord(UID_OWNER, { opId: 'c_consumed', status: 'CONSUMED', consumedAt: now }));
        await setDoc(doc(adb, 'users', UID_OWNER, 'mimi_confirmations', 'c_cancelled'), makeConfirmationRecord(UID_OWNER, { opId: 'c_cancelled', status: 'CANCELLED', cancelledAt: now }));
        await setDoc(doc(adb, 'users', UID_OWNER, 'mimi_confirmations', 'c_expired'), makeConfirmationRecord(UID_OWNER, { opId: 'c_expired', status: 'EXPIRED', expiredAt: now }));
      });

      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'c_consumed'), { status: 'PENDING' }),
        'consumed_to_pending'
      );
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'c_consumed'), { status: 'CONSUMED', consumedAt: Date.now() }),
        'consumed_replay'
      );
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'c_cancelled'), { status: 'CONSUMED', consumedAt: Date.now() }),
        'cancelled_to_consumed'
      );
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'c_expired'), { status: 'CONSUMED', consumedAt: Date.now() }),
        'expired_to_consumed'
      );
    });

    await runCase('D3', 'Confirmation tampering during consumption denied', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const opId = 'c_tamper';
      const ref = doc(db, 'users', UID_OWNER, 'mimi_confirmations', opId);
      const base = makeConfirmationRecord(UID_OWNER, { opId });
      await assertSucceeds(setDoc(ref, base));
      const now = Date.now();

      await assertDeniedWithPermissionError(
        setDoc(ref, { ...base, status: 'CONSUMED', consumedAt: now, affectedResourceIds: ['res_DIFFERENT'] }, { merge: true }),
        'tamper_resource_ids'
      );
      await assertDeniedWithPermissionError(
        setDoc(ref, { ...base, status: 'CONSUMED', consumedAt: now, targetFolderIds: ['folder_evil'] }, { merge: true }),
        'tamper_folder_ids'
      );
      await assertDeniedWithPermissionError(
        setDoc(ref, { ...base, status: 'CONSUMED', consumedAt: now, actionType: 'delete_folder' }, { merge: true }),
        'tamper_action_type'
      );
      await assertDeniedWithPermissionError(
        setDoc(ref, { ...base, status: 'CONSUMED', consumedAt: now, stateHash: HASH_B }, { merge: true }),
        'tamper_state_hash'
      );
      await assertDeniedWithPermissionError(
        setDoc(ref, { ...base, status: 'CONSUMED', consumedAt: now, expiresAt: now + 99999999 }, { merge: true }),
        'tamper_expires_at'
      );
      await assertDeniedWithPermissionError(
        setDoc(ref, { ...base, status: 'CONSUMED', consumedAt: now, extraInjected: 'evil' }, { merge: true }),
        'tamper_extra_field'
      );
    });

    await runCase('D4', 'Expired confirmation consumption denied by server request.time enforcement', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const opId = 'c_server_expired';
      const ref = doc(db, 'users', UID_OWNER, 'mimi_confirmations', opId);
      const pastCreated = Date.now() - 3600 * 1000;
      const pastExpires = Date.now() - 60 * 1000;

      // Seed deterministically via admin helper (no setTimeout needed)
      await testEnv.withSecurityRulesDisabled(async (adminCtx) => {
        await setDoc(
          doc(adminCtx.firestore(), 'users', UID_OWNER, 'mimi_confirmations', opId),
          makeConfirmationRecord(UID_OWNER, {
            opId,
            createdAt: pastCreated,
            expiresAt: pastExpires,
            status: 'PENDING',
          })
        );
      });

      await assertDeniedWithPermissionError(
        updateDoc(ref, { status: 'CONSUMED', consumedAt: Date.now() }),
        'consume_past_expiry'
      );

      // Even if a client clock is behind server time (nowMs <= expiresAt), server request.time still denies CONSUMED
      await assertDeniedWithPermissionError(
        runTransaction(db, async (tx) => {
          return await runConfirmationConsumptionTransaction({
            uid: UID_OWNER,
            opId,
            expectedAction: 'delete_resource',
            expectedResourceIds: ['res_1'],
            expectedFolderIds: [],
            expectedStateHash: HASH_A,
            nowMs: pastExpires - 1000,
            getSnapshot: async () => {
              const s = await tx.get(ref);
              return { exists: s.exists(), data: s.exists() ? s.data() : {} };
            },
            writeSnapshot: async (updated) => {
              tx.set(ref, updated, { merge: true });
            },
          });
        }),
        'consume_skewed_client_clock_past_server_expiry'
      );
    });

    await runCase('D5', 'Confirmation deletion denied for owner', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const ref = doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'c_nodelete');
      await assertSucceeds(setDoc(ref, makeConfirmationRecord(UID_OWNER, { opId: 'c_nodelete' })));
      await assertDeniedWithPermissionError(deleteDoc(ref), 'owner_delete_confirmation');
    });

    await runCase('D6', 'Activity deletion denied for owner', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const ref = doc(db, 'users', UID_OWNER, 'mimi_activity', 'a_nodelete');
      await assertSucceeds(
        setDoc(ref, sanitizeActivityForFirestore(UID_OWNER, { activityId: 'a_nodelete', payloadHash: HASH_A, status: 'EXECUTING' }))
      );
      await assertDeniedWithPermissionError(deleteDoc(ref), 'owner_delete_activity');
    });

    await runCase('D7', 'Terminal activity overwrite denied (COMPLETED, success, CANCELLED, EXPIRED, unincremented/invalid FAILED)', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const t0 = Date.now() - 1000;

      await testEnv.withSecurityRulesDisabled(async (adminCtx) => {
        const adb = adminCtx.firestore();
        await setDoc(doc(adb, 'users', UID_OWNER, 'mimi_activity', 't_completed'), sanitizeActivityForFirestore(UID_OWNER, { activityId: 't_completed', payloadHash: HASH_A, requestHash: HASH_B, status: 'COMPLETED', lifecycleState: 'COMPLETED', timestamp: t0, createdAt: t0, updatedAt: t0 }));
        await setDoc(doc(adb, 'users', UID_OWNER, 'mimi_activity', 't_success'), sanitizeActivityForFirestore(UID_OWNER, { activityId: 't_success', payloadHash: HASH_A, requestHash: HASH_B, status: 'success', lifecycleState: 'COMPLETED', timestamp: t0, createdAt: t0, updatedAt: t0 }));
        await setDoc(doc(adb, 'users', UID_OWNER, 'mimi_activity', 't_cancelled'), sanitizeActivityForFirestore(UID_OWNER, { activityId: 't_cancelled', payloadHash: HASH_A, requestHash: '', status: 'CANCELLED', lifecycleState: 'CANCELLED', timestamp: t0, createdAt: t0, updatedAt: t0 }));
        await setDoc(doc(adb, 'users', UID_OWNER, 'mimi_activity', 't_expired'), sanitizeActivityForFirestore(UID_OWNER, { activityId: 't_expired', payloadHash: HASH_A, requestHash: '', status: 'EXPIRED', lifecycleState: 'EXPIRED', timestamp: t0, createdAt: t0, updatedAt: t0 }));
        await setDoc(doc(adb, 'users', UID_OWNER, 'mimi_activity', 't_failed'), sanitizeActivityForFirestore(UID_OWNER, { activityId: 't_failed', payloadHash: HASH_A, requestHash: HASH_B, status: 'FAILED', lifecycleState: 'FAILED', attemptCount: 1, recoveryRequired: false, timestamp: t0, createdAt: t0, updatedAt: t0 }));
      });

      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 't_completed'), { summary: 'Rewritten history', updatedAt: Date.now() }),
        'overwrite_completed'
      );
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 't_success'), { status: 'FAILED', lifecycleState: 'FAILED', updatedAt: Date.now() }),
        'overwrite_success'
      );
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 't_cancelled'), { status: 'EXECUTING', lifecycleState: 'EXECUTING', updatedAt: Date.now() }),
        'overwrite_cancelled'
      );
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 't_expired'), { status: 'PLANNED', lifecycleState: 'PLANNED', updatedAt: Date.now() }),
        'overwrite_expired'
      );
      // FAILED cannot jump straight to COMPLETED or retry without incrementing attemptCount
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 't_failed'), { status: 'COMPLETED', lifecycleState: 'COMPLETED', updatedAt: Date.now() }),
        'failed_to_completed'
      );
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 't_failed'), { status: 'EXECUTING', lifecycleState: 'EXECUTING', attemptCount: 1, updatedAt: Date.now() }),
        'failed_retry_without_increment'
      );
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 't_failed'), { summary: 'Overwrite failed audit', updatedAt: Date.now() }),
        'failed_arbitrary_overwrite'
      );
    });

    await runCase('D8', 'Hash mutation denied (altering non-empty payloadHash or requestHash)', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const ref = doc(db, 'users', UID_OWNER, 'mimi_activity', 'act_hash_lock');
      const t0 = Date.now();

      await assertSucceeds(
        setDoc(
          ref,
          sanitizeActivityForFirestore(UID_OWNER, {
            activityId: 'act_hash_lock',
            operationId: 'act_hash_lock',
            payloadHash: HASH_A,
            requestHash: HASH_B,
            status: 'EXECUTING',
            lifecycleState: 'EXECUTING',
            timestamp: t0,
            createdAt: t0,
            updatedAt: t0,
          })
        )
      );

      await assertDeniedWithPermissionError(
        updateDoc(ref, { payloadHash: HASH_C, updatedAt: t0 + 10 }),
        'mutate_payload_hash'
      );
      await assertDeniedWithPermissionError(
        updateDoc(ref, { requestHash: HASH_C, updatedAt: t0 + 10 }),
        'mutate_request_hash'
      );
    });

    await runCase('D9', 'Invalid document creation denied (malformed hashes, bad timestamps, wrong owner, invalid initial status, extra fields)', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const now = Date.now();

      // Confirmation invalid creations
      await assertDeniedWithPermissionError(
        setDoc(doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'bad_hash'), makeConfirmationRecord(UID_OWNER, { opId: 'bad_hash', stateHash: 'hash_error' })),
        'conf_hash_error'
      );
      await assertDeniedWithPermissionError(
        setDoc(doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'bad_expiry'), makeConfirmationRecord(UID_OWNER, { opId: 'bad_expiry', createdAt: now, expiresAt: now - 10 })),
        'conf_expires_before_created'
      );
      await assertDeniedWithPermissionError(
        setDoc(doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'bad_status'), makeConfirmationRecord(UID_OWNER, { opId: 'bad_status', status: 'CONSUMED', consumedAt: now })),
        'conf_create_as_consumed'
      );
      await assertDeniedWithPermissionError(
        setDoc(doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'bad_uid'), makeConfirmationRecord(UID_OTHER, { opId: 'bad_uid' })),
        'conf_wrong_uid'
      );
      await assertDeniedWithPermissionError(
        setDoc(doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'bad_extra'), { ...makeConfirmationRecord(UID_OWNER, { opId: 'bad_extra' }), extraField: 123 }),
        'conf_extra_field'
      );

      // Activity invalid creations
      await assertDeniedWithPermissionError(
        setDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'act_bad_hash'), sanitizeActivityForFirestore(UID_OWNER, { activityId: 'act_bad_hash', payloadHash: 'hash_error', status: 'EXECUTING' })),
        'act_hash_error'
      );
      await assertDeniedWithPermissionError(
        setDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'act_empty_hash_exec'), sanitizeActivityForFirestore(UID_OWNER, { activityId: 'act_empty_hash_exec', payloadHash: '', status: 'EXECUTING' })),
        'act_empty_hash_executing'
      );
      await assertDeniedWithPermissionError(
        setDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'act_create_completed'), sanitizeActivityForFirestore(UID_OWNER, { activityId: 'act_create_completed', payloadHash: HASH_A, status: 'COMPLETED', lifecycleState: 'COMPLETED' })),
        'act_create_completed'
      );
      await assertDeniedWithPermissionError(
        setDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'act_bad_ts'), sanitizeActivityForFirestore(UID_OWNER, { activityId: 'act_bad_ts', payloadHash: HASH_A, status: 'PLANNED', createdAt: now, updatedAt: now - 100 })),
        'act_updated_before_created'
      );
      await assertDeniedWithPermissionError(
        setDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'act_wrong_owner'), { ...sanitizeActivityForFirestore(UID_OWNER, { activityId: 'act_wrong_owner', payloadHash: HASH_A, status: 'PLANNED' }), ownerUid: UID_OTHER }),
        'act_wrong_owner'
      );
      await assertDeniedWithPermissionError(
        setDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'act_extra'), { ...sanitizeActivityForFirestore(UID_OWNER, { activityId: 'act_extra', payloadHash: HASH_A, status: 'PLANNED' }), sneakyAdminBypass: true }),
        'act_extra_field'
      );
    });

    await runCase('D10', 'Invalid activity lifecycle transitions & status/lifecycleState mismatches denied', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const t0 = Date.now();

      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_OWNER, 'mimi_activity', 'lc_awaiting'),
          sanitizeActivityForFirestore(UID_OWNER, { activityId: 'lc_awaiting', payloadHash: HASH_A, status: 'AWAITING_CONFIRMATION', lifecycleState: 'AWAITING_CONFIRMATION', timestamp: t0, createdAt: t0, updatedAt: t0 })
        )
      );
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_OWNER, 'mimi_activity', 'lc_planned'),
          sanitizeActivityForFirestore(UID_OWNER, { activityId: 'lc_planned', payloadHash: HASH_A, status: 'PLANNED', lifecycleState: 'PLANNED', timestamp: t0, createdAt: t0, updatedAt: t0 })
        )
      );
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_OWNER, 'mimi_activity', 'lc_exec'),
          sanitizeActivityForFirestore(UID_OWNER, { activityId: 'lc_exec', payloadHash: HASH_A, requestHash: HASH_B, status: 'EXECUTING', lifecycleState: 'EXECUTING', timestamp: t0, createdAt: t0, updatedAt: t0 })
        )
      );

      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'lc_awaiting'), { status: 'COMPLETED', lifecycleState: 'COMPLETED', updatedAt: t0 + 10 }),
        'awaiting_to_completed_skip'
      );
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'lc_planned'), { status: 'COMPLETED', lifecycleState: 'COMPLETED', updatedAt: t0 + 10 }),
        'planned_to_completed_skip'
      );
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'lc_exec'), { status: 'AWAITING_CONFIRMATION', lifecycleState: 'AWAITING_CONFIRMATION', updatedAt: t0 + 10 }),
        'executing_back_to_awaiting'
      );
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'lc_exec'), { status: 'CANCELLED', lifecycleState: 'CANCELLED', updatedAt: t0 + 10 }),
        'executing_to_cancelled'
      );
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'lc_exec'), { status: 'COMPLETED', lifecycleState: 'EXECUTING', updatedAt: t0 + 10 }),
        'mismatched_status_lifecycle'
      );
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'lc_exec'), { executedSteps: 'corrupted_not_a_list', updatedAt: t0 + 10 }),
        'update_type_tampering'
      );
    });

    await runCase('D11', 'Hardened candidate validations: array element boundaries, TTL max, monotonic counters, recovery bypass block', async () => {
      await testEnv.clearFirestore();
      const db = ownerCtx().firestore();
      const t0 = Date.now();

      // 1. Array element string boundary checks on confirmation
      await assertDeniedWithPermissionError(
        setDoc(
          doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'op_bad_elem'),
          makeConfirmationRecord(UID_OWNER, { opId: 'op_bad_elem', affectedResourceIds: [12345] })
        ),
        'non_string_resource_elem'
      );
      await assertDeniedWithPermissionError(
        setDoc(
          doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'op_bad_folder_elem'),
          makeConfirmationRecord(UID_OWNER, { opId: 'op_bad_folder_elem', targetFolderIds: [99999] })
        ),
        'non_string_folder_elem'
      );

      // 2. Max 24h confirmation TTL check
      await assertDeniedWithPermissionError(
        setDoc(
          doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'op_excess_ttl'),
          makeConfirmationRecord(UID_OWNER, { opId: 'op_excess_ttl', createdAt: t0, expiresAt: t0 + 86400000 + 1000 })
        ),
        'excess_confirmation_ttl'
      );

      // 3. Early EXPIRED confirmation update rejected
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'op_not_yet_exp'),
          makeConfirmationRecord(UID_OWNER, { opId: 'op_not_yet_exp', createdAt: t0, expiresAt: t0 + 600000 })
        )
      );
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'op_not_yet_exp'), {
          status: 'EXPIRED',
          expiredAt: t0 + 1000,
        }),
        'early_expired_update_rejected'
      );

      // 4. CANCELLED with cancelledAt before createdAt rejected
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'op_cancel_test'),
          makeConfirmationRecord(UID_OWNER, { opId: 'op_cancel_test', createdAt: t0, expiresAt: t0 + 600000 })
        )
      );
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_confirmations', 'op_cancel_test'), {
          status: 'CANCELLED',
          cancelledAt: t0 - 5000,
        }),
        'cancelled_before_created_rejected'
      );

      // 5. Activity operationId must pass isValidDocId
      await assertDeniedWithPermissionError(
        setDoc(
          doc(db, 'users', UID_OWNER, 'mimi_activity', 'act_bad_opid'),
          sanitizeActivityForFirestore(UID_OWNER, { activityId: 'act_bad_opid', operationId: 'invalid/slash/id', payloadHash: HASH_A, status: 'PLANNED' })
        ),
        'invalid_operation_id_rejected'
      );

      // 6. Monotonic retry increments on activity retry from FAILED
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_OWNER, 'mimi_activity', 'act_retry_test'),
          sanitizeActivityForFirestore(UID_OWNER, {
            activityId: 'act_retry_test',
            operationId: 'act_retry_test',
            payloadHash: HASH_A,
            status: 'FAILED',
            lifecycleState: 'FAILED',
            attemptCount: 1,
            recoveryAttempts: 1,
            createdAt: t0,
            updatedAt: t0,
          })
        )
      );
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'act_retry_test'), {
          status: 'EXECUTING',
          lifecycleState: 'EXECUTING',
          attemptCount: 3,
          updatedAt: t0 + 10,
        }),
        'attempt_count_jump_denied'
      );
      await assertSucceeds(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'act_retry_test'), {
          status: 'EXECUTING',
          lifecycleState: 'EXECUTING',
          attemptCount: 2,
          updatedAt: t0 + 20,
        })
      );

      // 7. Decreasing recoveryAttempts rejected
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'act_retry_test'), {
          recoveryAttempts: 0,
          updatedAt: t0 + 30,
        }),
        'decreasing_recovery_attempts_denied'
      );

      // 8. Block FAILED -> COMPLETED recovery bypass when recoveryRequired == true
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_OWNER, 'mimi_activity', 'act_rec_bypass'),
          sanitizeActivityForFirestore(UID_OWNER, {
            activityId: 'act_rec_bypass',
            operationId: 'act_rec_bypass',
            payloadHash: HASH_A,
            status: 'FAILED',
            lifecycleState: 'FAILED',
            recoveryRequired: true,
            createdAt: t0,
            updatedAt: t0,
          })
        )
      );
      await assertDeniedWithPermissionError(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'act_rec_bypass'), {
          status: 'COMPLETED',
          lifecycleState: 'COMPLETED',
          updatedAt: t0 + 10,
        }),
        'failed_to_completed_bypass_denied'
      );

      // 9. Legitimate EXPIRED activity transition with confirmationStatus: 'EXPIRED' succeeds
      await assertSucceeds(
        setDoc(
          doc(db, 'users', UID_OWNER, 'mimi_activity', 'act_exp_valid'),
          sanitizeActivityForFirestore(UID_OWNER, {
            activityId: 'act_exp_valid',
            operationId: 'act_exp_valid',
            payloadHash: HASH_A,
            status: 'AWAITING_CONFIRMATION',
            lifecycleState: 'AWAITING_CONFIRMATION',
            confirmationStatus: 'PENDING',
            createdAt: t0,
            updatedAt: t0,
          })
        )
      );
      await assertSucceeds(
        updateDoc(doc(db, 'users', UID_OWNER, 'mimi_activity', 'act_exp_valid'), {
          status: 'EXPIRED',
          lifecycleState: 'EXPIRED',
          confirmationStatus: 'EXPIRED',
          updatedAt: t0 + 10,
        })
      );
    });
  } finally {
    await testEnv.cleanup();
  }

  const passed = results.filter((r) => r.passed).length;
  console.log(`\nSUMMARY: ${passed}/${results.length} Firestore Rules Emulator tests passed.`);
  if (passed !== results.length) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Fatal emulator test runner error:', err);
  process.exitCode = 1;
});
