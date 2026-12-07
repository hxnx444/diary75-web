import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js';
import {
  getAuth,
  signInWithPopup,
  GoogleAuthProvider,
  onAuthStateChanged,
  signOut,
} from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js';
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  onSnapshot,
  setDoc,
  deleteDoc,
  runTransaction,
  query,
  orderBy,
  limit,
  startAfter,
  writeBatch,
} from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js';
import {
  getStorage,
  ref,
  uploadBytesResumable,
  getDownloadURL,
  getBlob,
  deleteObject,
} from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-storage.js';
import {
  initializeAppCheck,
  ReCaptchaV3Provider,
} from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-app-check.js';
import { apiUrl } from './runtime-config.js';
import { downloadDriveBlob } from './drive-client.js';
import {
  isWebDownloadUrl,
  isAndroidLocalUri,
  inferStorageProvider,
  hasCloudBinary,
  isResourceUploadFailedOrMissingBinary,
  toAndroidCompatibleResource,
  parseVaultPayloadJson,
  runVaultDeltaTransaction,
} from './vault-sync.js';
import { normalizeTokens } from './mimi-search.js';
import {
  runOperationReservationTransaction,
  runConfirmationConsumptionTransaction,
  mergeJournalStepUpdate,
} from './mimi-organization.js';

export {
  isWebDownloadUrl,
  isAndroidLocalUri,
  inferStorageProvider,
  hasCloudBinary,
  isResourceUploadFailedOrMissingBinary,
  toAndroidCompatibleResource,
};

// Existing Diary75 Firebase public web SDK configuration (overridable via /api/firebase-config)
const DEFAULT_FIREBASE_CONFIG = {
  apiKey: 'AIzaSyAttA76ASQ5C3a-DEes9yrw8uH8hvjSbNQ',
  authDomain: 'gen-lang-client-0165446574.firebaseapp.com',
  projectId: 'gen-lang-client-0165446574',
  storageBucket: 'gen-lang-client-0165446574.firebasestorage.app',
  messagingSenderId: '720853656784',
  appId: '1:720853656784:web:0d46670da3222e05c22ad5',
};
const DEFAULT_DATABASE_ID = 'ai-studio-android-softhott-48573ea7-6f13-4acc-9db8-68294f96c7de';

let app = null;
let auth = null;
let db = null;
let storage = null;
let appCheck = null;
let currentUser = null;
let vaultUnsub = null;
let lastCloudPayload = {};
let lastCloudSummary = {};
let lastVaultUpdatedMs = 0;
let vaultInitializedForUid = null;
let vaultHasParseError = false;

export const diagnostics = {
  firebaseInitialized: false,
  projectId: DEFAULT_FIREBASE_CONFIG.projectId,
  databaseId: DEFAULT_DATABASE_ID,
  appCheckInitialized: false,
  authStatus: 'signed_out',
  authError: '',
  vaultSyncStatus: 'idle',
  vaultSyncError: '',
  subcollectionWarnings: [],
};

export async function initFirebase() {
  let config = DEFAULT_FIREBASE_CONFIG;
  let databaseId = DEFAULT_DATABASE_ID;
  let appCheckSiteKey = '';

  const configEndpoint = apiUrl('/api/firebase-config');
  if (configEndpoint) {
    try {
      const res = await fetch(configEndpoint);
      if (res.ok) {
        const data = await res.json();
        if (data.configured && data.config?.apiKey) {
          config = data.config;
          databaseId = data.databaseId || DEFAULT_DATABASE_ID;
        }
        if (data.appCheckSiteKey) {
          appCheckSiteKey = data.appCheckSiteKey;
        }
      }
    } catch (err) {
      console.warn('Could not fetch /api/firebase-config, using default project config:', err);
    }
  }

  try {
    app = initializeApp(config);
    auth = getAuth(app);
    db = databaseId && databaseId !== '(default)' ? getFirestore(app, databaseId) : getFirestore(app);
    storage = getStorage(app);

    if (appCheckSiteKey) {
      try {
        appCheck = initializeAppCheck(app, {
          provider: new ReCaptchaV3Provider(appCheckSiteKey),
          isTokenAutoRefreshEnabled: true,
        });
        diagnostics.appCheckInitialized = true;
      } catch (err) {
        console.warn('App Check init warning:', err);
      }
    }

    diagnostics.firebaseInitialized = true;
    diagnostics.projectId = config.projectId;
    diagnostics.databaseId = databaseId;
  } catch (err) {
    diagnostics.authError = err?.message || 'Firebase failed to initialize.';
    console.error('Firebase initialization error:', err);
  }
  return { app, auth, db, storage };
}

export function getCurrentUser() {
  return currentUser;
}

export function subscribeAuth(callback) {
  if (!auth) {
    callback(null);
    return () => {};
  }
  return onAuthStateChanged(auth, (user) => {
    currentUser = user;
    diagnostics.authStatus = user ? 'signed_in' : 'signed_out';
    if (!user) {
      if (vaultUnsub) {
        vaultUnsub();
        vaultUnsub = null;
      }
      lastCloudPayload = {};
      lastCloudSummary = {};
      lastVaultUpdatedMs = 0;
      vaultInitializedForUid = null;
      vaultHasParseError = false;
    } else if (vaultInitializedForUid && vaultInitializedForUid !== user.uid) {
      vaultInitializedForUid = null;
      vaultHasParseError = false;
    }
    callback(user);
  });
}

export async function signInWithGoogle() {
  if (!auth) throw new Error('Firebase Auth is not initialized.');
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  try {
    diagnostics.authError = '';
    const cred = await signInWithPopup(auth, provider);
    return cred.user;
  } catch (err) {
    diagnostics.authError = err?.code ? `${err.code}: ${err.message}` : err?.message || 'Sign-in failed.';
    throw err;
  }
}

export async function signOutUser() {
  if (!auth) return;
  await signOut(auth);
}

export async function getFirebaseIdToken(forceRefresh = false) {
  if (!auth?.currentUser) return null;
  try {
    return await auth.currentUser.getIdToken(forceRefresh);
  } catch (err) {
    console.warn('Could not retrieve Firebase ID token:', err?.message || err);
    return null;
  }
}

export function subscribeDiaryVault(uid, onVaultUpdate, onVaultError) {
  if (!db || !uid) return () => {};
  if (vaultUnsub) vaultUnsub();

  const vaultRef = doc(db, 'users', uid, 'sync', 'diary_vault');
  diagnostics.vaultSyncStatus = 'syncing';
  vaultInitializedForUid = null;
  vaultHasParseError = false;

  vaultUnsub = onSnapshot(
    vaultRef,
    (snap) => {
      if (!snap.exists()) {
        if (!snap.metadata?.fromCache) {
          vaultInitializedForUid = uid;
          vaultHasParseError = false;
          diagnostics.vaultSyncStatus = 'connected';
          diagnostics.vaultSyncError = '';
          onVaultUpdate({
            resources: [],
            folders: null,
            driveRootFolderId: '',
            rawPayload: {},
            fromCache: false,
          });
        }
        return;
      }

      const data = snap.data() || {};
      let parsed = {};
      try {
        parsed = parseVaultPayloadJson(data.payloadJson);
      } catch (err) {
        console.error('Failed to parse diary_vault payloadJson:', err);
        vaultHasParseError = true;
        diagnostics.vaultSyncStatus = 'error';
        diagnostics.vaultSyncError = err?.message || 'Could not parse diary_vault JSON payload.';
        onVaultError?.(err);
        return;
      }

      vaultHasParseError = false;
      vaultInitializedForUid = uid;
      diagnostics.vaultSyncStatus = 'connected';
      diagnostics.vaultSyncError = '';

      lastCloudSummary = data.summary && typeof data.summary === 'object' ? data.summary : {};
      lastVaultUpdatedMs = Number(data.lastUpdatedEpochMs) || 0;
      lastCloudPayload = parsed;

      const rawResources = Array.isArray(parsed.resources) ? parsed.resources : [];
      const dedupedMap = new Map();
      for (const item of rawResources) {
        if (!item || !item.id) continue;
        const normalized = toAndroidCompatibleResource(item);
        const existing = dedupedMap.get(normalized.id);
        if (!existing || normalized.updatedAt >= existing.updatedAt) {
          dedupedMap.set(normalized.id, normalized);
        }
      }

      const folders = Array.isArray(parsed.folders) ? parsed.folders : null;
      onVaultUpdate({
        resources: Array.from(dedupedMap.values()),
        folders,
        driveRootFolderId: parsed.driveRootFolderId || '',
        rawPayload: lastCloudPayload,
        fromCache: Boolean(snap.metadata?.fromCache),
      });
    },
    (err) => {
      diagnostics.vaultSyncStatus = 'error';
      diagnostics.vaultSyncError = err?.message || 'Firestore listener error.';
      onVaultError?.(err);
    }
  );

  return vaultUnsub;
}

export async function commitVaultDelta(uid, deltaOps = {}) {
  if (!db || !uid) throw new Error('Sign in with Google to save to Firestore.');
  if (vaultHasParseError) {
    throw new Error('Cloud diary_vault payload could not be parsed; write aborted to protect existing data.');
  }

  const vaultRef = doc(db, 'users', uid, 'sync', 'diary_vault');
  const nowMs = Date.now();

  const txResult = await runTransaction(db, async (tx) => {
    return await runVaultDeltaTransaction({
      uid,
      nowMs,
      deltaOps,
      getSnapshot: async () => {
        const snap = await tx.get(vaultRef);
        return {
          exists: snap.exists(),
          data: snap.exists() ? snap.data() || {} : {},
        };
      },
      writeSnapshot: async (vaultDoc) => {
        tx.set(vaultRef, vaultDoc, { merge: true });
      },
    });
  });

  if (!txResult.skipped) {
    lastCloudPayload = txResult.fullPayload;
    lastCloudSummary = txResult.vaultDoc.summary;
    lastVaultUpdatedMs = txResult.vaultDoc.lastUpdatedEpochMs;
    vaultInitializedForUid = uid;
  }

  return txResult;
}

export async function saveDiaryVault(uid, resources, folders, extraMeta = {}) {
  if (!db || !uid) throw new Error('Sign in with Google to save to Firestore.');
  if (vaultInitializedForUid !== uid) {
    throw new Error('Waiting for initial cloud vault snapshot before syncing.');
  }
  return await commitVaultDelta(uid, {
    replaceAllResources: Array.isArray(resources) ? resources : [],
    replaceAllFolders: Array.isArray(folders) ? folders : undefined,
    driveRootFolderId: extraMeta.driveRootFolderId || '',
    allowEmptyOverwrite: Boolean(extraMeta.allowEmptyOverwrite),
  });
}

function recordSubcollectionWarning(path, err) {
  const msg = `${path}: ${err?.code || err?.message || 'write failed'}`;
  if (!diagnostics.subcollectionWarnings.includes(msg)) {
    diagnostics.subcollectionWarnings.push(msg);
  }
}

export async function upsertResourceRecord(uid, resource) {
  if (!db || !uid) return;
  try {
    const clean = toAndroidCompatibleResource(resource);
    await setDoc(doc(db, 'users', uid, 'resources', clean.id), clean, { merge: true });
  } catch (err) {
    recordSubcollectionWarning('resources', err);
  }
}

export async function deleteResourceRecord(uid, resourceId) {
  if (!db || !uid) return;
  try {
    await deleteDoc(doc(db, 'users', uid, 'resources', resourceId));
  } catch (err) {
    recordSubcollectionWarning('resources', err);
  }
  try {
    await deleteDoc(doc(db, 'users', uid, 'resource_contents', resourceId));
  } catch (err) {
    recordSubcollectionWarning('resource_contents', err);
  }
}

export async function saveExtractedContent(uid, resourceId, extractionResult) {
  if (!db || !uid) return;
  const payload = {
    resourceId,
    extractionStatus: extractionResult.status || 'none',
    extractionError: extractionResult.error || '',
    extractedText: extractionResult.text || '',
    meta: extractionResult.meta || {},
    updatedAt: Date.now(),
  };
  try {
    await setDoc(doc(db, 'users', uid, 'resource_contents', resourceId), payload, { merge: true });
  } catch (err) {
    recordSubcollectionWarning('resource_contents', err);
    throw err;
  }
}

export async function fetchExtractedContent(uid, resourceId) {
  if (!db || !uid) return null;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'resource_contents', resourceId));
    return snap.exists() ? snap.data() : null;
  } catch (err) {
    recordSubcollectionWarning('resource_contents', err);
    return null;
  }
}

// Paginated fetch of extracted content docs for Mimi search indexing (avoids unbounded reads)
export async function fetchExtractedContentPage(uid, pageSize = 25, cursorDoc = null) {
  if (!db || !uid) return { items: [], lastDoc: null };
  try {
    const colRef = collection(db, 'users', uid, 'resource_contents');
    const q = cursorDoc
      ? query(colRef, orderBy('updatedAt', 'desc'), startAfter(cursorDoc), limit(pageSize))
      : query(colRef, orderBy('updatedAt', 'desc'), limit(pageSize));
    const snap = await getDocs(q);
    return {
      items: snap.docs.map((d) => d.data()),
      lastDoc: snap.docs.length === pageSize ? snap.docs[snap.docs.length - 1] : null,
    };
  } catch (err) {
    recordSubcollectionWarning('resource_contents', err);
    return { items: [], lastDoc: null };
  }
}

// Storage Operations
export function uploadFileWithProgress(uid, storagePath, file, onProgress) {
  if (!storage || !uid) {
    return {
      task: null,
      promise: Promise.reject(new Error('Firebase Storage is not available.')),
    };
  }
  const fileRef = ref(storage, storagePath);
  const task = uploadBytesResumable(fileRef, file, {
    contentType: file.type || 'application/octet-stream',
  });

  const promise = new Promise((resolve, reject) => {
    task.on(
      'state_changed',
      (snapshot) => {
        const pct = snapshot.totalBytes
          ? Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100)
          : 0;
        onProgress?.(pct, snapshot);
      },
      (err) => reject(err),
      async () => {
        try {
          const downloadUrl = await getDownloadURL(task.snapshot.ref);
          resolve({ downloadUrl, storagePath });
        } catch (err) {
          reject(err);
        }
      }
    );
  });

  return { task, promise };
}

export async function downloadResourceBlob(resource) {
  if (resource.uploadStatus === 'failed' && !resource.driveFileId) {
    throw new Error('This upload previously failed before reaching cloud storage. Use "Re-upload to Drive" to attach its file while keeping metadata intact.');
  }

  const provider = inferStorageProvider(resource);

  if (provider === 'google_drive' && resource.driveFileId) {
    return await downloadDriveBlob(resource.driveFileId);
  }

  if (provider === 'firebase_storage' && resource.storagePath && storage) {
    try {
      const sRef = ref(storage, resource.storagePath);
      return await getBlob(sRef);
    } catch (err) {
      console.warn('Legacy Firebase Storage SDK getBlob fallback to URL:', err);
    }
  }

  if (isWebDownloadUrl(resource.urlOrUri) && provider !== 'google_drive') {
    const res = await fetch(resource.urlOrUri);
    if (!res.ok) throw new Error(`HTTP ${res.status} while downloading file`);
    return await res.blob();
  }

  if (provider === 'android_local') {
    throw new Error('This file is stored locally on your Android device and has not been synced to Google Drive yet.');
  }

  throw new Error('No accessible cloud file reference found for this resource.');
}

export async function deleteStorageFile(storagePath) {
  if (!storage || !storagePath) return;
  try {
    await deleteObject(ref(storage, storagePath));
  } catch (err) {
    if (!['storage/object-not-found', 'storage/bucket-not-found', 'storage/unknown'].includes(err?.code)) {
      throw err;
    }
  }
}

// Mimi Conversations (Firestore-backed with pagination)
export async function listConversationsPage(uid, pageSize = 25, cursorDoc = null) {
  if (!db || !uid) return { items: [], lastDoc: null };
  try {
    const colRef = collection(db, 'users', uid, 'mimi_conversations');
    const q = cursorDoc
      ? query(colRef, orderBy('updatedAt', 'desc'), startAfter(cursorDoc), limit(pageSize))
      : query(colRef, orderBy('updatedAt', 'desc'), limit(pageSize));
    const snap = await getDocs(q);
    return {
      items: snap.docs.map((d) => ({ id: d.id, ...d.data() })),
      lastDoc: snap.docs.length === pageSize ? snap.docs[snap.docs.length - 1] : null,
    };
  } catch (err) {
    recordSubcollectionWarning('mimi_conversations', err);
    return { items: [], lastDoc: null, error: err };
  }
}

export async function saveConversationMeta(uid, conv) {
  if (!db || !uid) return;
  try {
    await setDoc(doc(db, 'users', uid, 'mimi_conversations', conv.id), conv, { merge: true });
  } catch (err) {
    recordSubcollectionWarning('mimi_conversations', err);
    throw err;
  }
}

export async function deleteConversationThread(uid, convId) {
  if (!db || !uid) return;
  try {
    const msgsSnap = await getDocs(
      query(collection(db, 'users', uid, 'mimi_conversations', convId, 'messages'), limit(200))
    );
    const batch = writeBatch(db);
    msgsSnap.docs.forEach((d) => batch.delete(d.ref));
    batch.delete(doc(db, 'users', uid, 'mimi_conversations', convId));
    await batch.commit();
  } catch (err) {
    recordSubcollectionWarning('mimi_conversations', err);
    throw err;
  }
}

export async function loadConversationMessages(uid, convId, msgLimit = 60) {
  if (!db || !uid || !convId) return [];
  try {
    const colRef = collection(db, 'users', uid, 'mimi_conversations', convId, 'messages');
    const q = query(colRef, orderBy('timestamp', 'desc'), limit(msgLimit));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() })).reverse();
  } catch (err) {
    recordSubcollectionWarning('mimi_conversations/messages', err);
    return [];
  }
}

export async function saveConversationMessage(uid, convId, messageObj) {
  if (!db || !uid || !convId) return;
  try {
    await setDoc(
      doc(db, 'users', uid, 'mimi_conversations', convId, 'messages', messageObj.id),
      messageObj
    );
  } catch (err) {
    recordSubcollectionWarning('mimi_conversations/messages', err);
    throw err;
  }
}

export async function clearConversationMessages(uid, convId) {
  if (!db || !uid || !convId) return;
  const msgsSnap = await getDocs(
    query(collection(db, 'users', uid, 'mimi_conversations', convId, 'messages'), limit(200))
  );
  const batch = writeBatch(db);
  msgsSnap.docs.forEach((d) => batch.delete(d.ref));
  await batch.commit();
}

// Mimi Persistent Memories (Firestore-backed with pagination)
export async function listMemories(uid, maxItems = 60) {
  if (!db || !uid) return [];
  try {
    const colRef = collection(db, 'users', uid, 'mimi_memories');
    const q = query(colRef, orderBy('updatedAt', 'desc'), limit(maxItems));
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  } catch (err) {
    recordSubcollectionWarning('mimi_memories', err);
    return [];
  }
}

export async function saveMemoryRecord(uid, memory) {
  if (!db || !uid) throw new Error('Sign in with Google to save persistent memories.');
  if (!memory?.id) throw new Error('Missing memory ID.');
  const content = String(memory.content || '').trim();
  if (!content) throw new Error('Memory content cannot be empty.');

  const clean = {
    id: String(memory.id),
    content,
    category: String(memory.category || 'context').trim(),
    sourceConversationId: String(memory.sourceConversationId || '').trim(),
    createdAt: Number(memory.createdAt) || Date.now(),
    updatedAt: Number(memory.updatedAt) || Date.now(),
  };

  try {
    const memRef = doc(db, 'users', uid, 'mimi_memories', clean.id);
    await setDoc(memRef, clean, { merge: true });
    // Post-write read verification to guarantee durability
    const snap = await getDoc(memRef);
    if (!snap.exists()) {
      throw new Error('Memory persistence verification failed (document not found after write).');
    }
    return snap.data();
  } catch (err) {
    recordSubcollectionWarning('mimi_memories', err);
    throw err;
  }
}

export async function fetchMemoryRecord(uid, memoryId) {
  if (!db || !uid || !memoryId) return null;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'mimi_memories', memoryId));
    return snap.exists() ? snap.data() : null;
  } catch (err) {
    recordSubcollectionWarning('mimi_memories', err);
    return null;
  }
}

export async function deleteMemoryRecord(uid, memoryId) {
  if (!db || !uid) return;
  try {
    await deleteDoc(doc(db, 'users', uid, 'mimi_memories', memoryId));
  } catch (err) {
    recordSubcollectionWarning('mimi_memories', err);
    throw err;
  }
}

// Mimi Durable Activity History & Execution Journal under users/{uid}/mimi_activity/{activityId}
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

export async function saveActivityRecord(uid, activity) {
  if (!db || !uid) throw new Error('Sign in with Google to record activity.');
  const cleanActivity = sanitizeActivityForFirestore(uid, activity);

  try {
    const actRef = doc(db, 'users', uid, 'mimi_activity', cleanActivity.activityId);
    await setDoc(actRef, cleanActivity, { merge: true });
    return cleanActivity;
  } catch (err) {
    recordSubcollectionWarning('mimi_activity', err);
    throw err;
  }
}

export async function reserveOperationTransaction({
  uid,
  operationId,
  record,
  payloadHash,
  requestHash = '',
  allowRecoveryRetry = false,
  allowRetryFailed = false,
}) {
  if (!db || !uid || !operationId) {
    throw new Error('Fail-closed: Firestore and operationId required for atomic reservation.');
  }
  const actRef = doc(db, 'users', uid, 'mimi_activity', operationId);
  return await runTransaction(db, async (tx) => {
    return await runOperationReservationTransaction({
      uid,
      operationId,
      record: sanitizeActivityForFirestore(uid, { ...record, activityId: operationId, operationId }),
      payloadHash,
      requestHash,
      allowRecoveryRetry,
      allowRetryFailed,
      getSnapshot: async () => {
        const snap = await tx.get(actRef);
        return { exists: snap.exists(), data: snap.exists() ? snap.data() || {} : {} };
      },
      writeSnapshot: async (docToWrite) => {
        tx.set(actRef, sanitizeActivityForFirestore(uid, docToWrite), { merge: true });
      },
    });
  });
}

export async function updateActivityJournalStepTransaction(uid, operationId, stepPatch = null, topLevelPatch = {}) {
  if (!db || !uid || !operationId) return null;
  const actRef = doc(db, 'users', uid, 'mimi_activity', operationId);
  return await runTransaction(db, async (tx) => {
    const snap = await tx.get(actRef);
    const existing = snap.exists() ? snap.data() || {} : { activityId: operationId, operationId, ownerUid: uid };
    const merged = mergeJournalStepUpdate(existing, stepPatch, topLevelPatch);
    const clean = sanitizeActivityForFirestore(uid, merged);
    tx.set(actRef, clean, { merge: true });
    return clean;
  });
}

export async function getActivityRecord(uid, activityId) {
  if (!db || !uid || !activityId) return null;
  try {
    const snap = await getDocFromServer(doc(db, 'users', uid, 'mimi_activity', activityId));
    return snap.exists() ? snap.data() : null;
  } catch {
    try {
      const snap = await getDoc(doc(db, 'users', uid, 'mimi_activity', activityId));
      return snap.exists() ? snap.data() : null;
    } catch (err) {
      recordSubcollectionWarning('mimi_activity', err);
      return null;
    }
  }
}

export async function listActivityHistory(uid, { maxItems = 20, operationType = null } = {}) {
  if (!db || !uid) return [];
  try {
    const colRef = collection(db, 'users', uid, 'mimi_activity');
    const q = query(colRef, orderBy('timestamp', 'desc'), limit(maxItems));
    const snap = await getDocs(q);
    let items = snap.docs.map((d) => d.data());
    if (operationType && operationType !== 'all') {
      items = items.filter((a) => a.operationType === operationType);
    }
    return items;
  } catch (err) {
    recordSubcollectionWarning('mimi_activity', err);
    return [];
  }
}

// Authoritative Vault fetch directly from Firestore server (bypassing IndexedDB cache for pre/post-flight verification)
export async function fetchAuthoritativeVault(uid, { serverOnly = true } = {}) {
  if (!db || !uid) throw new Error('Fail-closed: Sign in with Google required for authoritative vault verification.');
  const vaultRef = doc(db, 'users', uid, 'sync', 'diary_vault');
  const snap = serverOnly ? await getDocFromServer(vaultRef) : await getDoc(vaultRef);
  if (!snap.exists()) {
    return { exists: false, resources: [], folders: [], rawPayload: {}, summary: {}, lastUpdatedEpochMs: 0 };
  }
  const data = snap.data() || {};
  let payload = {};
  try {
    payload = parseVaultPayloadJson(data.payloadJson);
  } catch (err) {
    console.error('fetchAuthoritativeVault parse error:', err);
    throw err;
  }
  return {
    exists: true,
    resources: Array.isArray(payload.resources) ? payload.resources : [],
    folders: Array.isArray(payload.folders) ? payload.folders : [],
    driveRootFolderId: payload.driveRootFolderId || '',
    rawPayload: payload,
    summary: data.summary || {},
    lastUpdatedEpochMs: Number(data.lastUpdatedEpochMs) || 0,
  };
}

export async function fetchAuthoritativeResourceRecord(uid, resourceId) {
  if (!db || !uid || !resourceId) return null;
  const snap = await getDocFromServer(doc(db, 'users', uid, 'resources', resourceId));
  return snap.exists() ? snap.data() : null;
}

export async function fetchAuthoritativeSearchIndexRecord(uid, resourceId) {
  if (!db || !uid || !resourceId) return null;
  const snap = await getDocFromServer(doc(db, 'users', uid, 'resource_search_index', resourceId));
  return snap.exists() ? snap.data() : null;
}

// Independent Resource Search Index (users/{uid}/resource_search_index/{resourceId})
export async function upsertSearchIndexRecord(uid, resource, textSummary = '') {
  if (!db || !uid || !resource?.id) return;
  const cleanSummary = String(textSummary || resource.summaryNotes || '').slice(0, 1500);
  const searchableText = `${resource.title || ''} ${resource.fileName || ''} ${resource.folderName || ''} ${Array.isArray(resource.tags) ? resource.tags.join(' ') : resource.tagsCsv || ''} ${cleanSummary}`;
  const tokens = normalizeTokens(searchableText);

  const indexDoc = {
    resourceId: String(resource.id),
    title: String(resource.title || resource.fileName || 'Untitled'),
    fileName: String(resource.fileName || ''),
    folderId: String(resource.folderId || 'folder_general'),
    folderName: String(resource.folderName || 'General'),
    tags: Array.isArray(resource.tags) ? resource.tags : String(resource.tagsCsv || '').split(',').map((t) => t.trim()).filter(Boolean),
    createdAt: Number(resource.createdAt) || Date.now(),
    updatedAt: Number(resource.updatedAt) || Number(resource.createdAt) || Date.now(),
    extractionStatus: String(resource.extractionStatus || 'none'),
    textSummary: cleanSummary,
    normalizedTokens: tokens,
    checksum: String(resource.checksum || resource.localChecksum || ''),
    indexedAt: Date.now(),
  };

  try {
    await setDoc(doc(db, 'users', uid, 'resource_search_index', indexDoc.resourceId), indexDoc, { merge: true });
  } catch (err) {
    recordSubcollectionWarning('resource_search_index', err);
  }
}

export async function deleteSearchIndexRecord(uid, resourceId) {
  if (!db || !uid || !resourceId) return;
  try {
    await deleteDoc(doc(db, 'users', uid, 'resource_search_index', resourceId));
  } catch (err) {
    recordSubcollectionWarning('resource_search_index', err);
  }
}

export async function querySearchIndex(uid, maxItems = 200) {
  if (!db || !uid) return [];
  try {
    const colRef = collection(db, 'users', uid, 'resource_search_index');
    const q = query(colRef, orderBy('updatedAt', 'desc'), limit(maxItems));
    const snap = await getDocs(q);
    return snap.docs.map((d) => d.data());
  } catch (err) {
    recordSubcollectionWarning('resource_search_index', err);
    return [];
  }
}

export async function reconcileSearchIndex(uid, resources = [], extractedCache = new Map()) {
  if (!db || !uid || !Array.isArray(resources)) return;
  try {
    const existingIndexDocs = await querySearchIndex(uid, 500);
    const indexMap = new Map(existingIndexDocs.map((d) => [d.resourceId, d]));
    const resourceMap = new Map(resources.map((r) => [r.id, r]));

    const batchWrites = [];
    const deletes = [];

    // Detect new or updated resources needing indexing
    for (const r of resources) {
      if (!r || !r.id) continue;
      const cachedIndex = indexMap.get(r.id);
      const cachedText = extractedCache.get(r.id)?.extractedText || r.summaryNotes || '';
      const rUpdated = Number(r.updatedAt) || Number(r.createdAt) || 0;

      if (!cachedIndex || cachedIndex.updatedAt < rUpdated || (cachedText && !cachedIndex.textSummary)) {
        batchWrites.push(upsertSearchIndexRecord(uid, r, cachedText));
      }
    }

    // Detect deleted resources
    for (const idxDoc of existingIndexDocs) {
      if (!resourceMap.has(idxDoc.resourceId)) {
        deletes.push(deleteSearchIndexRecord(uid, idxDoc.resourceId));
      }
    }

    if (batchWrites.length > 0 || deletes.length > 0) {
      await Promise.allSettled([...batchWrites, ...deletes]);
    }
  } catch (err) {
    recordSubcollectionWarning('resource_search_index/reconcile', err);
  }
}

export async function saveConfirmationRecord(uid, confirmation) {
  if (!db || !uid) throw new Error('Sign in with Google required for confirmation.');
  if (!confirmation?.opId) throw new Error('Missing operation ID for confirmation.');
  if (!confirmation?.stateHash || confirmation.stateHash === 'hash_error') {
    throw new Error('Fail-closed: Valid canonical stateHash required for confirmation record.');
  }
  const record = {
    opId: String(confirmation.opId),
    userId: String(uid),
    actionType: String(confirmation.actionType || 'organization'),
    affectedResourceIds: Array.isArray(confirmation.affectedResourceIds) ? confirmation.affectedResourceIds.map(String) : [],
    targetFolderIds: Array.isArray(confirmation.targetFolderIds) ? confirmation.targetFolderIds.map(String) : [],
    stateHash: String(confirmation.stateHash),
    createdAt: Number(confirmation.createdAt) || Date.now(),
    expiresAt: Number(confirmation.expiresAt) || (Date.now() + 15 * 60 * 1000),
    status: 'PENDING',
  };
  const confRef = doc(db, 'users', uid, 'mimi_confirmations', record.opId);
  await setDoc(confRef, record);
  return record;
}

export async function cancelConfirmationRecord(uid, opId) {
  if (!db || !uid || !opId) return;
  const confRef = doc(db, 'users', uid, 'mimi_confirmations', opId);
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(confRef);
    if (!snap.exists()) return;
    const data = snap.data() || {};
    if (data.status === 'PENDING') {
      tx.set(confRef, { ...data, status: 'CANCELLED', cancelledAt: Date.now() }, { merge: true });
    }
  }).catch(() => {});
}

export async function consumeConfirmationTransaction(
  uid,
  opId,
  expectedAction,
  expectedResourceIds = [],
  expectedFolderIds = [],
  expectedStateHash = ''
) {
  if (!db || !uid || !opId) throw new Error('Invalid parameters for confirmation consumption.');
  const confRef = doc(db, 'users', uid, 'mimi_confirmations', opId);

  const result = await runTransaction(db, async (tx) => {
    return await runConfirmationConsumptionTransaction({
      uid,
      opId,
      expectedAction,
      expectedResourceIds,
      expectedFolderIds,
      expectedStateHash,
      getSnapshot: async () => {
        const snap = await tx.get(confRef);
        return { exists: snap.exists(), data: snap.exists() ? snap.data() || {} : {} };
      },
      writeSnapshot: async (updated) => {
        tx.set(confRef, updated, { merge: true });
      },
    });
  });

  if (result?.expired || result?.ok === false) {
    const err = new Error(result.error || `Confirmation "${opId}" has expired.`);
    err.code = 'CONFIRMATION_EXPIRED';
    err.confirmationResult = result;
    throw err;
  }

  return result;
}

export async function getConfirmationRecord(uid, opId, { serverOnly = true } = {}) {
  if (!db || !uid || !opId) return null;
  const confRef = doc(db, 'users', uid, 'mimi_confirmations', opId);
  try {
    const snap = serverOnly ? await getDocFromServer(confRef) : await getDoc(confRef);
    return snap.exists() ? snap.data() : null;
  } catch (err) {
    const snap = await getDoc(confRef).catch(() => null);
    return snap && snap.exists() ? snap.data() : null;
  }
}


