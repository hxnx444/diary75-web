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
  getDocs,
  onSnapshot,
  setDoc,
  deleteDoc,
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

export function isWebDownloadUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

export function isAndroidLocalUri(url) {
  return typeof url === 'string' && /^(content|file):\/\//i.test(url.trim());
}

export function inferStorageProvider(resource = {}) {
  if (resource.storageProvider && ['google_drive', 'firebase_storage', 'url', 'android_local', 'none'].includes(resource.storageProvider)) {
    return resource.storageProvider;
  }
  if (resource.driveFileId) return 'google_drive';
  if (resource.storagePath) return 'firebase_storage';
  if (isWebDownloadUrl(resource.urlOrUri)) return 'url';
  if (isAndroidLocalUri(resource.urlOrUri)) return 'android_local';
  return 'none';
}

export function hasCloudBinary(resource = {}) {
  if (resource.uploadStatus === 'failed' && !resource.driveFileId && !isWebDownloadUrl(resource.urlOrUri)) {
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
    if (!user && vaultUnsub) {
      vaultUnsub();
      vaultUnsub = null;
      lastCloudPayload = {};
      lastCloudSummary = {};
      lastVaultUpdatedMs = 0;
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

// Convert web resource to Android-compatible ResourceItemEntity shape while preserving unknown Android fields & Drive metadata
export function toAndroidCompatibleResource(r) {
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

export function subscribeDiaryVault(uid, onVaultUpdate, onVaultError) {
  if (!db || !uid) return () => {};
  if (vaultUnsub) vaultUnsub();

  const vaultRef = doc(db, 'users', uid, 'sync', 'diary_vault');
  diagnostics.vaultSyncStatus = 'syncing';

  vaultUnsub = onSnapshot(
    vaultRef,
    (snap) => {
      diagnostics.vaultSyncStatus = 'connected';
      diagnostics.vaultSyncError = '';

      if (!snap.exists()) {
        onVaultUpdate({ resources: [], folders: null, driveRootFolderId: '', rawPayload: {} });
        return;
      }

      const data = snap.data() || {};
      lastCloudSummary = data.summary && typeof data.summary === 'object' ? data.summary : {};
      lastVaultUpdatedMs = Number(data.lastUpdatedEpochMs) || 0;

      let parsed = {};
      if (data.payloadJson) {
        try {
          parsed = JSON.parse(data.payloadJson);
        } catch (err) {
          console.error('Failed to parse diary_vault payloadJson:', err);
          onVaultError?.(new Error('Could not parse diary_vault JSON payload.'));
          return;
        }
      }
      lastCloudPayload = parsed && typeof parsed === 'object' ? parsed : {};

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

export async function saveDiaryVault(uid, resources, folders, extraMeta = {}) {
  if (!db || !uid) throw new Error('Sign in with Google to save to Firestore.');

  const cleanResources = resources.map(toAndroidCompatibleResource);
  const fullPayload = {
    ...lastCloudPayload,
    app: lastCloudPayload.app || 'Diary75',
    schemaVersion: Math.max(Number(lastCloudPayload.schemaVersion) || 5, 5),
    exportedAt: Date.now(),
    driveRootFolderId: extraMeta.driveRootFolderId || lastCloudPayload.driveRootFolderId || '',
    resources: cleanResources,
    folders: Array.isArray(folders) ? folders : lastCloudPayload.folders || [],
  };

  const now = Date.now();
  const vaultDoc = {
    userId: uid,
    lastUpdatedEpochMs: now,
    payloadJson: JSON.stringify(fullPayload),
    serverTime: new Date(now).toISOString(),
    summary: {
      ...lastCloudSummary,
      resources: cleanResources.length,
      folders: fullPayload.folders.length,
    },
  };

  lastCloudPayload = fullPayload;
  lastCloudSummary = vaultDoc.summary;
  lastVaultUpdatedMs = now;

  await setDoc(doc(db, 'users', uid, 'sync', 'diary_vault'), vaultDoc, { merge: true });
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
  if (!db || !uid) return;
  try {
    await setDoc(doc(db, 'users', uid, 'mimi_memories', memory.id), memory, { merge: true });
  } catch (err) {
    recordSubcollectionWarning('mimi_memories', err);
    throw err;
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
