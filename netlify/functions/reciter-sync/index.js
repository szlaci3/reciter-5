import { createHash } from "node:crypto";
import { neon } from "@neondatabase/serverless";
import * as netlifyIdentity from "@netlify/identity";
import { suggestCategory, validateSuggestionInput } from "../../lib/category-suggestion.mjs";

export const config = {
  path: ["/api/reciter/session", "/api/reciter/documents", "/api/reciter/categories", "/api/reciter/category-suggestion"],
};

const SESSION_PATH = "/api/reciter/session";
const DOCUMENTS_PATH = "/api/reciter/documents";
const CATEGORIES_PATH = "/api/reciter/categories";
const MAX_CATEGORY_NAME_LENGTH = 100;
const MAX_CATEGORIES_BATCH = 200;
const MAX_ASSIGNMENTS_BATCH = 500;

const LIST_CATEGORIES_SQL = `
  SELECT category_id, name, parent_id, deleted, revision
  FROM reciter_sync_categories
  WHERE account_id = $1
  ORDER BY parent_id NULLS FIRST, lower(name) ASC, category_id ASC
`;

const LIST_ASSIGNMENTS_SQL = `
  SELECT document_id, category_id, revision
  FROM reciter_sync_category_assignments
  WHERE account_id = $1
  ORDER BY document_id ASC
`;

const GET_CATEGORY_SQL = `
  SELECT category_id, name, parent_id, deleted, revision
  FROM reciter_sync_categories
  WHERE account_id = $1 AND category_id = $2
  LIMIT 1
`;

const FIND_DUPLICATE_CATEGORY_SQL = `
  SELECT category_id
  FROM reciter_sync_categories
  WHERE account_id = $1
    AND COALESCE(parent_id, '') = COALESCE($2, '')
    AND lower(btrim(name)) = lower(btrim($3))
    AND deleted = FALSE
    AND category_id <> $4
  LIMIT 1
`;

const INSERT_CATEGORY_SQL = `
  INSERT INTO reciter_sync_categories (
    account_id, category_id, name, parent_id, deleted, revision, mutation_id, updated_at
  )
  VALUES ($1, $2, $3, $4, FALSE, 1, $5, NOW())
  RETURNING category_id, name, parent_id, deleted, revision
`;

const UPDATE_CATEGORY_SQL = `
  UPDATE reciter_sync_categories
  SET name = $3,
      deleted = FALSE,
      revision = revision + 1,
      mutation_id = $4,
      updated_at = NOW()
  WHERE account_id = $1 AND category_id = $2
  RETURNING category_id, name, parent_id, deleted, revision
`;

const COUNT_CATEGORY_CHILDREN_SQL = `
  SELECT category_id
  FROM reciter_sync_categories
  WHERE account_id = $1 AND parent_id = $2 AND deleted = FALSE
  LIMIT 1
`;

const COUNT_CATEGORY_ASSIGNMENTS_SQL = `
  SELECT document_id
  FROM reciter_sync_category_assignments
  WHERE account_id = $1 AND category_id = $2
  LIMIT 1
`;

const DELETE_CATEGORY_SQL = `
  UPDATE reciter_sync_categories
  SET deleted = TRUE,
      revision = revision + 1,
      mutation_id = $3,
      updated_at = NOW()
  WHERE account_id = $1 AND category_id = $2 AND deleted = FALSE
  RETURNING category_id, name, parent_id, deleted, revision
`;

const UPSERT_ASSIGNMENT_SQL = `
  INSERT INTO reciter_sync_category_assignments (
    account_id, document_id, category_id, revision, mutation_id, updated_at
  )
  VALUES ($1, $2, $3, 1, $4, NOW())
  ON CONFLICT (account_id, document_id) DO UPDATE
  SET category_id = EXCLUDED.category_id,
      revision = reciter_sync_category_assignments.revision + 1,
      mutation_id = EXCLUDED.mutation_id,
      updated_at = NOW()
  RETURNING document_id, category_id, revision
`;

const MAX_SESSION_BYTES = 16 * 1024;
const MAX_DOCUMENT_BYTES = 512 * 1024;

const DOCUMENT_ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
const MAX_TITLE_LENGTH = 200;
const MAX_TEXT_LENGTH = 100000;
const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 60;
const MAX_MUTATION_ID_LENGTH = 128;
const MAX_EMAIL_LENGTH = 254;
const MAX_PASSWORD_LENGTH = 1024;
const MAX_CONFIRMATION_TOKEN_LENGTH = 4096;

const BASE_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  vary: "Origin, Cookie",
};

const LIST_DOCUMENTS_SQL = `
  SELECT DISTINCT ON (document_id)
    document_id,
    title,
    revision
  FROM reciter_sync_documents
  WHERE account_id = $1
  ORDER BY document_id ASC, revision DESC
`;

const GET_DOCUMENT_SQL = `
  SELECT document_id, title, body, tags, links, revision
  FROM reciter_sync_documents
  WHERE account_id = $1 AND document_id = $2
  ORDER BY revision DESC
  LIMIT 1
`;

const INSERT_DOCUMENT_REVISION_SQL = `
  INSERT INTO reciter_sync_documents (
    account_id,
    document_id,
    revision,
    title,
    body,
    tags,
    links,
    mutation_id,
    input_fingerprint
  )
  SELECT
    $1,
    $2,
    $6::bigint + 1,
    $3,
    $4,
    $5::jsonb,
    COALESCE($9::jsonb, (
      SELECT links FROM reciter_sync_documents
      WHERE account_id = $1 AND document_id = $2 AND revision = $6::bigint
    ), '[]'::jsonb),
    $7,
    $8
  WHERE COALESCE((
    SELECT MAX(revision)
    FROM reciter_sync_documents
    WHERE account_id = $1 AND document_id = $2
  ), 0) = $6::bigint
  ON CONFLICT DO NOTHING
  RETURNING document_id, title, body, tags, links, revision, mutation_id, input_fingerprint
`;

const SELECT_MUTATION_RECEIPT_SQL = `
  SELECT document_id, title, body, tags, links, revision, mutation_id, input_fingerprint
  FROM reciter_sync_documents
  WHERE account_id = $1 AND mutation_id = $2
  LIMIT 1
`;

class HttpError extends Error {
  constructor(status, message, extraHeaders = null) {
    super(message);
    this.status = status;
    this.extraHeaders = extraHeaders;
  }
}

async function confirmNetlifyEmail(token) {
  const identityUrl = netlifyIdentity.getIdentityConfig()?.url;
  if (!identityUrl) {
    throw new HttpError(503, "Authentication service unavailable.");
  }

  let response;
  try {
    response = await fetch(`${identityUrl.replace(/\/$/, "")}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "signup", token }),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new HttpError(503, "Authentication service unavailable.");
  }

  // Confirmation is followed by a separate login using Netlify's session API.
  await response.body?.cancel().catch(() => {});
  if (response.ok) return null;
  if ([400, 401, 422].includes(response.status)) {
    throw new HttpError(400, "This confirmation link is invalid or has expired.");
  }
  throw new HttpError(503, "Authentication service unavailable.");
}

// Identity 2.0.1 uses session-only cookies and its refresh helper requires
// both cookies. Use the same Identity grants even when only nf_refresh remains.
const ACCESS_COOKIE = "nf_jwt";
const REFRESH_COOKIE = "nf_refresh";
const REFRESH_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const authUnavailable = () => new HttpError(503, "Authentication service unavailable.");

function getNetlifyCookies() {
  const cookies = globalThis.Netlify?.context?.cookies;
  if (!cookies?.get || !cookies.set || !cookies.delete) throw authUnavailable();
  return cookies;
}

function clearAuthCookies(cookies) {
  cookies.delete(ACCESS_COOKIE);
  cookies.delete(REFRESH_COOKIE);
  return null;
}

async function fetchGoTrue(path, options) {
  try {
    const base = new URL(netlifyIdentity.getIdentityConfig().url);
    if (base.protocol !== "https:") throw authUnavailable();
    const res = await fetch(base.href.replace(/\/+$/, "") + path, {
      ...options, redirect: "error", signal: AbortSignal.timeout(4000),
    });
    if ([401, 403].includes(res.status) || (path === "/token" && res.status === 400)) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    if (!res.ok) throw authUnavailable();
    const data = await res.json();
    if (!data || typeof data !== "object") throw authUnavailable();
    return data;
  } catch {
    throw authUnavailable();
  }
}

async function verifyGoTrueUser(accessToken) {
  const data = await fetchGoTrue("/user", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!data) return null;
  const user = sanitizeUser(data);
  if (!user) throw authUnavailable();
  return user;
}

async function exchangeGrant(cookies, params) {
  const data = await fetchGoTrue("/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  if (!data) return null;
  const accessToken = data.access_token;
  const refreshToken = data.refresh_token || params.refresh_token;
  if (typeof accessToken !== "string" || !accessToken.trim() ||
      typeof refreshToken !== "string" || !refreshToken.trim()) throw authUnavailable();
  const expiresIn = Number(data.expires_in);
  const maxAge = Number.isSafeInteger(expiresIn) && expiresIn > 0 ? Math.min(expiresIn, 86400) : 3600;
  const flags = { path: "/", httpOnly: true, secure: true, sameSite: "Lax" };
  const persist = () => {
    cookies.set({ ...flags, name: ACCESS_COOKIE, value: accessToken, maxAge });
    cookies.set({ ...flags, name: REFRESH_COOKIE, value: refreshToken, maxAge: REFRESH_MAX_AGE_SECONDS });
  };
  // A successful refresh may have invalidated the old refresh token. Preserve
  // the rotation even if /user is temporarily unavailable. Never infer a user.
  if (params.grant_type === "refresh_token") persist();
  const user = await verifyGoTrueUser(accessToken);
  if (user && params.grant_type === "password") persist();
  return user;
}

async function loginWithPersistentCookies(email, password) {
  return exchangeGrant(getNetlifyCookies(), { grant_type: "password", username: email, password });
}

async function restoreSession() {
  const cookies = getNetlifyCookies();
  const accessToken = cookies.get(ACCESS_COOKIE);
  if (accessToken) {
    const user = await verifyGoTrueUser(accessToken);
    if (user) return user;
  }
  const refreshToken = cookies.get(REFRESH_COOKIE);
  if (!refreshToken) return accessToken ? clearAuthCookies(cookies) : null;
  const user = await exchangeGrant(cookies, { grant_type: "refresh_token", refresh_token: refreshToken });
  return user || clearAuthCookies(cookies);
}

const defaultIdentity = {
  ...netlifyIdentity, confirmEmail: confirmNetlifyEmail,
  login: loginWithPersistentCookies, restore: restoreSession,
};

function jsonResponse(status, payload, extraHeaders = null) {
  const headers = new Headers(BASE_HEADERS);
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers.set(key, value);
    }
  }
  return new Response(JSON.stringify(payload), { status, headers });
}

function getNeonDatabase() {
  const connectionString = process.env.RECITER_DATABASE_URL?.trim();
  if (!connectionString) {
    return null;
  }
  return neon(connectionString, { fullResults: true });
}

function resolveIdentity(identity) {
  if (identity && typeof identity.getUser === "function") {
    return identity;
  }
  if (identity?.default && typeof identity.default.getUser === "function") {
    return identity.default;
  }
  return identity;
}

async function resolvePool(getDatabase) {
  if (typeof getDatabase !== "function") {
    throw new HttpError(503, "Database service unavailable.");
  }
  let db;
  try {
    db = await getDatabase();
  } catch {
    throw new HttpError(503, "Database service unavailable.");
  }
  if (db?.pool && typeof db.pool.query === "function") {
    return db.pool;
  }
  if (typeof db?.query === "function") {
    return db;
  }
  throw new HttpError(503, "Database service unavailable.");
}

function sanitizeUser(user) {
  if (!user || typeof user !== "object" || typeof user.id !== "string" || !user.id.trim()) {
    return null;
  }
  return {
    id: user.id,
    email: typeof user.email === "string" ? user.email : "",
  };
}

function hasExactSameOrigin(request) {
  const origin = request.headers.get("origin");
  if (!origin || origin === "null") {
    return false;
  }
  let requestUrl;
  let originUrl;
  try {
    requestUrl = new URL(request.url);
    originUrl = new URL(origin);
  } catch {
    return false;
  }
  return originUrl.origin === requestUrl.origin && origin === requestUrl.origin;
}

function isJsonContentType(request) {
  const contentType = request.headers.get("content-type");
  if (!contentType) {
    return false;
  }
  const mediaType = contentType.split(";", 1)[0].trim().toLowerCase();
  return mediaType === "application/json";
}

async function readBoundedJsonObject(request, maxBytes) {
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null) {
    const trimmed = declaredLength.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new HttpError(400, "Invalid Content-Length header.");
    }
    if (Number(trimmed) > maxBytes) {
      throw new HttpError(413, "Request body is too large.");
    }
  }

  if (!request.body) {
    throw new HttpError(400, "Request body is required.");
  }

  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new HttpError(413, "Request body is too large.");
        }
        chunks.push(value);
      }
    }
  } catch (err) {
    if (err instanceof HttpError) {
      throw err;
    }
    throw new HttpError(400, "Unable to read request body.");
  }

  if (totalBytes === 0) {
    throw new HttpError(400, "Request body must be valid JSON.");
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(merged);
  } catch {
    throw new HttpError(400, "Request body must be valid UTF-8.");
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "Request body must be valid JSON.");
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "Request body must be a JSON object.");
  }

  return parsed;
}

function requireWriteGuards(request) {
  if (!hasExactSameOrigin(request)) {
    throw new HttpError(403, "Cross-origin request rejected.");
  }
  if (!isJsonContentType(request)) {
    throw new HttpError(415, "Content-Type must be application/json.");
  }
}

function validateEmail(value) {
  if (typeof value !== "string") {
    throw new HttpError(400, "A valid email address is required.");
  }
  const email = value.trim();
  if (!email || email.length > MAX_EMAIL_LENGTH || !email.includes("@")) {
    throw new HttpError(400, "A valid email address is required.");
  }
  return email;
}

function validatePassword(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_PASSWORD_LENGTH) {
    throw new HttpError(400, "A valid password is required.");
  }
  return value;
}

function validateConfirmationToken(value) {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > MAX_CONFIRMATION_TOKEN_LENGTH ||
    value.trim().length < 1
  ) {
    throw new HttpError(400, "A valid confirmation token is required.");
  }
  return value.trim();
}

function validateDocumentId(value) {
  if (typeof value !== "string" || !DOCUMENT_ID_RE.test(value)) {
    throw new HttpError(400, "Invalid document id.");
  }
  return value;
}

function validateDocumentPayload(body) {
  const id = validateDocumentId(body.id);
  // Targets may be uploaded later. Never resolve them across accounts.
  const links = body.links;
  if (links !== undefined) {
    if (!Array.isArray(links) || new Set(links).size !== links.length || links.includes(id)) {
      throw new HttpError(400, "Document links must be unique and cannot include the source.");
    }
    links.forEach(validateDocumentId);
  }

  if (
    typeof body.title !== "string" ||
    body.title.length < 1 ||
    body.title.length > MAX_TITLE_LENGTH ||
    body.title.trim().length < 1
  ) {
    throw new HttpError(400, "Title must be 1 to 200 non-empty characters.");
  }

  if (typeof body.text !== "string" || body.text.length > MAX_TEXT_LENGTH) {
    throw new HttpError(400, "Text must be a string up to 100000 characters.");
  }

  if (!Array.isArray(body.tags) || body.tags.length > MAX_TAGS) {
    throw new HttpError(400, "Tags must be an array of at most 20 items.");
  }

  const tags = [];
  for (const tag of body.tags) {
    if (
      typeof tag !== "string" ||
      tag.length < 1 ||
      tag.length > MAX_TAG_LENGTH ||
      tag.trim().length < 1
    ) {
      throw new HttpError(400, "Each tag must be a non-empty string of at most 60 characters.");
    }
    tags.push(tag);
  }

  if (
    typeof body.baseRevision !== "number" ||
    !Number.isSafeInteger(body.baseRevision) ||
    body.baseRevision < 0
  ) {
    throw new HttpError(400, "baseRevision must be a non-negative safe integer.");
  }

  if (
    typeof body.mutationId !== "string" ||
    body.mutationId.length < 1 ||
    body.mutationId.length > MAX_MUTATION_ID_LENGTH ||
    body.mutationId.trim().length < 1
  ) {
    throw new HttpError(400, "mutationId must be a non-empty string.");
  }

  return {
    id,
    title: body.title,
    text: body.text,
    tags,
    links,
    baseRevision: body.baseRevision,
    mutationId: body.mutationId,
  };
}

function computeInputFingerprint({ id, title, text, tags, links, baseRevision }) {
  const canonical = JSON.stringify({ id, title, text, tags, links, baseRevision });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function normalizeTagsOutput(rawTags) {
  if (Array.isArray(rawTags)) {
    return rawTags;
  }
  if (typeof rawTags === "string") {
    try {
      const parsed = JSON.parse(rawTags);
      if (Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      return [];
    }
  }
  return [];
}

function formatDocumentRow(row) {
  return {
    id: row.document_id,
    title: row.title,
    text: row.body,
    tags: normalizeTagsOutput(row.tags),
    links: row.links ?? [],
    revision: Number(row.revision),
  };
}

async function getAuthenticatedUser(identity, request) {
  if (!identity || typeof identity.getUser !== "function") {
    throw new HttpError(503, "Authentication service unavailable.");
  }
  let rawUser;
  try {
    rawUser = await identity.getUser(request);
  } catch {
    throw new HttpError(503, "Authentication service unavailable.");
  }
  return sanitizeUser(rawUser);
}

async function verifySessionOrigin(identity, request) {
  if (!identity || typeof identity.verifyRequestOrigin !== "function") {
    throw new HttpError(503, "Authentication service unavailable.");
  }
  let allowed;
  try {
    allowed = await identity.verifyRequestOrigin(request);
  } catch {
    throw new HttpError(403, "Cross-origin request rejected.");
  }
  if (allowed === false) {
    throw new HttpError(403, "Cross-origin request rejected.");
  }
}

async function handleSession(request, identity) {
  if (request.method === "GET") {
    const user = await getAuthenticatedUser(identity, request);
    return jsonResponse(200, { user });
  }

  if (request.method === "POST") {
    requireWriteGuards(request);
    await verifySessionOrigin(identity, request);
    const body = await readBoundedJsonObject(request, MAX_SESSION_BYTES);
    const action = body.action;

    if (action === "signup") {
      const email = validateEmail(body.email);
      const password = validatePassword(body.password);
      if (typeof identity.signup !== "function") {
        throw new HttpError(503, "Authentication service unavailable.");
      }
      try {
        await identity.signup(email, password);
      } catch {
        return jsonResponse(503, { error: "Unable to process signup request." });
      }
      return jsonResponse(202, {
        message: "Check your email for a confirmation link to finish creating your account.",
      });
    }

    if (action === "login") {
      const email = validateEmail(body.email);
      const password = validatePassword(body.password);
      if (typeof identity.login !== "function") {
        throw new HttpError(503, "Authentication service unavailable.");
      }
      let result;
      try {
        result = await identity.login(email, password);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        return jsonResponse(401, { error: "Invalid email or password." });
      }
      const user = sanitizeUser(result?.user ?? result);
      if (!user) {
        return jsonResponse(401, { error: "Invalid email or password." });
      }
      return jsonResponse(200, { user });
    }

    if (action === "logout") {
      if (typeof identity.logout !== "function") {
        throw new HttpError(503, "Authentication service unavailable.");
      }
      try {
        await identity.logout(request);
      } catch {
        return jsonResponse(503, { error: "Unable to process logout request." });
      }
      return jsonResponse(200, { user: null });
    }

    if (action === "confirm") {
      const token = validateConfirmationToken(body.token);
      if (typeof identity.confirmEmail !== "function") {
        throw new HttpError(503, "Authentication service unavailable.");
      }
      let result;
      try {
        result = await identity.confirmEmail(token);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        return jsonResponse(400, {
          error: "This confirmation link is invalid or has expired.",
        });
      }
      const user = sanitizeUser(result?.user ?? result);
      return jsonResponse(200, { user });
    }

    if (action === "restore") {
      if (typeof identity.restore !== "function") {
        const user = await getAuthenticatedUser(identity, request);
        return jsonResponse(200, { user });
      }
      const result = await identity.restore(request);
      const user = sanitizeUser(result?.user ?? result);
      return jsonResponse(200, { user });
    }

    throw new HttpError(400, "Invalid session action.");
  }

  throw new HttpError(405, "Method not allowed.", { allow: "GET, POST" });
}

async function handleDocuments(request, url, identity, getDatabase) {
  if (request.method !== "GET" && request.method !== "PUT") {
    throw new HttpError(405, "Method not allowed.", { allow: "GET, PUT" });
  }

  const user = await getAuthenticatedUser(identity, request);
  if (!user) {
    throw new HttpError(401, "Authentication required.");
  }

  const accountId = user.id;
  const expectedAccountId = request.headers.get("x-reciter-account");
  if (expectedAccountId !== null && expectedAccountId !== accountId) {
    throw new HttpError(401, "Account changed. Sign in again.");
  }

  if (request.method === "GET") {
    const keys = [...url.searchParams.keys()];
    if (keys.length === 0) {
      const pool = await resolvePool(getDatabase);
      let result;
      try {
        result = await pool.query(LIST_DOCUMENTS_SQL, [accountId]);
      } catch {
        throw new HttpError(503, "Database service unavailable.");
      }
      const documents = (result?.rows ?? []).map((row) => ({
        id: row.document_id,
        title: row.title,
        revision: Number(row.revision),
      }));
      return jsonResponse(200, { documents });
    }

    if (keys.length !== 1 || keys[0] !== "id") {
      throw new HttpError(400, "Unsupported query parameter.");
    }

    const documentId = validateDocumentId(url.searchParams.get("id"));
    const pool = await resolvePool(getDatabase);
    let result;
    try {
      result = await pool.query(GET_DOCUMENT_SQL, [accountId, documentId]);
    } catch {
      throw new HttpError(503, "Database service unavailable.");
    }
    const row = result?.rows?.[0];
    if (!row) {
      throw new HttpError(404, "Document not found.");
    }
    return jsonResponse(200, { document: formatDocumentRow(row) });
  }

  requireWriteGuards(request);
  const body = await readBoundedJsonObject(request, MAX_DOCUMENT_BYTES);
  const validated = validateDocumentPayload(body);
  const fingerprint = computeInputFingerprint(validated);
  const pool = await resolvePool(getDatabase);

  let insertResult;
  try {
    insertResult = await pool.query(INSERT_DOCUMENT_REVISION_SQL, [
      accountId,
      validated.id,
      validated.title,
      validated.text,
      JSON.stringify(validated.tags),
      validated.baseRevision,
      validated.mutationId,
      fingerprint,
      validated.links === undefined ? null : JSON.stringify(validated.links),
    ]);
  } catch {
    throw new HttpError(503, "Database service unavailable.");
  }

  if (insertResult?.rows?.length > 0) {
    return jsonResponse(200, {
      document: formatDocumentRow(insertResult.rows[0]),
    });
  }

  let receiptResult;
  try {
    receiptResult = await pool.query(SELECT_MUTATION_RECEIPT_SQL, [
      accountId,
      validated.mutationId,
    ]);
  } catch {
    throw new HttpError(503, "Database service unavailable.");
  }

  const receipt = receiptResult?.rows?.[0];
  if (receipt) {
    if (receipt.input_fingerprint === fingerprint) {
      return jsonResponse(200, {
        document: formatDocumentRow(receipt),
      });
    }
    throw new HttpError(409, "Mutation ID was already used with different input.");
  }

  throw new HttpError(409, "Document revision conflict.");
}

function formatCategoryRow(row) {
  return {
    id: row.category_id,
    name: row.name,
    parentId: row.parent_id ?? null,
    deleted: Boolean(row.deleted),
    revision: Number(row.revision),
  };
}

function formatAssignmentRow(row) {
  return {
    documentId: row.document_id,
    categoryId: row.category_id ?? null,
    revision: Number(row.revision),
  };
}

function validateCategoriesPayload(body) {
  const rawCategories = body.categories === undefined ? [] : body.categories;
  const rawAssignments = body.assignments === undefined ? [] : body.assignments;
  if (!Array.isArray(rawCategories) || rawCategories.length > MAX_CATEGORIES_BATCH) {
    throw new HttpError(400, "categories must be an array of at most 200 items.");
  }
  if (!Array.isArray(rawAssignments) || rawAssignments.length > MAX_ASSIGNMENTS_BATCH) {
    throw new HttpError(400, "assignments must be an array of at most 500 items.");
  }
  const categories = rawCategories.map((item) => {
    if (!item || typeof item !== "object") {
      throw new HttpError(400, "Invalid category item.");
    }
    const id = validateDocumentId(item.id);
    const deleted = Boolean(item.deleted);
    const parentId = item.parentId === null || item.parentId === undefined || item.parentId === ""
      ? null
      : validateDocumentId(item.parentId);
    if (parentId === id) {
      throw new HttpError(400, "A category cannot be its own parent.");
    }
    const name = typeof item.name === "string" ? item.name.trim() : "";
    if (!deleted && (name.length < 1 || name.length > MAX_CATEGORY_NAME_LENGTH)) {
      throw new HttpError(400, "Category name must be 1 to 100 non-empty characters.");
    }
    const mutationId = typeof item.mutationId === "string" && item.mutationId.trim()
      ? item.mutationId.trim().slice(0, MAX_MUTATION_ID_LENGTH)
      : null;
    return { id, name: name || "Deleted", parentId, deleted, mutationId };
  });
  const assignments = rawAssignments.map((item) => {
    if (!item || typeof item !== "object") {
      throw new HttpError(400, "Invalid assignment item.");
    }
    const documentId = validateDocumentId(item.documentId);
    const categoryId = item.categoryId === null || item.categoryId === undefined || item.categoryId === ""
      ? null
      : validateDocumentId(item.categoryId);
    const mutationId = typeof item.mutationId === "string" && item.mutationId.trim()
      ? item.mutationId.trim().slice(0, MAX_MUTATION_ID_LENGTH)
      : null;
    return { documentId, categoryId, mutationId };
  });
  return { categories, assignments };
}

async function fetchCategoriesState(pool, accountId) {
  const [categoriesResult, assignmentsResult] = await Promise.all([
    pool.query(LIST_CATEGORIES_SQL, [accountId]),
    pool.query(LIST_ASSIGNMENTS_SQL, [accountId]),
  ]);
  return {
    categories: (categoriesResult?.rows ?? []).map(formatCategoryRow),
    assignments: (assignmentsResult?.rows ?? []).map(formatAssignmentRow),
  };
}

async function handleCategories(request, url, identity, getDatabase) {
  if (request.method !== "GET" && request.method !== "PUT") {
    throw new HttpError(405, "Method not allowed.", { allow: "GET, PUT" });
  }
  const user = await getAuthenticatedUser(identity, request);
  if (!user) {
    throw new HttpError(401, "Authentication required.");
  }
  const accountId = user.id;
  const expectedAccountId = request.headers.get("x-reciter-account");
  if (expectedAccountId !== null && expectedAccountId !== accountId) {
    throw new HttpError(401, "Account changed. Sign in again.");
  }

  if (request.method === "GET") {
    if ([...url.searchParams.keys()].length > 0) {
      throw new HttpError(400, "Unsupported query parameter.");
    }
    const pool = await resolvePool(getDatabase);
    try {
      return jsonResponse(200, await fetchCategoriesState(pool, accountId));
    } catch {
      throw new HttpError(503, "Database service unavailable.");
    }
  }

  requireWriteGuards(request);
  const body = await readBoundedJsonObject(request, MAX_DOCUMENT_BYTES);
  const { categories, assignments } = validateCategoriesPayload(body);
  const pool = await resolvePool(getDatabase);

  const upserts = categories
    .filter((item) => !item.deleted)
    .sort((a, b) => Number(Boolean(a.parentId)) - Number(Boolean(b.parentId)));
  const deletes = categories.filter((item) => item.deleted);
  const appliedCategories = [];
  const appliedAssignments = [];

  try {
    for (const cat of upserts) {
      const existingRes = await pool.query(GET_CATEGORY_SQL, [accountId, cat.id]);
      const existing = existingRes?.rows?.[0] ?? null;
      if (cat.parentId !== null) {
        const parentRes = await pool.query(GET_CATEGORY_SQL, [accountId, cat.parentId]);
        const parent = parentRes?.rows?.[0] ?? null;
        if (!parent || parent.deleted || parent.parent_id !== null) {
          throw new HttpError(400, "Parent category must be an active top-level category.");
        }
      }
      if (existing && (existing.parent_id ?? null) !== cat.parentId) {
        throw new HttpError(400, "Moving categories is not supported.");
      }
      const dupRes = await pool.query(FIND_DUPLICATE_CATEGORY_SQL, [
        accountId,
        cat.parentId,
        cat.name,
        cat.id,
      ]);
      if ((dupRes?.rows?.length ?? 0) > 0) {
        throw new HttpError(409, "A category with this name already exists in the selected parent.");
      }
      const writeRes = existing
        ? await pool.query(UPDATE_CATEGORY_SQL, [accountId, cat.id, cat.name, cat.mutationId])
        : await pool.query(INSERT_CATEGORY_SQL, [accountId, cat.id, cat.name, cat.parentId, cat.mutationId]);
      const row = writeRes?.rows?.[0];
      appliedCategories.push({ id: cat.id, mutationId: cat.mutationId, revision: row ? Number(row.revision) : 1 });
    }

    for (const assignment of assignments) {
      if (assignment.categoryId !== null) {
        const catRes = await pool.query(GET_CATEGORY_SQL, [accountId, assignment.categoryId]);
        const cat = catRes?.rows?.[0] ?? null;
        if (!cat || cat.deleted) {
          throw new HttpError(400, "Assigned category does not exist.");
        }
      }
      const writeRes = await pool.query(UPSERT_ASSIGNMENT_SQL, [
        accountId,
        assignment.documentId,
        assignment.categoryId,
        assignment.mutationId,
      ]);
      const row = writeRes?.rows?.[0];
      appliedAssignments.push({
        documentId: assignment.documentId,
        mutationId: assignment.mutationId,
        revision: row ? Number(row.revision) : 1,
      });
    }

    for (const cat of deletes) {
      const existingRes = await pool.query(GET_CATEGORY_SQL, [accountId, cat.id]);
      const existing = existingRes?.rows?.[0] ?? null;
      if (!existing || existing.deleted) {
        appliedCategories.push({ id: cat.id, mutationId: cat.mutationId, revision: existing ? Number(existing.revision) : 0 });
        continue;
      }
      const childRes = await pool.query(COUNT_CATEGORY_CHILDREN_SQL, [accountId, cat.id]);
      if ((childRes?.rows?.length ?? 0) > 0) {
        throw new HttpError(409, "Cannot delete a category that has child categories.");
      }
      const assignRes = await pool.query(COUNT_CATEGORY_ASSIGNMENTS_SQL, [accountId, cat.id]);
      if ((assignRes?.rows?.length ?? 0) > 0) {
        throw new HttpError(409, "Cannot delete a category that has assigned documents.");
      }
      const delRes = await pool.query(DELETE_CATEGORY_SQL, [accountId, cat.id, cat.mutationId]);
      const row = delRes?.rows?.[0];
      appliedCategories.push({ id: cat.id, mutationId: cat.mutationId, revision: row ? Number(row.revision) : Number(existing.revision) + 1 });
    }

    const state = await fetchCategoriesState(pool, accountId);
    return jsonResponse(200, { ...state, appliedCategories, appliedAssignments });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(503, "Database service unavailable.");
  }
}

async function handleCategorySuggestion(request, identity, suggestionKey, requestGemini) {
  if (request.method !== "POST") {
    throw new HttpError(405, "Method not allowed.", { allow: "POST" });
  }
  requireWriteGuards(request);
  const user = await getAuthenticatedUser(identity, request);
  if (!user || request.headers.get("x-reciter-account") !== user.id) {
    throw new HttpError(401, "Sign in to request a category suggestion.");
  }
  const input = validateSuggestionInput(await readBoundedJsonObject(request, 128 * 1024));
  if (!input) throw new HttpError(400, "Invalid document or category tree.");
  const key = suggestionKey();
  if (!key) throw new HttpError(503, "Category suggestions are unavailable. You can still organize manually.");
  const result = await suggestCategory(input, { key, request: requestGemini, signal: request.signal });
  if (!result.suggestion) {
    const message = result.status === 429
      ? "Category suggestion quota is exhausted. You can still organize manually."
      : "No category suggestion is available. You can still organize manually.";
    throw new HttpError(result.status, message);
  }
  return jsonResponse(200, { suggestion: result.suggestion });
}

export function createHandler({
  identity = defaultIdentity,
  getDatabase = getNeonDatabase,
  suggestionKey = () => process.env.RECITER_CATEGORY_GEMINI_API_KEY?.trim(),
  requestGemini = fetch,
} = {}) {
  const resolvedIdentity = resolveIdentity(identity);

  return async function reciterSyncHandler(request) {
    try {
      let url;
      try {
        url = new URL(request.url);
      } catch {
        return jsonResponse(400, { error: "Invalid request URL." });
      }

      if (url.pathname === SESSION_PATH) {
        return await handleSession(request, resolvedIdentity);
      }

      if (url.pathname === DOCUMENTS_PATH) {
        return await handleDocuments(request, url, resolvedIdentity, getDatabase);
      }

      if (url.pathname === CATEGORIES_PATH) {
        return await handleCategories(request, url, resolvedIdentity, getDatabase);
      }

      if (url.pathname === "/api/reciter/category-suggestion") {
        return await handleCategorySuggestion(request, resolvedIdentity, suggestionKey, requestGemini);
      }

      return jsonResponse(404, { error: "Not found." });
    } catch (err) {
      if (err instanceof HttpError) {
        return jsonResponse(err.status, { error: err.message }, err.extraHeaders);
      }
      return jsonResponse(500, { error: "Internal server error." });
    }
  };
}

export default createHandler();
