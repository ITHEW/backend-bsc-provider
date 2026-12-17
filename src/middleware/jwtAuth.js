import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

const upstreamTokenCache = new Map();
const CACHE_TTL_MS = 3 * 60 * 1000;
const MAX_TOKEN_CACHE_ENTRIES = 500;

function pruneTokenCache() {
  const now = Date.now();
  for (const [k, v] of upstreamTokenCache.entries()) {
    if (!v || v.expiresAt <= now) upstreamTokenCache.delete(k);
  }
  while (upstreamTokenCache.size >= MAX_TOKEN_CACHE_ENTRIES) {
    const oldestKey = upstreamTokenCache.keys().next().value;
    if (oldestKey === undefined) break;
    upstreamTokenCache.delete(oldestKey);
  }
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

async function verifyTokenWithUpstreamHew(token, xUsername) {
  const baseUrl = String(process.env.HEW_API_BASE_URL || '').replace(/\/+$/, '');
  if (!baseUrl) return null;

  const key = tokenHash(token);
  const cached = upstreamTokenCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number(process.env.HEW_API_TIMEOUT_MS || 8000));
  try {
    const res = await fetch(`${baseUrl}/menu-mgmt/my-access`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
        ...(xUsername ? { 'x-username': String(xUsername) } : {}),
      },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    if (!json?.status) return null;

    const decoded = jwt.decode(token) || {};
    const expMs = decoded?.exp ? Number(decoded.exp) * 1000 : Date.now() + CACHE_TTL_MS;
    const user = {
      ...(typeof decoded === 'object' ? decoded : {}),
      username:
        decoded?.username ||
        decoded?.user ||
        decoded?.email ||
        decoded?.sub ||
        String(xUsername || 'hew-user'),
      level_id: json?.data?.level_id ?? null,
      verified_via: 'HEW_UPSTREAM',
    };

    pruneTokenCache();
    upstreamTokenCache.set(key, {
      user,
      expiresAt: Math.min(expMs, Date.now() + CACHE_TTL_MS),
    });
    return user;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verifikasi Bearer JWT menggunakan shared JWT_SECRET dengan backend utama (https://herbaemas.com).
 * Jika JWT_SECRET lokal berbeda (mis. saat dev lokal memakai token sesi produksi),
 * token diverifikasi ulang langsung ke endpoint resmi HEW (/menu-mgmt/my-access).
 */
export async function requireJwtAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return res.status(401).json({
      status: false,
      code: 'UNAUTHORIZED',
      message: 'Token Bearer wajib disertakan.',
    });
  }

  const token = match[1];
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    return res.status(500).json({
      status: false,
      code: 'JWT_CONFIG_ERROR',
      message: 'JWT_SECRET belum dikonfigurasi pada server.',
    });
  }

  const xUsername = req.headers['x-username'] || '';

  try {
    const verifyOpts = {};
    if (process.env.JWT_ISSUER) verifyOpts.issuer = process.env.JWT_ISSUER;
    if (process.env.JWT_AUDIENCE) verifyOpts.audience = process.env.JWT_AUDIENCE;

    const decoded = jwt.verify(token, secret, verifyOpts);
    req.user = {
      ...decoded,
      username:
        decoded.username ||
        decoded.user ||
        decoded.email ||
        decoded.sub ||
        String(xUsername || 'unknown'),
    };
    return next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({
        status: false,
        code: 'TOKEN_EXPIRED',
        message: 'Sesi token telah berakhir, silakan login ulang.',
      });
    }

    if (process.env.HEW_API_BASE_URL) {
      const upstreamUser = await verifyTokenWithUpstreamHew(token, xUsername);
      if (upstreamUser) {
        req.user = upstreamUser;
        return next();
      }
    }

    return res.status(401).json({
      status: false,
      code: 'INVALID_TOKEN',
      message: 'Token JWT tidak valid.',
    });
  }
}
