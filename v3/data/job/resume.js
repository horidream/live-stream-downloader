/* global chrome, parse */

const resumeDigest = async blob => {
  const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
};

const resumeDownload = async (url, handle, onProgress) => {
  const chunkSize = 32 * 1024 * 1024;

  // Serialize access even when two jobs choose the same filename in different tabs.
  await navigator.locks.request('resumable-file:' + handle.name, {ifAvailable: true}, async lock => {
    if (!lock) {
      throw Error('A resumable download with this filename is already running.');
    }

    const key = 'resume:' + await resumeDigest(new Blob([JSON.stringify([url, handle.name])]));
    let state = (await chrome.storage.local.get(key))[key];
    const save = async updates => {
      state = {...state, ...updates};
      await chrome.storage.local.set({[key]: state});
    };

    let file = await handle.getFile();
    if (state?.pending && file.size === state.pending.end &&
      await resumeDigest(file.slice(state.offset)) === state.pending.hash &&
      await resumeDigest(file.slice(state.lastStart, state.offset)) === state.lastHash) {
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
          await resumeDigest(file.slice(state.lastStart)) !== state.lastHash))) {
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
      const hash = await resumeDigest(chunk);
      if (!state) {
        await save({offset, total, etag, source: response.url, modified: file.lastModified, lastStart: 0,
          lastHash: await resumeDigest(new Blob())});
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

const hlsResource = (segment, base, key) => ({
  url: new URL(segment.resolvedUri || segment.uri, base).href,
  range: segment.byterange && {offset: segment.byterange.offset ?? 0, length: segment.byterange.length},
  key: key && {
    url: new URL(key.uri, base).href,
    method: key.method,
    iv: key.iv && Array.from(key.iv)
  }
});

const fetchHLSResource = async ({url, range}) => {
  const headers = {};
  if (range) {
    headers.Range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
  }
  const response = await fetch(url, {headers, credentials: 'include', cache: 'no-store'});
  const contentRange = response.headers.get('Content-Range');
  const expected = range && new RegExp(`^bytes ${range.offset}-${range.offset + range.length - 1}/(?:\\d+|\\*)$`);
  if ((!range && response.status !== 200) ||
    (range && (response.status !== 206 || !expected.test(contentRange)))) {
    await response.body?.cancel();
    throw Error(`Could not fetch an HLS resource (HTTP ${response.status}). Select Resumable to retry.`);
  }
  const blob = await response.blob();
  if (!blob.size || (range && blob.size !== range.length)) {
    throw Error('An HLS resource was incomplete. Select Resumable to retry.');
  }
  return blob;
};

const resumeHLS = async (url, handle, onProgress) => {
  await navigator.locks.request('resumable-file:' + handle.name, {ifAvailable: true}, async lock => {
    if (!lock) {
      throw Error('A resumable download with this filename is already running.');
    }

    const key = 'resume-hls:' + await resumeDigest(new Blob([JSON.stringify([url, handle.name])]));
    let state = (await chrome.storage.local.get(key))[key];
    const save = async updates => {
      const next = {...state, ...updates};
      await chrome.storage.local.set({[key]: next});
      state = next;
    };
    let file = await handle.getFile();
    if (!state && file.size) {
      throw Error('Choose a new empty file or the original file from a resumable download.');
    }
    if (state?.pending && file.size === state.pending.offset &&
      await resumeDigest(file.slice(state.offset)) === state.pending.lastHash &&
      await resumeDigest(file.slice(state.lastStart, state.offset)) === state.lastHash) {
      await save({...state.pending, modified: file.lastModified, pending: null});
    }
    if (state && (file.size !== state.offset || (file.size && (file.lastModified !== state.modified ||
      await resumeDigest(file.slice(state.lastStart)) !== state.lastHash)))) {
      throw Error('This file does not match the saved download checkpoint.');
    }

    const {playlist, resources} = await parse(state?.playlist || url, handle, undefined, undefined,
      (segments, _file, _codec, manifest, playlist) => {
        if (!manifest.endList) {
          throw Error('Resumable HLS downloads require a completed playlist.');
        }
        if (segments.some(segment => segment.timeline !== segments[0].timeline)) {
          throw Error('Use Download to select a timeline for this playlist.');
        }

        let previousMap;
        const resources = [];
        for (const [index, segment] of segments.entries()) {
          if (segment.map) {
            // The parser shares the map object until a new EXT-X-MAP appears.
            if (segment.map !== previousMap) {
              const map = hlsResource(segment.map, segment.base, segment.map.key);
              resources.push(map);
            }
            previousMap = segment.map;
          }
          resources.push({
            ...hlsResource(segment, segment.base, segment.key),
            sequence: manifest.mediaSequence + index
          });
        }
        return {playlist, resources};
      }, state ? 'media' : 'select');

    for (const {url, range, key, sequence} of resources) {
      if (!/^https?:/.test(url) || (range && (!Number.isSafeInteger(range.offset) || range.offset < 0 ||
        !Number.isSafeInteger(range.length) || range.length <= 0 ||
        !Number.isSafeInteger(range.offset + range.length)))) {
        throw Error('This playlist contains an unsupported HLS resource.');
      }
      if (key && (key.method !== 'AES-128' || !/^https?:/.test(key.url) ||
        (!key.iv && (!Number.isSafeInteger(sequence) || sequence < 0)))) {
        throw Error('This playlist uses unsupported HLS encryption.');
      }
    }

    const fingerprint = await resumeDigest(new Blob([JSON.stringify(resources)]));
    if (state && state.fingerprint !== fingerprint) {
      throw Error('The saved HLS playlist has changed. The partial file was preserved.');
    }
    if (!state) {
      await save({playlist, fingerprint, index: 0, offset: 0, modified: file.lastModified, lastStart: 0,
        lastHash: await resumeDigest(new Blob()), pending: null});
    }

    onProgress(state.index, resources.length);
    let cachedKey;
    let cryptoKey;
    for (let index = state.index; index < resources.length; index++) {
      const resource = resources[index];
      let blob = await fetchHLSResource(resource);
      if (resource.key) {
        const {key, sequence} = resource;
        if (key.url !== cachedKey) {
          const bytes = await fetchHLSResource(key).then(blob => blob.arrayBuffer());
          cryptoKey = await crypto.subtle.importKey('raw', bytes, 'AES-CBC', false, ['decrypt']);
          cachedKey = key.url;
        }
        const iv = new Uint8Array(16);
        const view = new DataView(iv.buffer);
        if (key.iv) {
          key.iv.forEach((word, index) => view.setUint32(index * 4, word));
        }
        else {
          view.setBigUint64(8, BigInt(sequence));
        }
        blob = new Blob([await crypto.subtle.decrypt({name: 'AES-CBC', iv}, cryptoKey, await blob.arrayBuffer())]);
      }
      const pending = {
        index: index + 1,
        offset: state.offset + blob.size,
        lastStart: state.offset,
        lastHash: await resumeDigest(blob)
      };
      // Record the intended write first so an interruption after close can be recovered.
      await save({pending});
      const writer = await handle.createWritable({keepExistingData: state.offset > 0, mode: 'exclusive'});
      try {
        await writer.write({type: 'write', position: state.offset, data: blob});
        await writer.close();
      }
      catch (e) {
        await writer.abort().catch(() => {});
        throw e;
      }
      file = await handle.getFile();
      await save({...pending, modified: file.lastModified, pending: null});
      onProgress(state.index, resources.length);
    }
    await chrome.storage.local.remove(key);
  });
};
