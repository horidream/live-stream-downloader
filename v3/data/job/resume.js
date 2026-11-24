/* global chrome */

const resumeDownload = async (url, handle, onProgress) => {
  const chunkSize = 32 * 1024 * 1024;
  const digest = async blob => {
    const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  };

  // Serialize access even when two jobs choose the same filename in different tabs.
  await navigator.locks.request('resumable-file:' + handle.name, {ifAvailable: true}, async lock => {
    if (!lock) {
      throw Error('A resumable download with this filename is already running.');
    }

    const key = 'resume:' + await digest(new Blob([JSON.stringify([url, handle.name])]));
    let state = (await chrome.storage.local.get(key))[key];
    const save = async updates => {
      state = {...state, ...updates};
      await chrome.storage.local.set({[key]: state});
    };

    let file = await handle.getFile();
    if (state?.pending && file.size === state.pending.end &&
      await digest(file.slice(state.offset)) === state.pending.hash &&
      await digest(file.slice(state.lastStart, state.offset)) === state.lastHash) {
      // The file commit succeeded but the browser closed before the checkpoint update.
      await save({
        offset: file.size,
        modified: file.lastModified,
        lastStart: state.offset,
        lastHash: state.pending.hash,
        pending: null
      });
    }
    if (state) {
      if (file.size !== state.offset ||
        (file.size && (file.lastModified !== state.modified ||
          await digest(file.slice(state.lastStart)) !== state.lastHash))) {
        throw Error('This file does not match the saved download checkpoint.');
      }
    }
    else if (file.size) {
      throw Error('Choose a new empty file or the original file from a resumable download.');
    }

    let offset = state?.offset || 0;
    if (state) {
      onProgress(offset, state.total);
    }
    while (!state || offset < state.total) {
      const end = Math.min(offset + chunkSize, state?.total ?? Infinity) - 1;
      const headers = {Range: `bytes=${offset}-${end}`};
      if (state) {
        headers['If-Match'] = state.etag;
      }
      const response = await fetch(url, {headers, credentials: 'include', cache: 'no-store'});
      const etag = response.headers.get('ETag');
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('Content-Range'));
      const total = Number(range?.[3]);
      const last = Math.min(end, total - 1);
      const encoding = response.headers.get('Content-Encoding');
      if (response.status !== 206 || !/^"[^"]*"$/.test(etag) || !Number.isSafeInteger(total) ||
        Number(range?.[1]) !== offset || Number(range?.[2]) !== last || last < offset ||
        (encoding && encoding.toLowerCase() !== 'identity') ||
        (state && (etag !== state.etag || total !== state.total || response.url !== state.source))) {
        await response.body?.cancel();
        throw Error(state ? 'The source changed or no longer supports resume.' :
          'This source must support byte ranges and provide a strong ETag.');
      }

      const chunk = await response.blob();
      if (chunk.size !== last - offset + 1) {
        throw Error('The received byte range was incomplete. Select Resumable to retry.');
      }
      const hash = await digest(chunk);
      if (!state) {
        await save({offset, total, etag, source: response.url, modified: file.lastModified, lastStart: 0,
          lastHash: await digest(new Blob())});
      }
      await save({pending: {end: last + 1, hash}});
      const writer = await handle.createWritable({keepExistingData: offset > 0, mode: 'exclusive'});
      try {
        await writer.write({type: 'write', position: offset, data: chunk});
        await writer.close();
      }
      catch (e) {
        await writer.abort().catch(() => {});
        throw e;
      }
      file = await handle.getFile();
      await save({offset: last + 1, modified: file.lastModified, lastStart: offset, lastHash: hash, pending: null});
      offset = state.offset;
      onProgress(offset, total);
    }
    await chrome.storage.local.remove(key);
  });
};
