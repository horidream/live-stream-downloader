/* global chrome, resumeDigest, resumeDownload, resumeHLS, helper */

// Handles are structured-cloneable in IndexedDB. Keep progress in extension
// storage so it remains available even if the handle or permission is lost.
const resumeHandle = async (id, action, handle) => {
  try {
    return await new Promise((resolve, reject) => {
      const open = indexedDB.open('resume-files', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('files');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        try {
          const tx = db.transaction('files', action === 'get' ? 'readonly' : 'readwrite');
          const store = tx.objectStore('files');
          const request = action === 'put' ? store.put(handle, id) : store[action](id);
          tx.oncomplete = () => resolve(request.result);
          tx.onabort = () => reject(tx.error);
        }
        catch (e) {
          reject(e);
        }
        finally {
          db.close();
        }
      };
    });
  }
  catch (e) {
    console.warn('Resume file handle unavailable', e);
  }
};

const resumeFile = async (div, saved, manual) => {
  if (saved && !manual) {
    const handle = await resumeHandle(saved.id, 'get');
    try {
      const options = {mode: 'readwrite'};
      if (handle && (await handle.queryPermission(options) === 'granted' ||
        await handle.requestPermission(options) === 'granted')) {
        await handle.getFile();
        return handle;
      }
    }
    catch {
      // Missing file or expired permission. Ask for an explicit selection below.
    }
  }
  if (saved) {
    await self.prompt('Choose the folder containing the original file “' + saved.name + '”.',
      {ok: 'Choose Folder', no: 'Cancel', value: ''});
  }
  // A save picker could truncate the partial file before validation.
  const name = saved?.name ?? await self.prompt(
    'Enter a new filename or the original name of an interrupted resumable download.',
    {ok: 'Choose Folder', no: 'Cancel', value: helper.options(div).suggestedName || ''}, true);
  const folder = await self.showDirectoryPicker({id: 'resumable-downloads', mode: 'readwrite'});
  return folder.getFileHandle(name, {create: !saved});
};

// Serialize discovery, migration and cleanup across tabs, including Forget.
// Keep the checkpoint on every failure or interruption.
const withCheckpoint = (div, saved, task) => navigator.locks.request(div.resumeKey,
  {ifAvailable: true}, async lock => {
    if (!lock) {
      throw Error('This download is already running.');
    }
    const key = div.resumeKey;
    const state = (await chrome.storage.local.get(key))[key];
    if (state?.id !== saved?.id) {
      throw Error('Saved progress changed. Please try again.');
    }
    const id = state?.id || crypto.randomUUID();
    await task?.(state, id);
    await chrome.storage.local.remove(key);
    await resumeHandle(id, 'delete');
  });

const runResumable = (div, saved, handle, onProgress) => withCheckpoint(div, saved, async (state, id) => {
  const url = div.entry.url;
  const hls = div.resumeHLS;
  const name = handle.name;
  if (saved && name !== saved.name) {
    throw Error('Select the original file.');
  }
  // Older checkpoints can only be discovered after the filename is known.
  const legacy = (hls ? 'resume-hls:' : 'resume:') + await resumeDigest(new Blob([JSON.stringify([url, name])]));
  const previous = state || (await chrome.storage.local.get(legacy))[legacy];
  let bound = false;
  const save = async next => {
    await chrome.storage.local.set({[div.resumeKey]: {...next, id, name}});
    if (!bound) {
      bound = true;
      await resumeHandle(id, 'put', handle);
      if (!state && previous) {
        await chrome.storage.local.remove(legacy);
      }
    }
  };
  const download = hls ? resumeHLS : resumeDownload;
  await download(url, handle, onProgress, previous, save);
  if (!state && previous && !bound) {
    await chrome.storage.local.remove(legacy);
  }
});
