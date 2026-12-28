const RAILWAY_URL = process.env.RAILWAY_API_URL || 'https://mytrain.rai.ir/api/public/trains';
const DB_ENDPOINT = (process.env.APPWRITE_FUNCTION_API_ENDPOINT || '').replace(/\/+$/, '');
const PROJECT_ID = process.env.APPWRITE_FUNCTION_PROJECT_ID || '';
const API_KEY = process.env.APPWRITE_API_KEY || '';
const DATABASE_ID = process.env.RAIL_CACHE_DATABASE_ID || '';
const COLLECTION_ID = process.env.RAIL_CACHE_COLLECTION_ID || '';
const DOCUMENT_ID = 'latest';
const CACHE_TTL_MS = 20_000;

const json = (res, statusCode, value) => res.json(value, statusCode);
const hasCacheConfig = () => DB_ENDPOINT && PROJECT_ID && API_KEY && DATABASE_ID && COLLECTION_ID;

async function dbRequest(path, options = {}) {
  const response = await fetch(`${DB_ENDPOINT}${path}`, {
    ...options,
    headers: {
      'X-Appwrite-Project': PROJECT_ID,
      'X-Appwrite-Key': API_KEY,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  if (!response.ok) throw new Error(`Appwrite DB HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
  return response.status === 204 ? null : response.json();
}

async function readCache() {
  if (!hasCacheConfig()) return null;
  try {
    const doc = await dbRequest(`/databases/${encodeURIComponent(DATABASE_ID)}/collections/${encodeURIComponent(COLLECTION_ID)}/documents/${DOCUMENT_ID}`);
    const payload = JSON.parse(doc.payload);
    return { body: payload.body, contentType: payload.contentType, fetchedAt: payload.fetchedAt };
  } catch (_) {
    return null;
  }
}

async function writeCache(value) {
  if (!hasCacheConfig()) return;
  const data = { payload: JSON.stringify(value), fetchedAt: value.fetchedAt };
  const encodedDb = encodeURIComponent(DATABASE_ID);
  const encodedCollection = encodeURIComponent(COLLECTION_ID);
  const path = `/databases/${encodedDb}/collections/${encodedCollection}/documents`;
  try {
    await dbRequest(`${path}/${DOCUMENT_ID}`, {
      method: 'PATCH',
      body: JSON.stringify({ data }),
    });
  } catch (_) {
    await dbRequest(path, {
      method: 'POST',
      body: JSON.stringify({ documentId: DOCUMENT_ID, data, permissions: [] }),
    });
  }
}

export default async ({ req, res, log, error }) => {
  if (req.method !== 'GET') return json(res, 405, { ok: false, message: 'Method not allowed' });

  const cached = await readCache();
  if (cached) {
    const age = Date.now() - Date.parse(cached.fetchedAt);
    if (Number.isFinite(age) && age >= 0 && age < CACHE_TTL_MS) {
      return json(res, 200, { ok: true, body: cached.body, contentType: cached.contentType, fetchedAt: cached.fetchedAt, stale: false, source: 'cache' });
    }
  }

  try {
    // Ordinary server-side GET only. No browser impersonation, cookie replay,
    // challenge solving, or CloudGuard circumvention is attempted.
    const upstream = await fetch(RAILWAY_URL, {
      method: 'GET',
      headers: { 'Accept': 'application/json, application/xml, text/xml' },
      signal: AbortSignal.timeout(20_000),
    });
    const body = await upstream.text();
    const lower = body.toLowerCase();
    const accessChallenge = upstream.status === 403 && (
      lower.includes('cloudguard') || lower.includes('challenge_required') || lower.includes('unsupported_client')
    );
    if (!upstream.ok || accessChallenge) {
      if (cached) {
        return json(res, 200, {
          ok: true, body: cached.body, contentType: cached.contentType,
          fetchedAt: cached.fetchedAt, stale: true, source: 'stale-cache',
          upstreamStatus: upstream.status, accessChallenge,
        });
      }
      return json(res, 502, {
        ok: false, body: '', contentType: upstream.headers.get('content-type'),
        fetchedAt: null, stale: false, upstreamStatus: upstream.status,
        accessChallenge,
        message: accessChallenge
          ? 'دسترسی Function به سامانه راه‌آهن توسط CloudGuard رد شد؛ باید دسترسی رسمی فراهم شود.'
          : `سامانه راه‌آهن پاسخ HTTP ${upstream.status} داد.`,
      });
    }

    const value = {
      body,
      contentType: upstream.headers.get('content-type') || '',
      fetchedAt: new Date().toISOString(),
    };
    try { await writeCache(value); } catch (cacheError) { log(`Cache write failed: ${cacheError.message}`); }
    return json(res, 200, { ok: true, ...value, stale: false, source: 'upstream' });
  } catch (e) {
    error(e?.stack || String(e));
    if (cached) {
      return json(res, 200, {
        ok: true, body: cached.body, contentType: cached.contentType,
        fetchedAt: cached.fetchedAt, stale: true, source: 'stale-cache',
        upstreamStatus: 0, accessChallenge: false,
      });
    }
    return json(res, 502, { ok: false, body: '', message: `ارتباط با سامانه راه‌آهن برقرار نشد: ${e.message}`, upstreamStatus: 0, accessChallenge: false });
  }
};
