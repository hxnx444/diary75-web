import { apiUrl } from './runtime-config.js';

export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const DEFAULT_DRIVE_CLIENT_ID = '720853656784-flfs41po6njigil33s7kq3h8ql1q7s8t.apps.googleusercontent.com';
export const DRIVE_CLIENT_ID_STORAGE_KEY = 'diary75_drive_client_id';
export const DRIVE_META_STORAGE_KEY = 'diary75_drive_meta';
export const DIARY75_ROOT_FOLDER_NAME = 'Diary75 Library';
const TOKEN_REFRESH_BUFFER_MS = 120 * 1000;
const SILENT_RESTORE_TIMEOUT_MS = 8500;

export class DriveAuthExpiredError extends Error {
  constructor(message = 'Google Drive authorization is missing or has expired. Reconnect Google Drive to continue.') {
    super(message);
    this.name = 'DriveAuthExpiredError';
    this.code = 'DRIVE_AUTH_EXPIRED';
  }
}

// Strict in-memory token state (NEVER persisted to localStorage, sessionStorage, Firestore, or GitHub)
let accessToken = null;
let tokenExpiresAt = 0;
let driveAuthState = 'disconnected'; // disconnected | restoring | connected | expired | reconnect_required
let cachedClientId = '';
let cachedRootFolderId = '';
let verifiedDriveEmail = '';
let lastDriveError = '';
let gisTokenClient = null;
let gisInitializedClientId = '';
let pendingAuthResolve = null;
let pendingAuthReject = null;
let inflightTokenPromise = null;
let silentRefreshTimer = null;
const authListeners = new Set();

function readPersistedDriveMeta() {
  if (typeof window === 'undefined' || !window.localStorage) {
    return { wasAuthorized: false, grantedOnce: false, rootFolderId: '', accountHint: '' };
  }
  try {
    const raw = window.localStorage.getItem(DRIVE_META_STORAGE_KEY);
    if (!raw) return { wasAuthorized: false, grantedOnce: false, rootFolderId: '', accountHint: '' };
    const parsed = JSON.parse(raw);
    return {
      wasAuthorized: Boolean(parsed?.wasAuthorized),
      grantedOnce: Boolean(parsed?.grantedOnce),
      rootFolderId: typeof parsed?.rootFolderId === 'string' ? parsed.rootFolderId.trim() : '',
      accountHint: typeof parsed?.accountHint === 'string' ? parsed.accountHint.trim() : '',
    };
  } catch {
    return { wasAuthorized: false, grantedOnce: false, rootFolderId: '', accountHint: '' };
  }
}

function writePersistedDriveMeta(patch = {}) {
  if (typeof window === 'undefined' || !window.localStorage) return;
  const current = readPersistedDriveMeta();
  const next = {
    wasAuthorized: patch.wasAuthorized !== undefined ? Boolean(patch.wasAuthorized) : current.wasAuthorized,
    grantedOnce: patch.grantedOnce !== undefined ? Boolean(patch.grantedOnce) : current.grantedOnce,
    rootFolderId: patch.rootFolderId !== undefined ? String(patch.rootFolderId || '').trim() : current.rootFolderId,
    accountHint: patch.accountHint !== undefined ? String(patch.accountHint || '').trim() : current.accountHint,
  };
  try {
    window.localStorage.setItem(DRIVE_META_STORAGE_KEY, JSON.stringify(next));
  } catch (err) {
    console.warn('Could not persist non-secret Drive metadata:', err);
  }
}

function emitDriveState() {
  const snapshot = getDriveDiagnostics();
  for (const cb of authListeners) {
    try {
      cb(snapshot);
    } catch (err) {
      console.warn('Drive state listener warning:', err);
    }
  }
}

export function subscribeDriveAuth(callback) {
  authListeners.add(callback);
  callback(getDriveDiagnostics());
  return () => authListeners.delete(callback);
}

export function getCustomDriveClientId() {
  if (typeof window === 'undefined' || !window.localStorage) return '';
  return String(window.localStorage.getItem(DRIVE_CLIENT_ID_STORAGE_KEY) || '').trim();
}

export function setCustomDriveClientId(clientId) {
  if (typeof window === 'undefined' || !window.localStorage) return;
  const clean = String(clientId || '').trim();
  if (!clean) {
    window.localStorage.removeItem(DRIVE_CLIENT_ID_STORAGE_KEY);
  } else {
    window.localStorage.setItem(DRIVE_CLIENT_ID_STORAGE_KEY, clean);
  }
  cachedClientId = '';
  gisTokenClient = null;
  gisInitializedClientId = '';
  disconnectGoogleDrive();
}

export function setDriveAccountHint(email) {
  const clean = String(email || '').trim();
  if (clean) {
    writePersistedDriveMeta({ accountHint: clean });
  }
}

export function clearDriveAccountHint() {
  writePersistedDriveMeta({ accountHint: '' });
}

export async function resolveDriveClientId() {
  const custom = getCustomDriveClientId();
  if (custom) {
    cachedClientId = custom;
    return custom;
  }
  if (cachedClientId) return cachedClientId;

  const endpoint = apiUrl('/api/firebase-config');
  if (endpoint) {
    try {
      const res = await fetch(endpoint);
      if (res.ok) {
        const data = await res.json();
        if (data?.driveOAuthClientId) {
          cachedClientId = String(data.driveOAuthClientId).trim();
          return cachedClientId;
        }
      }
    } catch (err) {
      console.warn('Could not read driveOAuthClientId from /api/firebase-config:', err);
    }
  }

  if (DEFAULT_DRIVE_CLIENT_ID) {
    cachedClientId = DEFAULT_DRIVE_CLIENT_ID;
    return cachedClientId;
  }

  try {
    const res = await fetch('./firebase-applet-config.json');
    if (res.ok) {
      const cfg = await res.json();
      if (cfg?.oAuthClientId) {
        cachedClientId = String(cfg.oAuthClientId).trim();
        return cachedClientId;
      }
    }
  } catch (err) {
    console.warn('Could not read ./firebase-applet-config.json:', err);
  }

  return '';
}

function clearSilentRefreshTimer() {
  if (silentRefreshTimer) {
    clearTimeout(silentRefreshTimer);
    silentRefreshTimer = null;
  }
}

function scheduleSilentRefresh() {
  clearSilentRefreshTimer();
  if (typeof window === 'undefined' || !accessToken || !tokenExpiresAt) return;
  const delayMs = Math.max(15000, tokenExpiresAt - Date.now() - 60000);
  silentRefreshTimer = setTimeout(() => {
    trySilentRefresh().catch(() => {
      // Quietly transitions to reconnect_required if background renewal cannot proceed silently
    });
  }, delayMs);
}

export function hasValidDriveToken({ includeBuffer = false } = {}) {
  if (!accessToken) return false;
  const threshold = includeBuffer ? tokenExpiresAt - 15000 : tokenExpiresAt;
  if (Date.now() >= threshold) {
    accessToken = null;
    if (driveAuthState === 'connected') {
      driveAuthState = 'expired';
      emitDriveState();
    }
    return false;
  }
  return true;
}

export function shouldAttemptSilentRestore() {
  const meta = readPersistedDriveMeta();
  return meta.wasAuthorized && !hasValidDriveToken();
}

export function getDriveAuthState() {
  hasValidDriveToken();
  return driveAuthState;
}

export function getDriveDiagnostics() {
  hasValidDriveToken();
  const meta = readPersistedDriveMeta();
  return {
    state: driveAuthState,
    connected: driveAuthState === 'connected' && Boolean(accessToken),
    restoring: driveAuthState === 'restoring',
    wasAuthorized: meta.wasAuthorized,
    grantedOnce: meta.grantedOnce,
    expiresAt: tokenExpiresAt,
    clientId: cachedClientId || getCustomDriveClientId() || DEFAULT_DRIVE_CLIENT_ID,
    rootFolderId: cachedRootFolderId || meta.rootFolderId,
    accountHint: meta.accountHint,
    verifiedDriveEmail,
    lastError: lastDriveError,
    gisLoaded: Boolean(typeof window !== 'undefined' && window.google?.accounts?.oauth2),
  };
}

export function setCachedRootFolderId(rootId) {
  const clean = String(rootId || '').trim();
  cachedRootFolderId = clean;
  if (clean) {
    writePersistedDriveMeta({ rootFolderId: clean });
  }
  emitDriveState();
}

export function markDriveTokenExpired(reason = 'Google Drive access token expired. Reconnect Drive to continue.') {
  clearSilentRefreshTimer();
  accessToken = null;
  tokenExpiresAt = 0;
  driveAuthState = 'expired';
  lastDriveError = reason;
  emitDriveState();
}

export function disconnectGoogleDrive({ clearPersistedGrant = true } = {}) {
  clearSilentRefreshTimer();
  const oldToken = accessToken;
  accessToken = null;
  tokenExpiresAt = 0;
  driveAuthState = 'disconnected';
  verifiedDriveEmail = '';
  lastDriveError = '';
  if (clearPersistedGrant) {
    cachedRootFolderId = '';
    writePersistedDriveMeta({
      wasAuthorized: false,
      grantedOnce: false,
      rootFolderId: '',
    });
  }
  if (oldToken && typeof window !== 'undefined' && window.google?.accounts?.oauth2?.revoke) {
    try {
      window.google.accounts.oauth2.revoke(oldToken, () => {});
    } catch {
      // Ignore revoke cleanup errors
    }
  }
  emitDriveState();
}

async function waitForGisLibrary(timeoutMs = 8000) {
  if (typeof window === 'undefined') throw new Error('Google Drive OAuth requires a browser context.');
  if (window.google?.accounts?.oauth2) return window.google.accounts.oauth2;

  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await new Promise((r) => setTimeout(r, 120));
    if (window.google?.accounts?.oauth2) return window.google.accounts.oauth2;
  }
  throw new Error('Google Identity Services script did not load. Check network access to accounts.google.com.');
}

async function ensureGisTokenClient() {
  const clientId = await resolveDriveClientId();
  if (!clientId) {
    throw new Error('Google Drive OAuth Client ID is not configured.');
  }
  const oauth2 = await waitForGisLibrary();

  if (!gisTokenClient || gisInitializedClientId !== clientId) {
    cachedClientId = clientId;
    gisInitializedClientId = clientId;
    gisTokenClient = oauth2.initTokenClient({
      client_id: clientId,
      scope: DRIVE_FILE_SCOPE,
      callback: (resp) => {
        const resFn = pendingAuthResolve;
        const rejFn = pendingAuthReject;
        pendingAuthResolve = null;
        pendingAuthReject = null;

        if (!resp || resp.error) {
          const rawErr = resp?.error_description || resp?.error || 'Google Drive authorization cancelled or failed.';
          const errMsg = /origin|redirect_uri|idpiframe/i.test(rawErr)
            ? `${rawErr} Ensure "${window.location.origin}" is listed under Authorized JavaScript origins for your Drive OAuth Client ID (or update it in Settings ⚙️).`
            : rawErr;
          lastDriveError = errMsg;
          const meta = readPersistedDriveMeta();
          if (!accessToken) {
            if (/interaction_required|consent_required|login_required|access_denied|popup/i.test(rawErr) || meta.wasAuthorized) {
              driveAuthState = meta.wasAuthorized ? 'reconnect_required' : 'disconnected';
            } else if (driveAuthState !== 'expired') {
              driveAuthState = 'disconnected';
            }
          }
          emitDriveState();
          const errObj = new Error(errMsg);
          errObj.oauthError = resp?.error || '';
          rejFn?.(errObj);
          return;
        }

        accessToken = resp.access_token;
        const expiresSec = Math.max(Number(resp.expires_in) || 3600, 120);
        tokenExpiresAt = Date.now() + Math.max(expiresSec * 1000 - TOKEN_REFRESH_BUFFER_MS, 60000);
        driveAuthState = 'connected';
        lastDriveError = '';
        writePersistedDriveMeta({ wasAuthorized: true, grantedOnce: true });
        scheduleSilentRefresh();
        emitDriveState();
        resFn?.(getDriveDiagnostics());
      },
      error_callback: (err) => {
        const rejFn = pendingAuthReject;
        pendingAuthResolve = null;
        pendingAuthReject = null;
        const rawMsg = err?.message || err?.type || 'Google Drive authorization popup failed or was blocked.';
        const msg = /origin|popup_failed/i.test(rawMsg)
          ? `${rawMsg} Verify popup permissions and that "${window.location.origin}" is an Authorized JavaScript origin for the Drive OAuth Client ID.`
          : rawMsg;
        lastDriveError = msg;
        const meta = readPersistedDriveMeta();
        if (!accessToken) {
          driveAuthState = meta.wasAuthorized ? 'reconnect_required' : 'disconnected';
        }
        emitDriveState();
        const errObj = new Error(msg);
        errObj.oauthError = err?.type || '';
        rejFn?.(errObj);
      },
    });
  }

  return gisTokenClient;
}

function requestGisAccessToken({ prompt = '', loginHint = '', timeoutMs = 0 } = {}) {
  if (inflightTokenPromise) {
    return inflightTokenPromise;
  }

  inflightTokenPromise = (async () => {
    const tokenClient = await ensureGisTokenClient();
    const meta = readPersistedDriveMeta();
    const hint = String(loginHint || meta.accountHint || '').trim();

    return await new Promise((resolve, reject) => {
      let timer = null;
      const finishResolve = (val) => {
        if (timer) clearTimeout(timer);
        resolve(val);
      };
      const finishReject = (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      };

      pendingAuthResolve = finishResolve;
      pendingAuthReject = finishReject;

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (pendingAuthReject === finishReject) {
            pendingAuthResolve = null;
            pendingAuthReject = null;
            lastDriveError = 'Silent Google Drive session check timed out. Click Reconnect Drive to authorize.';
            if (!accessToken) {
              driveAuthState = meta.wasAuthorized ? 'reconnect_required' : 'disconnected';
            }
            emitDriveState();
            const err = new Error(lastDriveError);
            err.oauthError = 'timeout';
            reject(err);
          }
        }, timeoutMs);
      }

      try {
        const requestOpts = { prompt };
        if (hint) requestOpts.hint = hint;
        tokenClient.requestAccessToken(requestOpts);
      } catch (err) {
        if (timer) clearTimeout(timer);
        pendingAuthResolve = null;
        pendingAuthReject = null;
        lastDriveError = err?.message || 'Could not start Google Drive authorization.';
        if (!accessToken) {
          driveAuthState = meta.wasAuthorized ? 'reconnect_required' : 'disconnected';
        }
        emitDriveState();
        reject(err);
      }
    });
  })().finally(() => {
    inflightTokenPromise = null;
  });

  return inflightTokenPromise;
}

export async function verifyDriveConnection() {
  const token = accessToken;
  if (!token) throw new DriveAuthExpiredError();

  const res = await fetch('https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress)', {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (res.status === 401) {
    markDriveTokenExpired('Google Drive returned HTTP 401 while verifying session.');
    throw new DriveAuthExpiredError();
  }
  if (!res.ok) {
    throw new Error(await parseDriveError(res, 'Could not verify Google Drive API access'));
  }
  const data = await res.json();
  verifiedDriveEmail = data?.user?.emailAddress || '';
  if (verifiedDriveEmail) {
    writePersistedDriveMeta({ accountHint: verifiedDriveEmail });
  }
  emitDriveState();
  return data;
}

export async function initDriveAuth({ loginHint = '' } = {}) {
  const meta = readPersistedDriveMeta();
  if (meta.rootFolderId && !cachedRootFolderId) {
    cachedRootFolderId = meta.rootFolderId;
  }
  if (loginHint) {
    setDriveAccountHint(loginHint);
  }
  await resolveDriveClientId().catch(() => '');
  try {
    await ensureGisTokenClient();
  } catch (err) {
    console.warn('GIS pre-initialization notice:', err?.message || err);
    emitDriveState();
    return getDriveDiagnostics();
  }

  if (meta.wasAuthorized && !hasValidDriveToken()) {
    return await trySilentRefresh({ loginHint }).catch(() => getDriveDiagnostics());
  }

  emitDriveState();
  return getDriveDiagnostics();
}

export async function trySilentRefresh({ loginHint = '' } = {}) {
  const meta = readPersistedDriveMeta();
  if (!meta.wasAuthorized) {
    throw new DriveAuthExpiredError('Google Drive is not connected yet.');
  }

  if (hasValidDriveToken()) {
    return getDriveDiagnostics();
  }

  driveAuthState = 'restoring';
  lastDriveError = '';
  emitDriveState();

  try {
    await requestGisAccessToken({
      prompt: 'none',
      loginHint: loginHint || meta.accountHint,
      timeoutMs: SILENT_RESTORE_TIMEOUT_MS,
    });
    await verifyDriveConnection();
    return getDriveDiagnostics();
  } catch (err) {
    if (!accessToken) {
      driveAuthState = 'reconnect_required';
      lastDriveError = err?.message || 'Google Drive requires quick user confirmation to issue a fresh token.';
      emitDriveState();
    }
    throw new DriveAuthExpiredError(lastDriveError);
  }
}

export async function connectGoogleDrive({ prompt = null, loginHint = '' } = {}) {
  const meta = readPersistedDriveMeta();
  if (loginHint) {
    setDriveAccountHint(loginHint);
  }
  // Avoid unnecessary consent prompts when the user has already granted drive.file
  const chosenPrompt = prompt !== null ? prompt : (meta.grantedOnce ? '' : 'consent');

  try {
    await requestGisAccessToken({
      prompt: chosenPrompt,
      loginHint: loginHint || meta.accountHint,
    });
  } catch (err) {
    // If silent/empty prompt indicated consent is needed, retry once with consent
    if (chosenPrompt === '' && /consent_required/i.test(`${err?.oauthError || ''} ${err?.message || ''}`)) {
      await requestGisAccessToken({
        prompt: 'consent',
        loginHint: loginHint || meta.accountHint,
      });
    } else {
      throw err;
    }
  }

  await verifyDriveConnection();
  return getDriveDiagnostics();
}

export async function ensureValidDriveToken({ allowSilentRefresh = true, loginHint = '' } = {}) {
  if (hasValidDriveToken()) {
    return accessToken;
  }

  const meta = readPersistedDriveMeta();
  if (allowSilentRefresh && (meta.wasAuthorized || inflightTokenPromise)) {
    if (inflightTokenPromise) {
      try {
        await inflightTokenPromise;
        if (hasValidDriveToken()) return accessToken;
      } catch {
        // Fall through to throw DriveAuthExpiredError
      }
    } else if (driveAuthState !== 'reconnect_required') {
      try {
        await trySilentRefresh({ loginHint });
        if (hasValidDriveToken()) return accessToken;
      } catch {
        // State is already transitioned to reconnect_required
      }
    }
  }

  throw new DriveAuthExpiredError(
    driveAuthState === 'reconnect_required'
      ? 'Google Drive needs a quick click on "Reconnect Drive" to refresh your session.'
      : driveAuthState === 'expired'
        ? 'Your Google Drive authorization expired. Click "Reconnect Drive" to continue.'
        : 'Connect Google Drive before uploading, downloading, or previewing Drive files.'
  );
}

export function getValidDriveToken() {
  if (!hasValidDriveToken()) {
    throw new DriveAuthExpiredError(
      driveAuthState === 'reconnect_required'
        ? 'Google Drive needs a quick click on "Reconnect Drive" to refresh your session.'
        : driveAuthState === 'expired'
          ? 'Your Google Drive authorization expired. Click "Reconnect Drive" to continue.'
          : 'Connect Google Drive before uploading, downloading, or previewing Drive files.'
    );
  }
  return accessToken;
}

function escapeDriveQueryValue(val = '') {
  return String(val).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export async function driveFetch(url, options = {}) {
  const token = await ensureValidDriveToken({ allowSilentRefresh: true });
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token}`);

  let res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    markDriveTokenExpired('Google Drive returned HTTP 401 Unauthorized. Attempting silent refresh...');
    const meta = readPersistedDriveMeta();
    if (meta.wasAuthorized) {
      try {
        await trySilentRefresh();
        const refreshedToken = getValidDriveToken();
        headers.set('Authorization', `Bearer ${refreshedToken}`);
        res = await fetch(url, { ...options, headers });
        if (res.status !== 401) return res;
      } catch {
        // Fall through to reconnect_required
      }
    }
    driveAuthState = meta.wasAuthorized ? 'reconnect_required' : 'expired';
    emitDriveState();
    throw new DriveAuthExpiredError('Google Drive authorization expired (HTTP 401). Please click Reconnect Drive.');
  }
  return res;
}

async function parseDriveError(res, fallbackMsg) {
  try {
    const errJson = await res.json();
    return errJson?.error?.message || fallbackMsg;
  } catch {
    return `${fallbackMsg} (HTTP ${res.status})`;
  }
}

export async function verifyDriveFolderExists(folderId) {
  if (!folderId) return null;
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folderId)}?fields=id,name,mimeType,trashed,parents`;
  const res = await driveFetch(url);
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(await parseDriveError(res, 'Failed to verify Drive folder'));
  }
  const data = await res.json();
  if (data.trashed || data.mimeType !== 'application/vnd.google-apps.folder') return null;
  return data;
}

export async function findDriveFileByQuery(q, fields = 'files(id,name,mimeType,size,parents,webViewLink,appProperties)') {
  const url = `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=${encodeURIComponent(fields)}&spaces=drive&pageSize=10`;
  const res = await driveFetch(url);
  if (!res.ok) {
    throw new Error(await parseDriveError(res, 'Drive search failed'));
  }
  const data = await res.json();
  return Array.isArray(data.files) ? data.files : [];
}

export async function createDriveFolder({ name, parentDriveId = null, appProperties = {} }) {
  const metadata = {
    name: String(name || 'Untitled Folder').trim(),
    mimeType: 'application/vnd.google-apps.folder',
    appProperties: {
      app: 'Diary75',
      ...appProperties,
    },
  };
  if (parentDriveId) {
    metadata.parents = [parentDriveId];
  }

  const res = await driveFetch('https://www.googleapis.com/drive/v3/files?fields=id,name,parents,appProperties', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify(metadata),
  });
  if (!res.ok) {
    throw new Error(await parseDriveError(res, 'Could not create Drive folder'));
  }
  return await res.json();
}

export async function ensureDiary75RootFolder(existingRootId = '') {
  const meta = readPersistedDriveMeta();
  const candidateId = cachedRootFolderId || existingRootId || meta.rootFolderId;
  if (candidateId) {
    const existing = await verifyDriveFolderExists(candidateId).catch((err) => {
      if (err instanceof DriveAuthExpiredError) throw err;
      return null;
    });
    if (existing) {
      setCachedRootFolderId(existing.id);
      return existing.id;
    }
  }

  const byAppProp = await findDriveFileByQuery(
    "mimeType='application/vnd.google-apps.folder' and appProperties has { key='diary75Role' and value='root' } and trashed=false",
    'files(id,name)'
  );
  if (byAppProp.length > 0) {
    setCachedRootFolderId(byAppProp[0].id);
    return byAppProp[0].id;
  }

  const byName = await findDriveFileByQuery(
    `mimeType='application/vnd.google-apps.folder' and name='${escapeDriveQueryValue(DIARY75_ROOT_FOLDER_NAME)}' and 'root' in parents and trashed=false`,
    'files(id,name)'
  );
  if (byName.length > 0) {
    setCachedRootFolderId(byName[0].id);
    return byName[0].id;
  }

  const created = await createDriveFolder({
    name: DIARY75_ROOT_FOLDER_NAME,
    appProperties: { diary75Role: 'root' },
  });
  setCachedRootFolderId(created.id);
  return created.id;
}

export async function ensureDriveFolderForLogicalFolder(folder, allFolders, rootDriveId, visited = new Set()) {
  if (!folder) return rootDriveId;
  if (visited.has(folder.id)) return rootDriveId;
  visited.add(folder.id);

  let parentDriveId = rootDriveId;
  if (folder.parentId) {
    const parentObj = allFolders.find((f) => f.id === folder.parentId);
    if (parentObj) {
      parentDriveId = await ensureDriveFolderForLogicalFolder(parentObj, allFolders, rootDriveId, visited);
    }
  }

  if (folder.driveFolderId) {
    const existing = await verifyDriveFolderExists(folder.driveFolderId).catch((err) => {
      if (err instanceof DriveAuthExpiredError) throw err;
      return null;
    });
    if (existing) return existing.id;
  }

  const byProp = await findDriveFileByQuery(
    `mimeType='application/vnd.google-apps.folder' and appProperties has { key='diary75FolderId' and value='${escapeDriveQueryValue(folder.id)}' } and trashed=false`,
    'files(id,name,parents)'
  );
  if (byProp.length > 0) {
    folder.driveFolderId = byProp[0].id;
    return byProp[0].id;
  }

  const byNameInParent = await findDriveFileByQuery(
    `mimeType='application/vnd.google-apps.folder' and name='${escapeDriveQueryValue(folder.name)}' and '${escapeDriveQueryValue(parentDriveId)}' in parents and trashed=false`,
    'files(id,name,parents)'
  );
  if (byNameInParent.length > 0) {
    folder.driveFolderId = byNameInParent[0].id;
    return byNameInParent[0].id;
  }

  const created = await createDriveFolder({
    name: folder.name,
    parentDriveId,
    appProperties: {
      diary75Role: 'folder',
      diary75FolderId: folder.id,
    },
  });
  folder.driveFolderId = created.id;
  return created.id;
}

export async function renameDriveItem(driveFileId, newName) {
  if (!driveFileId || !newName) return null;
  const res = await driveFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?fields=id,name`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ name: String(newName).trim() }),
  });
  if (!res.ok) {
    throw new Error(await parseDriveError(res, 'Failed to rename Drive item'));
  }
  return await res.json();
}

export async function getDriveItemMetadata(driveFileId) {
  if (!driveFileId) return null;
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?fields=id,name,mimeType,trashed,parents,webViewLink,md5Checksum,size`;
  const res = await driveFetch(url);
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(await parseDriveError(res, 'Failed to read Drive item metadata'));
  }
  return await res.json();
}

export async function moveDriveItem(driveFileId, targetParentDriveId, previousParentDriveId = '') {
  if (!driveFileId || !targetParentDriveId) return null;

  let prevParents = previousParentDriveId;
  if (!prevParents) {
    const infoRes = await driveFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?fields=parents`);
    if (infoRes.ok) {
      const info = await infoRes.json();
      prevParents = Array.isArray(info.parents) ? info.parents.join(',') : '';
    }
  }

  const params = new URLSearchParams({
    addParents: targetParentDriveId,
    fields: 'id,parents,trashed',
  });
  if (prevParents && prevParents !== targetParentDriveId) {
    params.set('removeParents', prevParents);
  }

  const res = await driveFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?${params.toString()}`, {
    method: 'PATCH',
  });
  if (!res.ok) {
    throw new Error(await parseDriveError(res, 'Failed to move Drive item'));
  }
  const moved = await res.json();
  if (!Array.isArray(moved?.parents) || !moved.parents.includes(targetParentDriveId)) {
    throw new Error(`Google Drive move did not attach destination parent "${targetParentDriveId}" to file "${driveFileId}".`);
  }
  return moved;
}

// Destructive delete: callers MUST obtain explicit user confirmation before invoking this.
export async function deleteDriveItem(driveFileId) {
  if (!driveFileId) return;
  const res = await driveFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}`, {
    method: 'DELETE',
  });
  if (res.status === 404) return;
  if (!res.ok) {
    throw new Error(await parseDriveError(res, 'Failed to delete Drive item'));
  }
}

export function uploadFileToDriveResumable({ file, fileName, mimeType, parentDriveId, resourceId, onProgress }) {
  let activeXhr = null;
  let cancelled = false;

  const promise = (async () => {
    const token = await ensureValidDriveToken({ allowSilentRefresh: true });

    // Prevent duplicate Drive files when retrying a previously created resourceId
    if (resourceId) {
      const existing = await findDriveFileByQuery(
        `appProperties has { key='diary75ResourceId' and value='${escapeDriveQueryValue(resourceId)}' } and trashed=false`,
        'files(id,name,mimeType,size,parents,webViewLink)'
      );
      if (existing.length > 0) {
        onProgress?.(100);
        return {
          driveFileId: existing[0].id,
          driveFolderId: existing[0].parents?.[0] || parentDriveId,
          webViewLink: existing[0].webViewLink || `https://drive.google.com/file/d/${existing[0].id}/view`,
          name: existing[0].name,
          sizeBytes: Number(existing[0].size) || file.size,
        };
      }
    }

    if (cancelled) {
      const cancelErr = new Error('Upload cancelled.');
      cancelErr.code = 'drive/canceled';
      throw cancelErr;
    }

    const cleanName = fileName || file.name || 'untitled';
    const contentType = mimeType || file.type || 'application/octet-stream';
    const metadata = {
      name: cleanName,
      mimeType: contentType,
      parents: parentDriveId ? [parentDriveId] : undefined,
      appProperties: {
        app: 'Diary75',
        ...(resourceId ? { diary75ResourceId: resourceId } : {}),
      },
    };

    const initRes = await driveFetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,size,parents,webViewLink',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': contentType,
          'X-Upload-Content-Length': String(file.size),
        },
        body: JSON.stringify(metadata),
      }
    );

    if (!initRes.ok) {
      throw new Error(await parseDriveError(initRes, 'Could not start Google Drive upload session'));
    }

    const sessionUri = initRes.headers.get('Location');
    if (!sessionUri) {
      throw new Error('Google Drive did not return a resumable upload Location URI.');
    }

    if (cancelled) {
      const cancelErr = new Error('Upload cancelled.');
      cancelErr.code = 'drive/canceled';
      throw cancelErr;
    }

    const activeToken = getValidDriveToken();
    return await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      activeXhr = xhr;
      xhr.open('PUT', sessionUri, true);
      xhr.setRequestHeader('Content-Type', contentType);
      xhr.setRequestHeader('Authorization', `Bearer ${activeToken}`);

      xhr.upload.onprogress = (evt) => {
        if (evt.lengthComputable && evt.total > 0) {
          onProgress?.(Math.min(99, Math.round((evt.loaded / evt.total) * 100)));
        }
      };

      xhr.onload = () => {
        activeXhr = null;
        if (xhr.status === 401) {
          markDriveTokenExpired('Google Drive upload authorization expired (HTTP 401).');
          reject(new DriveAuthExpiredError('Google Drive authorization expired during upload.'));
          return;
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress?.(100);
          try {
            const parsed = JSON.parse(xhr.responseText || '{}');
            if (!parsed.id) {
              reject(new Error('Google Drive upload completed without returning a file ID.'));
              return;
            }
            resolve({
              driveFileId: parsed.id,
              driveFolderId: parsed.parents?.[0] || parentDriveId || '',
              webViewLink: parsed.webViewLink || `https://drive.google.com/file/d/${parsed.id}/view`,
              name: parsed.name || cleanName,
              sizeBytes: Number(parsed.size) || file.size,
            });
          } catch {
            reject(new Error('Invalid JSON response returned from Google Drive upload.'));
          }
          return;
        }
        let msg = `Drive upload failed (HTTP ${xhr.status})`;
        try {
          const errObj = JSON.parse(xhr.responseText || '{}');
          if (errObj?.error?.message) msg = errObj.error.message;
        } catch {
          // ignore
        }
        reject(new Error(msg));
      };

      xhr.onerror = () => {
        activeXhr = null;
        reject(new Error('Network error while uploading file to Google Drive.'));
      };

      xhr.onabort = () => {
        activeXhr = null;
        const err = new Error('Upload cancelled.');
        err.code = 'drive/canceled';
        reject(err);
      };

      xhr.send(file);
    });
  })();

  return {
    cancel: () => {
      cancelled = true;
      if (activeXhr) {
        try {
          activeXhr.abort();
        } catch {
          // ignore
        }
      }
    },
    promise,
  };
}

export async function downloadDriveBlob(driveFileId) {
  if (!driveFileId) {
    throw new Error('Missing Google Drive file ID.');
  }
  const url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveFileId)}?alt=media`;
  const res = await driveFetch(url);
  if (!res.ok) {
    throw new Error(await parseDriveError(res, 'Could not download file from Google Drive'));
  }
  return await res.blob();
}
