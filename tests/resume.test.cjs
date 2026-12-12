const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function fixture(hls) {
  const storage = {};
  const handles = new Map();
  let bytes = new File([], 'video.ts');
  const handle = {
    name: bytes.name,
    getFile: async () => bytes,
    queryPermission: async () => 'granted',
    createWritable: async () => ({
      write: async ({position, data}) => {
        assert.equal(position, bytes.size);
        bytes = new File([bytes, data], handle.name);
      },
      close: async () => {}
    })
  };
  const div = {entry: {url: 'https://example.org/media'}, resumeKey: 'checkpoint:test', resumeHLS: hls};
  const context = vm.createContext({
    Blob, crypto, URL, Response, console,
    navigator: {locks: {request: (name, opts, cb) => cb(true)}},
    chrome: {storage: {local: {
      get: async key => ({[key]: storage[key]}),
      set: async values => Object.assign(storage, values),
      remove: async key => delete storage[key]
    }}},
    parse: (url, file, href, codec, next) => next(['a', 'b'].map(uri => ({uri, base: url})),
      file, codec, {mediaSequence: 0, endList: true}, url),
    indexedDB: {
      open() {
        const open = {result: {
          close() {},
          transaction() {
            const tx = {objectStore: () => ({
              put: (value, key) => handles.set(key, value),
              get: key => ({result: handles.get(key)}),
              delete: key => handles.delete(key)
            })};
            queueMicrotask(() => tx.oncomplete());
            return tx;
          }
        }};
        queueMicrotask(() => open.onsuccess());
        return open;
      }
    }
  });
  for (const name of ['resume.js', 'checkpoints.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../v3/data/job', name), 'utf8'), context);
  }
  const api = vm.runInContext(`({
    runResumable, resumeFile, withCheckpoint, resumeDigest
  })`, context);
  return {api, context, handle, div, storage, handles, setFile: file => bytes = file};
}

test('HLS resumes at the next resource and verifies the file before fetching', async () => {
  const {api, context, handle, div, storage, handles, setFile} = fixture(true);
  const requests = [];
  context.fetch = async url => {
    requests.push(url.slice(-1));
    return new Response(url.slice(-1), {status: requests.length === 2 ? 503 : 200});
  };
  await assert.rejects(api.runResumable(div, null, handle, () => {}), /503/);
  const saved = storage[div.resumeKey];
  assert.equal(saved.index / saved.total, 0.5);
  assert.equal(await api.resumeFile(div, saved), handle);
  const partial = await handle.getFile();
  setFile(new File(['x'], handle.name, {lastModified: partial.lastModified}));
  await assert.rejects(api.runResumable(div, saved, handle, () => {}), /does not match/);
  setFile(partial);
  await api.runResumable(div, saved, handle, () => {});
  assert.deepEqual(requests, ['a', 'b', 'b']);
  assert.equal(await (await handle.getFile()).text(), 'ab');
  assert.equal(storage[div.resumeKey], undefined);
  assert.equal(handles.size, 0);
  await assert.rejects(api.runResumable(div, saved, handle, () => {}), /progress changed/);
});

test('permission denial falls back to an existing file and Forget preserves its bytes', async () => {
  const {api, context, handle, div, storage, setFile, handles} = fixture(false);
  setFile(new File(['partial'], handle.name));
  const saved = storage[div.resumeKey] = {id: 'test', name: handle.name};
  handles.set(saved.id, {queryPermission: async () => 'prompt', requestPermission: async () => 'denied'});
  context.self = {
    prompt: async () => {},
    showDirectoryPicker: async () => ({
      getFileHandle: (name, options) => {
        assert.equal(name, handle.name);
        assert.equal(options.create, false);
        return handle;
      }
    })
  };
  assert.equal(await api.resumeFile(div, saved), handle);
  await api.withCheckpoint(div, saved);
  assert.equal(handles.size, 0);
  assert.equal(storage[div.resumeKey], undefined);
  assert.equal(await (await handle.getFile()).text(), 'partial');
});

test('direct download migrates legacy progress and requests only the missing bytes', async () => {
  const {api, context, handle, div, storage, setFile} = fixture(false);
  const file = new File(['abc'], handle.name);
  setFile(file);
  const source = div.entry.url;
  const key = 'resume:' + await api.resumeDigest(new Blob([JSON.stringify([source, handle.name])]));
  storage[key] = {offset: 3, total: 5, lastStart: 0, lastHash: await api.resumeDigest(file),
    modified: file.lastModified, source, etag: '"v1"'};
  context.fetch = async (url, {headers}) => {
    assert.equal(headers.Range, 'bytes=3-4');
    assert.equal(headers['If-Match'], '"v1"');
    const response = new Response('de', {status: 206, headers: {'Content-Range': 'bytes 3-4/5', ETag: '"v1"'}});
    Object.defineProperty(response, 'url', {value: source});
    return response;
  };
  await api.runResumable(div, null, handle, () => {});
  assert.equal(await (await handle.getFile()).text(), 'abcde');
  assert.deepEqual(storage, {});
});

test('a committed write interrupted before checkpoint update is recovered without another request', async () => {
  const {api, context, handle, div, storage, setFile} = fixture(false);
  const saved = storage[div.resumeKey] = {
    name: handle.name, id: 'interrupted', offset: 3, total: 5,
    lastStart: 0, lastHash: await api.resumeDigest(new Blob(['abc'])),
    pending: {end: 5, hash: await api.resumeDigest(new Blob(['de']))}
  };
  setFile(new File(['abcde'], handle.name));
  context.fetch = () => assert.fail('Already complete');
  await api.runResumable(div, saved, handle, () => {});
  assert.equal(storage[div.resumeKey], undefined);
  assert.equal(await (await handle.getFile()).text(), 'abcde');
});
