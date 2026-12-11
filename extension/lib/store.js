// IndexedDB storage shared by the service worker, the offscreen page and the settings page.
//   blobs     screenshots and replay clips, keyed "<id>:shot" / "<id>:clip"
//   captures  a capture whose overlay is still open (you haven't pressed Enter yet)
//   bugs      bugs you've submitted: waiting, failed or filed
const DB_NAME = 'quick-bug';
const DB_VERSION = 1;
let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs');
        if (!db.objectStoreNames.contains('captures')) db.createObjectStore('captures', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('bugs')) db.createObjectStore('bugs', { keyPath: 'id' });
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onclose = () => { dbPromise = null; };
        db.onversionchange = () => { db.close(); dbPromise = null; };
        resolve(db);
      };
      request.onerror = () => { dbPromise = null; reject(request.error); };
    });
  }
  return dbPromise;
}

async function run(storeName, mode, action) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const request = action(tx.objectStore(storeName));
    tx.oncomplete = () => resolve(request?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export const store = {
  get: (name, key) => run(name, 'readonly', (s) => s.get(key)),
  getAll: (name) => run(name, 'readonly', (s) => s.getAll()),
  put: (name, value, key) => run(name, 'readwrite', (s) => (key === undefined ? s.put(value) : s.put(value, key))),
  delete: (name, key) => run(name, 'readwrite', (s) => s.delete(key)),
};
