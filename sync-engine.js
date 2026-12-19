const STORAGE_KEY = "libreria_digitale_state_v1";

export function normalizeText(str = "") {
  return String(str)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildNormKey(author, title) {
  return `${normalizeText(author)}::${normalizeText(title)}`;
}

export function createDefaultState() {
  return {
    books: [],
    syncQueue: [],
    lastSyncedAt: null
  };
}

export function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return createDefaultState();
    const parsed = JSON.parse(raw);
    return {
      books: Array.isArray(parsed.books) ? parsed.books : [],
      syncQueue: Array.isArray(parsed.syncQueue) ? parsed.syncQueue : [],
      lastSyncedAt: parsed.lastSyncedAt || null
    };
  } catch {
    return createDefaultState();
  }
}

export function saveState(state) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

export function findDuplicateBook(state, author, title, ignoreId = null) {
  const key = buildNormKey(author, title);
  return (
    state.books.find(
      (b) => !b.deleted_at && b.id !== ignoreId && buildNormKey(b.author, b.title) === key
    ) || null
  );
}

function enqueueOp(state, book, type) {
  const now = new Date().toISOString();
  const existingIdx = state.syncQueue.findIndex((op) => op.book_id === book.id);

  const op = {
    op_id: crypto.randomUUID ? crypto.randomUUID() : `op-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    book_id: book.id,
    type, // "UPSERT" | "DELETE"
    payload: {
      id: book.id,
      author: book.author,
      title: book.title,
      is_read: Boolean(book.is_read),
      updated_at: book.updated_at,
      deleted_at: book.deleted_at || null
    },
    client_ts: now,
    attempts: 0,
    status: "pending"
  };

  if (existingIdx >= 0) {
    // Coalescing: se era un UPSERT locale e ora viene eliminato, mantieni DELETE
    const prev = state.syncQueue[existingIdx];
    if (prev.type === "UPSERT" && type === "DELETE" && !book.synced_once) {
      state.syncQueue.splice(existingIdx, 1);
      return;
    }
    state.syncQueue[existingIdx] = op;
  } else {
    state.syncQueue.push(op);
  }
}

export function addBookSafe(state, { author, title, is_read = false }, { allowDuplicate = false } = {}) {
  const cleanAuthor = author.trim();
  const cleanTitle = title.trim();
  if (!cleanAuthor || !cleanTitle) {
    return { ok: false, reason: "EMPTY_FIELDS" };
  }

  const duplicate = findDuplicateBook(state, cleanAuthor, cleanTitle);
  if (duplicate && !allowDuplicate) {
    return { ok: false, reason: "DUPLICATE", duplicate };
  }

  const now = new Date().toISOString();
  const book = {
    id: crypto.randomUUID ? crypto.randomUUID() : `book-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    author: cleanAuthor,
    title: cleanTitle,
    is_read: Boolean(is_read),
    updated_at: now,
    deleted_at: null,
    synced_once: false
  };

  state.books.unshift(book);
  enqueueOp(state, book, "UPSERT");
  saveState(state);
  return { ok: true, book };
}

export function toggleReadBook(state, bookId) {
  const book = state.books.find((b) => b.id === bookId && !b.deleted_at);
  if (!book) return null;
  book.is_read = !book.is_read;
  book.updated_at = new Date().toISOString();
  enqueueOp(state, book, "UPSERT");
  saveState(state);
  return book;
}

export function softDeleteBook(state, bookId) {
  const book = state.books.find((b) => b.id === bookId);
  if (!book) return null;
  const now = new Date().toISOString();
  book.deleted_at = now;
  book.updated_at = now;
  enqueueOp(state, book, "DELETE");
  saveState(state);
  return book;
}

export function replaceAllTextSafe(state, findStr, replaceStr, scope = "both") {
  if (!findStr) return { updated: 0, conflicts: [] };
  const now = new Date().toISOString();
  const conflicts = [];
  let updated = 0;

  for (const book of state.books) {
    if (book.deleted_at) continue;
    let nextAuthor = book.author;
    let nextTitle = book.title;

    if (scope === "author" || scope === "both") {
      nextAuthor = nextAuthor.split(findStr).join(replaceStr);
    }
    if (scope === "title" || scope === "both") {
      nextTitle = nextTitle.split(findStr).join(replaceStr);
    }

    if (nextAuthor === book.author && nextTitle === book.title) continue;

    const dup = findDuplicateBook(state, nextAuthor, nextTitle, book.id);
    if (dup) {
      conflicts.push({ bookId: book.id, conflictWith: dup.id, nextAuthor, nextTitle });
      continue;
    }

    book.author = nextAuthor.trim();
    book.title = nextTitle.trim();
    book.updated_at = now;
    enqueueOp(state, book, "UPSERT");
    updated++;
  }

  saveState(state);
  return { updated, conflicts };
}

export function mergeRemoteBooks(state, remoteBooks) {
  const byId = new Map(state.books.map((b) => [b.id, b]));

  for (const remote of remoteBooks) {
    const local = byId.get(remote.id);
    if (!local) {
      byId.set(remote.id, { ...remote, synced_once: true });
      continue;
    }

    const localTime = Date.parse(local.updated_at || 0);
    const remoteTime = Date.parse(remote.updated_at || 0);

    // Se ci sono operazioni pendenti locali per questo ID, vince la più recente
    const hasPending = state.syncQueue.some((op) => op.book_id === remote.id && op.status === "pending");
    if (!hasPending || remoteTime > localTime) {
      byId.set(remote.id, {
        ...local,
        ...remote,
        is_read: remote.deleted_at ? local.is_read : Boolean(remote.is_read),
        synced_once: true
      });
    }
  }

  // Deduplica per norm_key tra libri attivi
  const activeByKey = new Map();
  const merged = Array.from(byId.values());

  for (const book of merged) {
    if (book.deleted_at) continue;
    const key = buildNormKey(book.author, book.title);
    const existing = activeByKey.get(key);
    if (!existing) {
      activeByKey.set(key, book);
    } else {
      const keepExisting = Date.parse(existing.updated_at || 0) <= Date.parse(book.updated_at || 0);
      const keeper = keepExisting ? existing : book;
      const dupe = keepExisting ? book : existing;
      keeper.is_read = Boolean(keeper.is_read || dupe.is_read);
      dupe.deleted_at = new Date().toISOString();
      dupe.updated_at = dupe.deleted_at;
      enqueueOp(state, dupe, "DELETE");
    }
  }

  state.books = merged;
  state.lastSyncedAt = new Date().toISOString();
  saveState(state);
  return state;
}