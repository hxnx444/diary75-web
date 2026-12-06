import { apiUrl } from './runtime-config.js';

export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const DRIVE_CLIENT_ID_STORAGE_KEY = 'diary75_drive_client_id';
export const DIARY75_ROOT_FOLDER_NAME = 'Diary75 Library';

export class DriveAuthExpiredError extends Error {
  constructor(message = 'Google Drive authorization is missing or has expired. Reconnect Google Drive to continue.') {
    super(message);
    this.name = 'DriveAuthExpiredError';
    this.code = 'DRIVE_AUTH_EXPIRED';
  }
}

let accessToken = null;
let tokenExpiresAt = 0;
let driveAuthState = 'disconnected'; // disconnected | connected | expired
let cachedClientId = '';
let cachedRootFolderId = '';
let lastDriveError = '';
let gisTokenClient = null;
let pendingAuthResolve = null;
let pendingAuthReject = null;
const authListeners = new Set();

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
  disconnectGoogleDrive();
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

export function hasValidDriveToken() {
  if (!accessToken) return false;
  if (Date.now() >= tokenExpiresAt) {
    accessToken = null;
    driveAuthState = 'expired';
    emitDriveState();
    return false;
  }
  return true;
}

export function getDriveAuthState() {
  hasValidDriveToken();
  return driveAuthState;
}

export function getDriveDiagnostics() {
  hasValidDriveToken();
  return {
    state: driveAuthState,
    connected: driveAuthState === 'connected' && Boolean(accessToken),
    expiresAt: tokenExpiresAt,
    clientId: cachedClientId || getCustomDriveClientId(),
    rootFolderId: cachedRootFolderId,
    lastError: lastDriveError,
    gisLoaded: Boolean(typeof window !== 'undefined' && window.google?.accounts?.oauth2),
  };
}

export function setCachedRootFolderId(rootId) {
  cachedRootFolderId = String(rootId || '').trim();
  emitDriveState();
}

export function markDriveTokenExpired(reason = 'Google Drive access token expired. Please reconnect Drive.') {
  accessToken = null;
  tokenExpiresAt = 0;
  driveAuthState = 'expired';
  lastDriveError = reason;
  emitDriveState();
}

export function disconnectGoogleDrive() {
  const oldToken = accessToken;
  accessToken = null;
  tokenExpiresAt = 0;
  driveAuthState = 'disconnected';
  cachedRootFolderId = '';
  lastDriveError = '';
  if (oldToken && typeof window !== 'undefined' && window.google?.accounts?.oauth2?.revoke) {
    try {
      window.google.accounts.oauth2.revoke(oldToken, () => {});
    } catch {
      // Ignore revoke cleanup errors
    }
  }
  emitDriveState();
}

async function waitForGisLibrary(timeoutMs = 7000) {
  if (typeof window === 'undefined') throw new Error('Google Drive OAuth requires a browser context.');
  if (window.google?.accounts?.oauth2) return window.google.accounts.oauth2;

  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await new Promise((r) => setTimeout(r, 120));
    if (window.google?.accounts?.oauth2) return window.google.accounts.oauth2;
  }
  throw new Error('Google Identity Services script did not load. Check network access to accounts.google.com.');
}

export async function connectGoogleDrive({ prompt = 'consent', loginHint = '' } = {}) {
  const clientId = await resolveDriveClientId();
  if (!clientId) {
    throw new Error('Google Drive OAuth Client ID is not configured.');
  }

  const oauth2 = await waitForGisLibrary();

  return new Promise((resolve, reject) => {
    pendingAuthResolve = resolve;
    pendingAuthReject = reject;

    if (!gisTokenClient || cachedClientId !== clientId) {
      cachedClientId = clientId;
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
              ? `${rawErr} Ensure "${window.location.origin}" is listed under Authorized JavaScript origins for your Drive OAuth Client ID (or set one in Settings ⚙️).`
              : rawErr;
            lastDriveError = errMsg;
            if (!accessToken && driveAuthState !== 'expired') {
              driveAuthState = 'disconnected';
            }
            emitDriveState();
            rejFn?.(new Error(errMsg));
            return;
          }

          accessToken = resp.access_token;
          const expiresSec = Math.max(Number(resp.expires_in) || 3600, 120);
          tokenExpiresAt = Date.now() + (expiresSec - 60) * 1000;
          driveAuthState = 'connected';
          lastDriveError = '';
          emitDriveState();
          resFn?.(getDriveDiagnostics());
        },
        error_callback: (err) => {
          const rejFn = pendingAuthReject;
          pendingAuthResolve = null;
          pendingAuthReject = null;
          const rawMsg = err?.message || err?.type || 'Google Drive popup failed or was blocked.';
          const msg = /origin|popup_failed/i.test(rawMsg)
            ? `${rawMsg} Verify popup permissions and that "${window.location.origin}" is an Authorized JavaScript origin for the Drive OAuth Client ID.`
            : rawMsg;
          lastDriveError = msg;
          emitDriveState();
          rejFn?.(new Error(msg));
        },
      });
    }

    try {
      const requestOpts = { prompt };
      if (loginHint) requestOpts.hint = loginHint;
      gisTokenClient.requestAccessToken(requestOpts);
    } catch (err) {
      pendingAuthResolve = null;
      pendingAuthReject = null;
      lastDriveError = err?.message || 'Could not open Google Drive authorization prompt.';
      emitDriveState();
      reject(err);
    }
  });
}

export function getValidDriveToken() {
  if (!hasValidDriveToken()) {
    throw new DriveAuthExpiredError(
      driveAuthState === 'expired'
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
  const token = getValidDriveToken();
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token}`);

  const res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    markDriveTokenExpired('Google Drive returned HTTP 401 Unauthorized. Please reconnect Drive.');
    throw new DriveAuthExpiredError('Google Drive authorization expired (HTTP 401). Please reconnect Drive.');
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
  const candidateId = cachedRootFolderId || existingRootId;
  if (candidateId) {
    const existing = await verifyDriveFolderExists(candidateId).catch((err) => {
      if (err instanceof DriveAuthExpiredError) throw err;
      return null;
    });
    if (existing) {
      cachedRootFolderId = existing.id;
      emitDriveState();
      return existing.id;
    }
  }

  const byAppProp = await findDriveFileByQuery(
    "mimeType='application/vnd.google-apps.folder' and appProperties has { key='diary75Role' and value='root' } and trashed=false",
    'files(id,name)'
  );
  if (byAppProp.length > 0) {
    cachedRootFolderId = byAppProp[0].id;
    emitDriveState();
    return cachedRootFolderId;
  }

  const byName = await findDriveFileByQuery(
    `mimeType='application/vnd.google-apps.folder' and name='${escapeDriveQueryValue(DIARY75_ROOT_FOLDER_NAME)}' and 'root' in parents and trashed=false`,
    'files(id,name)'
  );
  if (byName.length > 0) {
    cachedRootFolderId = byName[0].id;
    emitDriveState();
    return cachedRootFolderId;
  }

  const created = await createDriveFolder({
    name: DIARY75_ROOT_FOLDER_NAME,
    appProperties: { diary75Role: 'root' },
  });
  cachedRootFolderId = created.id;
  emitDriveState();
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
    fields: 'id,parents',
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
  return await res.json();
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
    const token = getValidDriveToken();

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

    return await new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      activeXhr = xhr;
      xhr.open('PUT', sessionUri, true);
      xhr.setRequestHeader('Content-Type', contentType);
      // Note: Do not override Authorization on sessionUri if unnecessary; sessionUri embeds upload_id,
      // though Drive also accepts Bearer token safely when valid.
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);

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
