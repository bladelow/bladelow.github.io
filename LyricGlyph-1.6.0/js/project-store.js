const DB_NAME = "lyricglyph-studio";
const DB_VERSION = 1;
const STORE = "projects";

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Project storage request failed."));
  });
}

export function openProjectDB(indexedDBImpl = globalThis.indexedDB) {
  if (!indexedDBImpl) return Promise.reject(new Error("IndexedDB is unavailable in this browser."));
  return new Promise((resolve, reject) => {
    const req = indexedDBImpl.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("Could not open project storage."));
  });
}

export async function saveProject(project, indexedDBImpl) {
  const db = await openProjectDB(indexedDBImpl);
  try {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(project);
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error); });
    return project;
  } finally { db.close(); }
}

export async function getProject(id, indexedDBImpl) {
  const db = await openProjectDB(indexedDBImpl);
  try { return await requestResult(db.transaction(STORE, "readonly").objectStore(STORE).get(id)); }
  finally { db.close(); }
}

export async function listProjects(indexedDBImpl) {
  const db = await openProjectDB(indexedDBImpl);
  try { return await requestResult(db.transaction(STORE, "readonly").objectStore(STORE).getAll()); }
  finally { db.close(); }
}

export function createProjectId(cryptoImpl = globalThis.crypto) {
  return cryptoImpl?.randomUUID ? cryptoImpl.randomUUID() : `project-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export function makeProject({ id = createProjectId(), songs = [], identity = null } = {}) {
  return { id, name: "LyricGlyph Project", createdAt: Date.now(), updatedAt: Date.now(), songs, identity };
}

export function removeSongFromProject(project, songId) {
  return { ...project, songs: project.songs.filter((song) => song.id !== songId) };
}
