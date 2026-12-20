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

export function findDuplicateBook(state, author, title, ignoreId = null, extra = {}) {
  const candidateAuthor = resolveAuthor({author, ...extra});
  const key = buildNormKey(candidateAuthor, title);
  return (
    state.books.find(
      (b) => !b.deleted_at && b.id !== ignoreId && getBookNormKey(b) === key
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
      author: book.author || "",
      author_first: book.author_first || "",
      author_last: book.author_last || "",
      title: book.title || "",
      genre: book.genre || "",
      year: book.year ?? null,
      notes: book.notes || "",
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

export function addBookSafe(
  state, 
  { author, author_first = "", author_last = "", title, genre = "", year = null, notes = "", is_read = false },
  { allowDuplicate = false } = {}
){
  const cleanAuthor = String(author || "").trim() || [author_first, author_last].map((s) => String(s || "").trim()).filter(Boolean).join(" ");
  const cleanTitle = String(title || "").trim();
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
    author_first: String(author_first || "").trim(),
    author_last: String(author_last || "").trim(),
    title: cleanTitle,
    genre: String(genre || "").trim(),
    year: year === "" || year === undefined ? null : year,
    notes: String(notes || "").trim(),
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
    let nextAuthor = String(book.author || "");
    let nextFirst = String(book.author_first || "");
    let nextLast = String(book.author_last || "");
    let nextTitle = String(book.title || "");
    let nextGenre = String(book.genre || "");
    let nextNotes = String(book.notes || "");

    if (scope === "author" || scope === "both") {
      nextAuthor = nextAuthor.split(findStr).join(replaceStr);
      nextFirst = nextFirst.split(findStr).join(replaceStr);
      nextLast = nextLast.split(findStr).join(replaceStr);
      nextAuthor = resolveAuthor({
        author: nextAuthor,
        author_first: nextFirst,
        author_last: nextLast
      });
    }
    if (scope === "title" || scope === "both") {
      nextTitle = nextTitle.split(findStr).join(replaceStr);
    }
    if (scope === "notes") {
      nextNotes = nextNotes.split(findStr).join(replaceStr);
    }
    if (scope === "genre") {
      nextGenre = nextGenre.split(findStr).join(replaceStr);
    }

    if (
      nextAuthor === (book.author || "") &&
      nextFirst === (book.author_first || "") &&
      nextLast === (book.author_last || "") &&
      nextTitle === (book.title || "") &&
      nextGenre === (book.genre || "") &&
      nextNotes === (book.notes || "")
    ) continue;

    const dup = findDuplicateBook(state, nextAuthor, nextTitle, book.id);
    if (dup) {
      conflicts.push({ bookId: book.id, conflictWith: dup.id, nextAuthor, nextTitle });
      continue;
    }

    book.author = nextAuthor.trim();
    book.author_first = nextFirst.trim();
    book.author_last = nextLast.trim();
    book.title = nextTitle.trim();
    book.genre = nextGenre.trim();
    book.notes = nextNotes.trim();
    book.updated_at = now;
    enqueueOp(state, book, "UPSERT");
    updated++;
  }

  saveState(state);
  return { updated, conflicts };
}

export function resolveAuthor(bookLike) {
  const first = String(bookLike?.author_first || "").trim();
  const last = String(bookLike?.author_last || "").trim();
  if (first || last) return [first, last].filter(Boolean).join(" ");
  return String(bookLike?.author || "").trim();
}

export function getBookNormKey(bookLike) {
  return buildNormKey(resolveAuthor(bookLike), bookLike?.title || "");
}

function normalizeMergedBook(local, remote) {
  const merged = { ...local, ...remote };
  const authorFirst = remote.author_first ?? local.author_first ?? "";
  const authorLast = remote.author_last ?? local.author_last ?? "";
  const author = resolveAuthor({
    author: remote.author ?? local.author ?? "",
    author_first: authorFirst,
    author_last: authorLast
  });

  return {
    ...merged,
    author,
    author_first: String(authorFirst).trim(),
    author_last: String(authorLast).trim(),
    title: String(remote.title ?? local.title ?? "").trim(),
    genre: String(remote.genre ?? local.genre ?? "").trim(),
    year: remote.year ?? local.year ?? null,
    notes: String(remote.notes ?? local.notes ?? "").trim(),
    is_read: remote.deleted_at ? Boolean(local.is_read) : Boolean(remote.is_read),
    synced_once: true
  };
}

export function mergeRemoteBooks(state, remoteBooks) {
  const byId = new Map(state.books.map((b) => [b.id, b]));

  for (const remote of remoteBooks) {
    const local = byId.get(remote.id);
    if (!local) {
      byId.set(remote.id, normalizeMergedBook({}, remote));
      continue;
    }

    const localTime = Date.parse(local.updated_at || 0);
    const remoteTime = Date.parse(remote.updated_at || 0);

    // Se ci sono operazioni pendenti locali per questo ID, vince la più recente
    const hasPending = state.syncQueue.some((op) => op.book_id === remote.id && op.status === "pending");
    if (!hasPending || remoteTime > localTime) {
      byId.set(remote.id, normalizeMergedBook(local, remote));
    }
  }

  
  // Deduplica per norm_key tra libri attivi
  const activeByKey = new Map();
  const merged = Array.from(byId.values());

  for (const book of merged) {
    if (book.deleted_at) continue;
    const key = getBookNormKey(book);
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