import { saveState, mergeRemoteBooks } from "./sync-engine.js";

export const SUPABASE_URL = "https://auceumgniypfzxujhtss.supabase.co";
export const SUPABASE_REST_URL = `${SUPABASE_URL}/rest/v1`;
export const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_9huUVLz-eaFgsdQG9of3UA_OW_PAsFu";

const SESSION_STORAGE_KEY = "libreria_supabase_session_v1";

export function loadSession() {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveSession(session) {
  if (!session) {
    localStorage.removeItem(SESSION_STORAGE_KEY);
    return;
  }
  localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
}

export async function signInWithEmailPassword(email, password) {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: SUPABASE_PUBLISHABLE_KEY
    },
    body: JSON.stringify({ email, password })
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error_description || data.msg || "Accesso non riuscito");
  }

  const session = {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: data.expires_at,
    user: data.user
  };
  saveSession(session);
  return session;
}

export async function refreshSessionIfNeeded() {
  const session = loadSession();
  if (!session?.refresh_token) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  if (session.expires_at && session.expires_at - nowSec > 60) {
    return session;
  }

  const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: SUPABASE_PUBLISHABLE_KEY
    },
    body: JSON.stringify({ refresh_token: session.refresh_token })
  });

  if (!res.ok) return null;
  const data = await res.json().catch(() => ({}));
  const nextSession = {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: data.expires_at,
    user: data.user || session.user
  };
  saveSession(nextSession);
  return nextSession;
}

export function signOut() {
  saveSession(null);
}

function buildAuthHeaders(accessToken, extra = {}) {
  return {
    apikey: SUPABASE_PUBLISHABLE_KEY,
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    ...extra
  };
}

export async function flushSyncQueue(state, { maxAttempts = 5 } = {}) {
  if (!navigator.onLine) {
    return { ok: false, reason: "OFFLINE", pushed: 0, conflicts: [] };
  }

  const session = await refreshSessionIfNeeded();
  if (!session?.access_token) {
    return { ok: false, reason: "AUTH_REQUIRED", pushed: 0, conflicts: [] };
  }

  const pending = state.syncQueue.filter((op) => op.status === "pending");
  let pushed = 0;
  const conflicts = [];
  const remainingQueue = [];

  for (const op of state.syncQueue) {
    if (op.status !== "pending") {
      remainingQueue.push(op);
      continue;
    }

    const row = {
      id: op.payload.id,
      user_id: session.user?.id,
      author: op.payload.author,
      author_first: op.payload.author_first,
      author_last: op.payload.author_last,
      title: op.payload.title,
      genre: op.payload.genre,
      year: op.payload.year,
      is_read: Boolean(op.payload.is_read),
      updated_at: op.payload.updated_at,
      deleted_at: op.type === "DELETE" ? (op.payload.deleted_at || new Date().toISOString()) : null
    };

    try {
      const res = await fetch(`${SUPABASE_REST_URL}/books?on_conflict=id`, {
        method: "POST",
        headers: buildAuthHeaders(session.access_token, {
          Prefer: "resolution=merge-duplicates,return=representation"
        }),
        body: JSON.stringify(row)
      });

      if (res.status === 401 || res.status === 403) {
        remainingQueue.push({ ...op, status: "auth_error" });
        saveState({ ...state, syncQueue: remainingQueue });
        return { ok: false, reason: "SESSION_EXPIRED", pushed, conflicts };
      }

      if (res.status === 409) {
        // Conflitto su indice unico norm_key (es. duplicato attivo lato server)
        conflicts.push({ op_id: op.op_id, book_id: op.book_id, status: 409 });
        remainingQueue.push({ ...op, status: "conflict" });
        continue;
      }

      if (!res.ok) {
        const attempts = (op.attempts || 0) + 1;
        remainingQueue.push({
          ...op,
          attempts,
          status: attempts >= maxAttempts ? "failed" : "pending"
        });
        continue;
      }

      const [saved] = await res.json().catch(() => [null]);
      const localBook = state.books.find((b) => b.id === op.book_id);
      if (localBook && saved?.updated_at) {
        localBook.updated_at = saved.updated_at;
        localBook.synced_once = true;
      }
      pushed++;
    } catch {
      const attempts = (op.attempts || 0) + 1;
      remainingQueue.push({
        ...op,
        attempts,
        status: attempts >= maxAttempts ? "failed" : "pending"
      });
    }
  }

  state.syncQueue = remainingQueue;
  saveState(state);
  return { ok: conflicts.length === 0, reason: "OK", pushed, conflicts };
}

export async function pullRemoteBooks(state) {
  if (!navigator.onLine) {
    return { ok: false, reason: "OFFLINE" };
  }

  const session = await refreshSessionIfNeeded();
  if (!session?.access_token) {
    return { ok: false, reason: "AUTH_REQUIRED" };
  }

  const query = state.lastSyncedAt
    ? `books?updated_at=gt.${encodeURIComponent(state.lastSyncedAt)}&order=updated_at.asc`
    : "books?order=updated_at.asc";

  const res = await fetch(`${SUPABASE_REST_URL}/${query}`, {
    method: "GET",
    headers: buildAuthHeaders(session.access_token)
  });

  if (res.status === 401 || res.status === 403) {
    return { ok: false, reason: "SESSION_EXPIRED" };
  }
  if (!res.ok) {
    return { ok: false, reason: `HTTP_${res.status}` };
  }

  const remoteBooks = await res.json();
  mergeRemoteBooks(state, Array.isArray(remoteBooks) ? remoteBooks : []);
  return { ok: true, count: Array.isArray(remoteBooks) ? remoteBooks.length : 0 };
}

export async function syncNow(state) {
  const pushResult = await flushSyncQueue(state);
  if (pushResult.reason === "AUTH_REQUIRED" || pushResult.reason === "SESSION_EXPIRED") {
    return { ok: false, pushResult, pullResult: null };
  }
  const pullResult = await pullRemoteBooks(state);
  return {
    ok: Boolean(pushResult.ok && pullResult.ok),
    pushResult,
    pullResult
  };
  const row = {
    id: op.payload.id,
    user_id: session.user?.id,
    author: op.payload.author || "",
    author_first: op.payload.author_first || "",
    author_last: op.payload.author_last || "",
    title: op.payload.title || "",
    genre: op.payload.genre || "",
    year: op.payload.year ?? null,
    notes: op.payload.notes || "",
    is_read: Boolean(op.payload.is_read),
    updated_at: op.payload.updated_at,
    deleted_at: op.type === "DELETE" ? (op.payload.deleted_at || new Date().toISOString()) : null
  };
}