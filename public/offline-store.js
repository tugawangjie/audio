export const mediaCache = 'audio-downloads-v1';
const databaseName = 'personal-audio';
let database;

function openDatabase() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => {
      for (const name of ['downloads', 'cleanup', 'catalog', 'playlists']) {
        request.result.createObjectStore(name);
      }
    };
    request.onsuccess = () => {
      request.result.onversionchange = () => {
        request.result.close();
        database = undefined;
      };
      resolve(request.result);
    };
    request.onerror = () => {
      database = undefined;
      reject(request.error);
    };
  });
  return database;
}

export async function transact(names, mode, operation) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(names, mode);
    const stores = Object.fromEntries(names.map(name => [name, transaction.objectStore(name)]));
    const result = operation(stores);
    transaction.oncomplete = () => resolve(result?.result);
    transaction.onabort = () => reject(transaction.error);
  });
}

export function read(store, key) {
  return transact([store], 'readonly', stores => stores[store].get(key));
}

export function readAll(store) {
  return transact([store], 'readonly', stores => stores[store].getAll());
}

export function exclusiveMedia(operation) {
  return navigator.locks.request('personal-audio-media', operation);
}

export async function markUnavailable(record) {
  await transact(['downloads', 'cleanup'], 'readwrite', ({ downloads, cleanup }) => {
    const request = downloads.get(record.songId);
    request.onsuccess = () => {
      if (request.result?.url === record.url) downloads.delete(record.songId);
      cleanup.put(record.url, record.url);
    };
  });
}

export async function cleanupMedia(cache, url) {
  await cache.delete(url);
  await transact(['cleanup'], 'readwrite', ({ cleanup }) => cleanup.delete(url));
}

export async function verifiedBody(response, record) {
  if (response?.status !== 200) return null;
  const blob = await response.blob().catch(() => null);
  return blob?.size > 0 && blob.size === record.bytes ? blob : null;
}
