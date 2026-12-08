import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const CHROME_EPOCH_OFFSET_US = 11644473600000000n;
export const EMPTY_SENTINELS = new Set(['0', 'false', 'no', 'null', 'deleted', 'none', 'undefined']);
const SERVICE_ALIASES = Object.freeze(Object.assign(Object.create(null), {
  gmail: 'google',
  google: 'google',
  google_sso: 'google',
  workspace: 'google',
  youtube: 'youtube',
  yt: 'youtube',
  facebook: 'facebook',
  fb: 'facebook',
  tiktok: 'tiktok',
  tt: 'tiktok',
  x: 'x',
  twitter: 'x',
  shopee: 'shopee',
  github: 'github',
  douyin: 'douyin',
}));
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_SERVICE_TOKEN_RE = /^[a-z0-9_-]{1,32}$/;
const MAX_IGNORED_PLATFORMS = 16;

export const SERVICE_AUTH_RULES = {
  google: {
    description: 'Google/Gmail (.google.com SID + 1PSID/SAPISID and accounts.google.com LSID/PLSID)',
    criticalCookies: ['SID', '__Secure-1PSID', 'SAPISID', '__Secure-3PAPISID', 'LSID', '__Host-1PLSID', '__Host-3PLSID'],
  },
  youtube: {
    description: 'YouTube (LOGIN_INFO or SID+1PSID/SAPISID with Google session)',
    criticalCookies: ['LOGIN_INFO', 'SID', '__Secure-1PSID', 'SAPISID', '__Secure-3PAPISID'],
  },
  facebook: {
    description: 'Facebook (c_user + xs)',
    criticalCookies: ['c_user', 'xs'],
  },
  tiktok: {
    description: 'TikTok (sessionid / sid_tt / sessionid_ss)',
    criticalCookies: ['sessionid', 'sid_tt', 'sessionid_ss'],
  },
  x: {
    description: 'X/Twitter (auth_token + ct0)',
    criticalCookies: ['auth_token', 'ct0'],
  },
  shopee: {
    description: 'Shopee (SPC_EC / SPC_ST)',
    criticalCookies: ['SPC_EC', 'SPC_ST'],
  },
  github: {
    description: 'GitHub (user_session / __Host-user_session_same_site)',
    criticalCookies: ['user_session', '__Host-user_session_same_site'],
  },
  douyin: {
    description: 'Douyin (sessionid / sid_tt / sessionid_ss)',
    criticalCookies: ['sessionid', 'sid_tt', 'sessionid_ss'],
  },
};

export const CRITICAL_AUTH_COOKIE_NAMES = new Set(
  Object.values(SERVICE_AUTH_RULES).flatMap((rule) => rule.criticalCookies || []),
);

export function normalizeServiceName(service) {
  if (typeof service !== 'string') return '';
  const clean = service.trim().toLowerCase();
  if (!clean || FORBIDDEN_PROTO_KEYS.has(clean) || !VALID_SERVICE_TOKEN_RE.test(clean)) return '';
  return Object.hasOwn(SERVICE_ALIASES, clean) ? SERVICE_ALIASES[clean] : clean;
}

export function normalizeIgnoredPlatforms(...sources) {
  const out = new Set();
  for (const src of sources) {
    const arr = Array.isArray(src) ? src : (typeof src === 'string' ? src.split(',') : []);
    for (const raw of arr) {
      const norm = normalizeServiceName(raw);
      if (!norm || norm === 'google') continue;
      out.add(norm);
      if (out.size >= MAX_IGNORED_PLATFORMS) break;
    }
    if (out.size >= MAX_IGNORED_PLATFORMS) break;
  }
  return Array.from(out).sort();
}

export function resolveCookiesDbPath(targetPath, profileDir = 'Default') {
  if (!targetPath) return null;
  try {
    if (fs.existsSync(targetPath) && fs.statSync(targetPath).isFile()) return targetPath;
  } catch {
    return null;
  }
  const candidates = [
    path.join(targetPath, profileDir, 'Network', 'Cookies'),
    path.join(targetPath, profileDir, 'Cookies'),
    path.join(targetPath, 'Network', 'Cookies'),
    path.join(targetPath, 'Cookies'),
    path.join(targetPath, 'Default', 'Network', 'Cookies'),
    path.join(targetPath, 'Default', 'Cookies'),
  ];
  return candidates.find((c) => fs.existsSync(c)) || null;
}

function buildFullCookieSelectSql(cols) {
  const hCol = cols.has('host_key') ? 'host_key' : (cols.has('host') ? 'host' : "''");
  const nCol = cols.has('name') ? 'name' : "''";
  const vExpr = cols.has('value') ? 'LENGTH(value)' : '0';
  const eExpr = cols.has('encrypted_value') ? 'LENGTH(encrypted_value)' : '0';
  const vsExpr = cols.has('value') ? "CASE WHEN LENGTH(value) <= 16 THEN value ELSE '' END" : "''";
  const expExpr = cols.has('expires_utc') ? 'CAST(COALESCE(expires_utc, 0) AS TEXT)' : "'0'";
  const creExpr = cols.has('creation_utc') ? 'CAST(COALESCE(creation_utc, 0) AS TEXT)' : "'0'";
  const accExpr = cols.has('last_access_utc') ? 'CAST(COALESCE(last_access_utc, 0) AS TEXT)' : "'0'";
  return `SELECT ${hCol} AS host_key, ${nCol} AS name, ${vExpr} AS vlen, ${eExpr} AS elen, ${vsExpr} AS val_short, ${expExpr} AS expires_utc, ${creExpr} AS creation_utc, ${accExpr} AS last_access_utc FROM cookies`;
}

function runSqliteJson(dbPath, sql, maxBuffer = 1024 * 1024) {
  const raw = execFileSync('sqlite3', ['-json', dbPath, sql], { encoding: 'utf8', maxBuffer, timeout: 5000 }).trim();
  const parsed = raw ? JSON.parse(raw) : [];
  return Array.isArray(parsed) ? parsed : [];
}

function queryCookiesDbViaSqliteSync(dbPath, { readOnly = true } = {}) {
  let db;
  try {
    db = new DatabaseSync(dbPath, readOnly ? { readOnly: true } : undefined);
    const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='cookies'").get();
    if (!tbl) return { dbOk: false, rows: [], totalRows: 0 };
    const cols = new Set(db.prepare('PRAGMA table_info(cookies)').all().map((c) => c?.name));
    const rows = db.prepare(buildFullCookieSelectSql(cols)).all();
    return { dbOk: true, rows, totalRows: rows.length };
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
}

function sqliteStatSig(cookiesPath) {
  return ['', '-wal', '-journal'].map((ext) => {
    const p = `${cookiesPath}${ext}`;
    try {
      const st = fs.statSync(p, { bigint: true });
      return `${st.ino}:${st.size}:${st.mtimeNs}`;
    } catch {
      return '';
    }
  }).join('|');
}

export function snapshotSqliteStable(srcPath, dstPath, { maxAttempts = 3, retryDelayMs = 20, afterSidecarCopyHook = null } = {}) {
  const attempts = Math.max(1, Number(maxAttempts) || 1);
  for (let i = 0; i < attempts; i++) {
    const before = sqliteStatSig(srcPath);
    for (const ext of ['', '-wal', '-shm', '-journal']) {
      try { fs.rmSync(`${dstPath}${ext}`, { force: true }); } catch {}
    }
    // Copy -wal / -journal BEFORE main DB so main never sees a newer checkpoint than sidecars.
    for (const ext of ['-wal', '-journal']) {
      try {
        fs.copyFileSync(`${srcPath}${ext}`, `${dstPath}${ext}`);
      } catch (e) {
        if (e?.code !== 'ENOENT') throw e;
      }
    }
    if (typeof afterSidecarCopyHook === 'function') afterSidecarCopyHook(i);
    let copiedMain = true;
    try {
      fs.copyFileSync(srcPath, dstPath);
    } catch (e) {
      if (e?.code !== 'ENOENT') throw e;
      copiedMain = false;
    }
    const after = sqliteStatSig(srcPath);
    if (copiedMain && before === after) return true;
    if (i + 1 < attempts && retryDelayMs > 0) {
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retryDelayMs); } catch {}
    }
  }
  return false;
}

function readCookiesRowsReadOnly(cookiesPath, snapshotOpts = {}) {
  if (!cookiesPath || !fs.existsSync(cookiesPath)) return { dbOk: false, rows: [], totalRows: 0 };
  let tmpDir = null;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webmcp-ck-'));
    try { fs.chmodSync(tmpDir, 0o700); } catch {}
    const tmpCopy = path.join(tmpDir, path.basename(cookiesPath));
    // Always snapshot into private tmpDir so we never materialize -wal/-shm in the live profile dir.
    if (!snapshotSqliteStable(cookiesPath, tmpCopy, snapshotOpts)) {
      return { dbOk: false, rows: [], totalRows: 0 };
    }
    try {
      return queryCookiesDbViaSqliteSync(tmpCopy, { readOnly: false });
    } catch {
      const tblRows = runSqliteJson(tmpCopy, "SELECT name FROM sqlite_master WHERE type='table' AND name='cookies';");
      if (tblRows.length === 0) return { dbOk: false, rows: [], totalRows: 0 };
      const cols = new Set(runSqliteJson(tmpCopy, 'PRAGMA table_info(cookies);').map((c) => c?.name));
      const rows = runSqliteJson(tmpCopy, `${buildFullCookieSelectSql(cols)};`, 10 * 1024 * 1024);
      return { dbOk: true, rows, totalRows: rows.length };
    }
  } catch {
    return { dbOk: false, rows: [], totalRows: 0 };
  } finally {
    if (tmpDir) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }
}

export function toUnixSeconds(rawVal) {
  if (!rawVal) return 0;
  const n = Number(rawVal);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n > 100_000_000_000_000) return n / 1_000_000 - 11644473600;
  if (n > 100_000_000_000) return n / 1000;
  return n;
}

function hostMatches(hostKey, domain) {
  const clean = String(hostKey || '').trim().toLowerCase().replace(/^\./, '');
  return clean === domain || clean.endsWith(`.${domain}`);
}

function readPbVarint(buf, pos, end = buf.length) {
  let val = 0n;
  let shift = 0n;
  while (pos < end) {
    const b = buf[pos++];
    if (shift === 63n && (b & 0xfe) !== 0) throw new Error('varint overflow');
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return [BigInt.asUintN(64, val), pos];
    shift += 7n;
    if (shift > 63n) throw new Error('varint overflow');
  }
  throw new Error('truncated varint');
}

function skipPbField(buf, pos, wireType, end = buf.length) {
  let next;
  if (wireType === 0) {
    next = readPbVarint(buf, pos, end)[1];
  } else if (wireType === 1) {
    next = pos + 8;
  } else if (wireType === 2) {
    const [lenBig, p] = readPbVarint(buf, pos, end);
    if (lenBig > BigInt(end - p)) throw new Error('truncated field');
    next = p + Number(lenBig);
  } else if (wireType === 5) {
    next = pos + 4;
  } else {
    throw new Error(`unsupported wireType ${wireType}`);
  }
  if (next > end) throw new Error('truncated field');
  return next;
}

export function decodeListAccountsPb(b64Str) {
  if (!b64Str || typeof b64Str !== 'string') return [];
  const raw = Buffer.from(b64Str, 'base64');
  const accounts = [];
  let pos = 0;
  while (pos < raw.length) {
    const [tag, p1] = readPbVarint(raw, pos, raw.length);
    pos = p1;
    const fieldNum = tag >> 3n;
    const wireType = Number(tag & 0x07n);
    if (fieldNum === 1n && wireType === 2) {
      const [lenBig, p2] = readPbVarint(raw, pos, raw.length);
      if (lenBig > BigInt(raw.length - p2)) throw new Error('truncated ListedAccount');
      const end = p2 + Number(lenBig);
      const acc = { valid: 0, signed_out: 0 };
      let apos = p2;
      while (apos < end) {
        const [atag, ap1] = readPbVarint(raw, apos, end);
        const afield = atag >> 3n;
        const awire = Number(atag & 0x07n);
        if (afield === 5n && awire === 0) {
          const [v, np] = readPbVarint(raw, ap1, end);
          acc.valid = Number(v);
          apos = np;
        } else if (afield === 14n && awire === 0) {
          const [v, np] = readPbVarint(raw, ap1, end);
          acc.signed_out = Number(v);
          apos = np;
        } else {
          apos = skipPbField(raw, ap1, awire, end);
        }
      }
      accounts.push(acc);
      pos = end;
    } else {
      pos = skipPbField(raw, pos, wireType, raw.length);
    }
  }
  return accounts;
}

function resolveProfileDirs(userDataDir, profileDir, cookiesPath) {
  let rootDir = userDataDir;
  if (!rootDir && cookiesPath) {
    const dbDir = path.dirname(path.resolve(cookiesPath));
    const prof = path.basename(dbDir) === 'Network' ? path.dirname(dbDir) : dbDir;
    rootDir = path.dirname(prof);
  }
  const cands = [rootDir, path.join(rootDir || '', profileDir || 'Default'), cookiesPath ? path.dirname(cookiesPath) : null].filter(Boolean);
  return Array.from(new Set(cands));
}

function readSiblingPreferences(cookiesPath, dirs) {
  if (cookiesPath && path.basename(cookiesPath).startsWith('.cookies-preboot')) return null;
  const cands = [];
  if (cookiesPath) {
    const dbDir = path.dirname(path.resolve(cookiesPath));
    cands.push(path.join(dbDir, 'Preferences'));
    if (path.basename(dbDir) === 'Network') cands.push(path.join(path.dirname(dbDir), 'Preferences'));
  }
  for (const d of dirs) cands.push(path.join(d, 'Preferences'));
  for (const p of cands) {
    if (!fs.existsSync(p)) continue;
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
  }
  return null;
}

function parseMetaSignedOutTs(rawChecked) {
  if (typeof rawChecked === 'number' && Number.isFinite(rawChecked)) return toUnixSeconds(rawChecked);
  if (typeof rawChecked === 'string' && rawChecked.trim()) {
    const num = Number(rawChecked.trim());
    if (Number.isFinite(num) && num > 0) return toUnixSeconds(num);
    const ms = Date.parse(rawChecked.trim());
    return Number.isFinite(ms) ? ms / 1000 : 0;
  }
  return 0;
}

function readSiblingSignedOutSignal(userDataDir, profileDir, cookiesPath, authCreatMaxTs) {
  if (cookiesPath && path.basename(cookiesPath).startsWith('.cookies-preboot')) {
    return { googleSignedOut: false, gmailIdentityBroken: false };
  }
  const dirs = resolveProfileDirs(userDataDir, profileDir, cookiesPath);
  const prefs = readSiblingPreferences(cookiesPath, dirs);
  let googleSignedOut = false;

  try {
    const gaia = prefs?.gaia_cookie;
    if (gaia && typeof gaia === 'object' && gaia.last_list_accounts_binary_data) {
      const accounts = decodeListAccountsPb(gaia.last_list_accounts_binary_data);
      if (accounts.length >= 1 && accounts.every((a) => a.signed_out === 1 || a.valid === 0)) {
        const changedSec = toUnixSeconds(Number(gaia.changed_time || 0));
        if (authCreatMaxTs <= changedSec + 2) googleSignedOut = true;
      }
    }
  } catch {}

  let metaEmail = '';
  for (const dir of dirs) {
    const metaPath = path.join(dir, '.webmcp-meta.json');
    if (!fs.existsSync(metaPath)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (!metaEmail && typeof meta?.email === 'string') metaEmail = meta.email.trim();
      const probe = meta?.googleAuthProbe;
      if (probe && typeof probe === 'object' && probe.signedOut === true) {
        const checkedSec = parseMetaSignedOutTs(probe.checkedAt);
        if (checkedSec > 0 && authCreatMaxTs <= checkedSec + 5) {
          googleSignedOut = true;
        }
      }
    } catch {}
  }

  const hasGmailMeta = /@(?:gmail|googlemail)\.com$/i.test(metaEmail);
  const hasPrefAccount = Array.isArray(prefs?.account_info) && prefs.account_info.some((a) => a && typeof a.email === 'string' && a.email.trim().length > 0);
  return { googleSignedOut, gmailIdentityBroken: hasGmailMeta || hasPrefAccount };
}

function evaluatePlatformRows(validRows, { googleSignedOut = false, gmailIdentityBroken = false } = {}) {
  const hostSets = new Map();
  const distinctHosts = new Set();
  const byDomain = (dom) => {
    const out = new Set();
    for (const [hk, names] of hostSets.entries()) {
      if (hostMatches(hk, dom)) {
        for (const n of names) out.add(n);
      }
    }
    return out;
  };

  for (const r of validRows) {
    const hk = String(r.host_key || '').trim();
    const name = String(r.name || '').trim();
    if (!hk || !name) continue;
    distinctHosts.add(hk);
    if (!hostSets.has(hk)) hostSets.set(hk, new Set());
    hostSets.get(hk).add(name);
  }

  const platforms = [];
  const brokenPlatforms = [];
  const serviceChecks = {};

  // Google / Gmail
  const dotGoogle = new Set([...(hostSets.get('.google.com') || []), ...(hostSets.get('google.com') || [])]);
  const acctsGoogle = hostSets.get('accounts.google.com') || new Set();
  const hasDotGoogle = dotGoogle.has('SID') && (dotGoogle.has('__Secure-1PSID') || dotGoogle.has('SAPISID') || dotGoogle.has('__Secure-3PAPISID'));
  const hasAcctsGoogle = ['LSID', '__Host-1PLSID', '__Host-3PLSID'].some((n) => acctsGoogle.has(n));
  const googleOkRaw = hasDotGoogle && hasAcctsGoogle;
  const GOOGLE_PARTIAL_NAMES = new Set(['SID', '__Secure-1PSID', '__Secure-3PSID', 'LSID', 'OSID', '__Secure-OSID', '__Host-1PLSID', '__Host-3PLSID', 'ACCOUNT_CHOOSER']);
  let hasAnyGoogleCookie = false;
  for (const [hk, names] of hostSets.entries()) {
    const clean = hk.toLowerCase().replace(/^\./, '');
    if (clean === 'google.com' || clean.endsWith('.google.com') || /^google\.(?:com\.[a-z]{2}|co\.[a-z]{2}|[a-z]{2,})$/.test(clean) || /^(?:[a-z0-9_-]+\.)*google\.(?:com\.[a-z]{2}|co\.[a-z]{2}|[a-z]{2,})$/.test(clean)) {
      for (const n of names) {
        if (GOOGLE_PARTIAL_NAMES.has(n)) { hasAnyGoogleCookie = true; break; }
      }
      if (hasAnyGoogleCookie) break;
    }
  }
  const googlePartial = !googleOkRaw && (hasDotGoogle || hasAcctsGoogle || hasAnyGoogleCookie);
  const googleOk = googleOkRaw && !googleSignedOut;
  if (googleOk) platforms.push('google');
  else if (googlePartial || googleSignedOut || gmailIdentityBroken) brokenPlatforms.push('google');
  serviceChecks.google = { ok: googleOk, reason: googleSignedOut ? 'signed_out' : (googleOk ? 'ok' : (googlePartial || gmailIdentityBroken ? 'incomplete_google_cookies' : 'missing_google_cookies')) };

  // YouTube
  const ytNames = byDomain('youtube.com');
  const hasYtAuth = ytNames.has('LOGIN_INFO') || (ytNames.has('SID') && (ytNames.has('__Secure-1PSID') || ytNames.has('SAPISID') || ytNames.has('__Secure-3PAPISID')));
  const ytGooglePrecond = googleOkRaw || dotGoogle.has('SID');
  const ytOk = hasYtAuth && ytGooglePrecond && !googleSignedOut;
  if (ytOk) platforms.push('youtube');
  else if (ytNames.has('SID') || ytNames.has('__Secure-1PSID') || ytNames.has('LOGIN_INFO')) brokenPlatforms.push('youtube');
  serviceChecks.youtube = { ok: ytOk, reason: googleSignedOut ? 'signed_out' : (ytOk ? 'ok' : 'missing_youtube_cookies') };

  // Facebook
  const fbNames = byDomain('facebook.com');
  const fbOk = fbNames.has('c_user') && fbNames.has('xs');
  const fbPartial = (fbNames.has('c_user') && !fbNames.has('xs')) || (!fbNames.has('c_user') && fbNames.has('xs'));
  if (fbOk) platforms.push('facebook');
  else if (fbPartial) brokenPlatforms.push('facebook');
  serviceChecks.facebook = { ok: fbOk, reason: fbOk ? 'ok' : (fbPartial ? 'incomplete_fb_cookies' : 'missing_fb_cookies') };

  // TikTok
  const ttNames = byDomain('tiktok.com');
  const ttOk = ['sessionid', 'sid_tt', 'sessionid_ss'].some((n) => ttNames.has(n));
  if (ttOk) platforms.push('tiktok');
  serviceChecks.tiktok = { ok: ttOk, reason: ttOk ? 'ok' : 'missing_tiktok_cookies' };

  // X / Twitter
  const xNames = new Set([...byDomain('x.com'), ...byDomain('twitter.com')]);
  const xOk = xNames.has('auth_token') && xNames.has('ct0');
  const xPartial = xNames.has('auth_token') !== xNames.has('ct0');
  if (xOk) platforms.push('x');
  else if (xPartial) brokenPlatforms.push('x');
  serviceChecks.x = { ok: xOk, reason: xOk ? 'ok' : (xPartial ? 'incomplete_x_cookies' : 'missing_x_cookies') };

  // Shopee
  const spNames = new Set();
  for (const [hk, names] of hostSets.entries()) {
    const clean = hk.toLowerCase().replace(/^\./, '');
    if (clean === 'shopee.vn' || clean.endsWith('.shopee.vn') || /^shopee\.[a-z.]+$/.test(clean) || /\.shopee\.[a-z.]+$/.test(clean)) {
      for (const n of names) spNames.add(n);
    }
  }
  const spOk = spNames.has('SPC_EC') || spNames.has('SPC_ST');
  if (spOk) platforms.push('shopee');
  serviceChecks.shopee = { ok: spOk, reason: spOk ? 'ok' : 'missing_shopee_cookies' };

  // GitHub
  const ghNames = byDomain('github.com');
  const ghOk = ghNames.has('user_session') || ghNames.has('__Host-user_session_same_site');
  if (ghOk) platforms.push('github');
  serviceChecks.github = { ok: ghOk, reason: ghOk ? 'ok' : 'missing_github_cookies' };

  // Douyin
  const dyNames = byDomain('douyin.com');
  const dyOk = ['sessionid', 'sid_tt', 'sessionid_ss'].some((n) => dyNames.has(n));
  if (dyOk) platforms.push('douyin');
  serviceChecks.douyin = { ok: dyOk, reason: dyOk ? 'ok' : 'missing_douyin_cookies' };

  return { hostCount: distinctHosts.size, platforms, brokenPlatforms, serviceChecks };
}

export function inspectOnDiskServiceAuth(userDataDir, options = {}) {
  const profileDir = options.profileDir || 'Default';
  const rawNow = (options.nowMs === undefined || options.nowMs === null || typeof options.nowMs === 'boolean') ? Date.now() : Number(options.nowMs);
  const nowMs = Number.isFinite(rawNow) && rawNow > 0 ? rawNow : Date.now();
  const nowWebkitUs = (BigInt(Math.floor(nowMs)) * 1000n) + CHROME_EPOCH_OFFSET_US;
  const cookiesPath = resolveCookiesDbPath(userDataDir, profileDir);
  const { dbOk, rows, totalRows } = readCookiesRowsReadOnly(cookiesPath, options._snapshotOpts);

  if (!dbOk) {
    return {
      dbOk: false,
      cookiesPath,
      cookieCount: 0,
      hostCount: 0,
      platforms: [],
      brokenPlatforms: [],
      googleSignedOut: false,
      serviceChecks: {},
      missingServices: (Array.isArray(options.services) ? options.services : []).map(normalizeServiceName).filter(Boolean),
      authMaxTs: 0,
    };
  }

  let authMaxTs = 0;
  let authCreatMaxTs = 0;
  const validRows = [];
  for (const r of rows) {
    const vlen = Number(r.vlen || 0);
    const elen = Number(r.elen || 0);
    const valShort = String(r.val_short || '').trim().toLowerCase();
    if (vlen + elen <= 0) continue;
    if (EMPTY_SENTINELS.has(valShort)) continue;
    let unexpired = true;
    try {
      const exp = BigInt(r.expires_utc || '0');
      if (exp !== 0n && exp <= nowWebkitUs) unexpired = false;
    } catch {}
    if (!unexpired) continue;
    validRows.push(r);

    const isGoogleSignalCookie =
      ((r.host_key === '.google.com' || r.host_key === 'google.com') && ['SID', '__Secure-1PSID', 'SAPISID', '__Secure-3PAPISID'].includes(r.name)) ||
      (r.host_key === 'accounts.google.com' && ['LSID', '__Host-1PLSID', '__Host-3PLSID'].includes(r.name));
    if (isGoogleSignalCookie) {
      const creatTs = toUnixSeconds(r.creation_utc);
      if (creatTs > authCreatMaxTs) authCreatMaxTs = creatTs;
      const accessTs = Math.max(creatTs, toUnixSeconds(r.last_access_utc));
      if (accessTs > authMaxTs) authMaxTs = accessTs;
    }
  }

  const sigSignal = options.ignoreMetaSignal
    ? { googleSignedOut: false, gmailIdentityBroken: false }
    : readSiblingSignedOutSignal(userDataDir, profileDir, cookiesPath, authCreatMaxTs);
  const googleSignedOut = sigSignal.googleSignedOut;
  const evalRes = evaluatePlatformRows(validRows, { googleSignedOut, gmailIdentityBroken: sigSignal.gmailIdentityBroken });
  const requested = Array.isArray(options.services) ? options.services.map(normalizeServiceName).filter(Boolean) : [];
  const missingServices = requested.filter((s) => SERVICE_AUTH_RULES[s] && !evalRes.serviceChecks[s]?.ok);

  return {
    dbOk: true,
    cookiesPath,
    cookieCount: totalRows,
    hostCount: evalRes.hostCount,
    platforms: evalRes.platforms,
    brokenPlatforms: evalRes.brokenPlatforms,
    googleSignedOut,
    serviceChecks: evalRes.serviceChecks,
    missingServices,
    authMaxTs,
  };
}

export function assertOnDiskServiceAuth(userDataDir, services, options = {}) {
  const list = (Array.isArray(services) ? services : [services]).map(normalizeServiceName).filter(Boolean);
  const report = inspectOnDiskServiceAuth(userDataDir, { ...options, services: list });
  if (options.allowGuestSeed === true) {
    return { ok: true, bypassed: 'allowGuestSeed', services: list, report };
  }
  const known = list.filter((s) => Boolean(SERVICE_AUTH_RULES[s]));
  if (known.length === 0) {
    return { ok: true, unknownServices: list, report };
  }
  const missing = known.filter((s) => !report.dbOk || !report.serviceChecks[s]?.ok);
  if (missing.length === 0) {
    return { ok: true, code: 'OK', services: known, cookieCount: report.cookieCount, report };
  }
  const msg = !report.dbOk
    ? `ERR_PROFILE_MISSING_SERVICE_COOKIES: Missing/unreadable Cookies DB for [${missing.join(', ')}]`
    : `ERR_PROFILE_MISSING_SERVICE_COOKIES: Profile lacks valid on-disk auth cookies for [${missing.join(', ')}] (cookieCount=${report.cookieCount}, signedOut=${report.googleSignedOut})`;
  return {
    ok: false,
    code: 'ERR_PROFILE_MISSING_SERVICE_COOKIES',
    missingServices: missing,
    brokenPlatforms: report.brokenPlatforms,
    cookieCount: report.cookieCount,
    report,
    message: msg,
  };
}

export function verifyLiveCdpServiceCookies(liveCookies, services, { preLaunchReport = null, nowSec = Date.now() / 1000 } = {}) {
  const list = (Array.isArray(services) ? services : [services]).map(normalizeServiceName).filter(Boolean);
  const known = list.filter((s) => Boolean(SERVICE_AUTH_RULES[s]));
  if (!Array.isArray(liveCookies)) {
    return {
      ok: false,
      code: 'ERR_LIVE_COOKIE_READ_FAILED',
      hardQuarantine: false,
      missingServices: known,
      decryptLostServices: [],
      preLaunchCookieCount: preLaunchReport?.cookieCount ?? null,
      liveCookieCount: 0,
      message: 'ERR_LIVE_COOKIE_READ_FAILED: Live browser cookie read returned null/unavailable (skipping decrypt-loss quarantine)',
    };
  }
  const rawList = liveCookies;
  const validLiveRows = [];

  for (const c of rawList) {
    if (!c || typeof c.name !== 'string' || !c.name.trim()) continue;
    const val = typeof c.value === 'string' ? c.value.trim() : '';
    if (!val || EMPTY_SENTINELS.has(val.toLowerCase())) continue;
    const hk = c.domain || c.host_key || c.hostKey || '';
    if (!hk) continue;
    if (c.expires !== undefined && c.expires !== null) {
      let expSec = Number(c.expires);
      if (Number.isFinite(expSec) && expSec > 0) {
        if (expSec > 1e13) expSec = toUnixSeconds(expSec);
        else if (expSec > 1e11) expSec = expSec / 1000;
        if (expSec <= nowSec) continue;
      }
    }
    validLiveRows.push({ host_key: hk, name: c.name });
  }

  if (known.length === 0) {
    return { ok: true, code: 'OK', unknownServices: list, liveCookieCount: validLiveRows.length };
  }

  const liveEval = evaluatePlatformRows(validLiveRows, { googleSignedOut: false });
  const missingServices = known.filter((s) => !liveEval.serviceChecks[s]?.ok);
  if (missingServices.length === 0) {
    return {
      ok: true,
      code: 'OK',
      verifiedServices: known,
      platforms: liveEval.platforms,
      liveCookieCount: validLiveRows.length,
    };
  }

  const decryptLostServices = missingServices.filter((s) => preLaunchReport?.serviceChecks?.[s]?.ok === true);
  if (decryptLostServices.length > 0) {
    return {
      ok: false,
      code: 'ERR_SESSION_COOKIE_DECRYPT_LOSS',
      hardQuarantine: true,
      missingServices,
      decryptLostServices,
      preLaunchCookieCount: preLaunchReport?.cookieCount ?? null,
      liveCookieCount: validLiveRows.length,
      message: `ERR_SESSION_COOKIE_DECRYPT_LOSS: Disk had valid cookies for [${decryptLostServices.join(', ')}] pre-launch, but live Chrome decrypted empty/missing (possible Keychain/os_crypt loss)`,
    };
  }

  return {
    ok: false,
    code: 'ERR_WARMUP_NOT_LOGGED_IN',
    hardQuarantine: false,
    missingServices,
    decryptLostServices: [],
    preLaunchCookieCount: preLaunchReport?.cookieCount ?? null,
    liveCookieCount: validLiveRows.length,
    message: `ERR_WARMUP_NOT_LOGGED_IN: Live browser session lacks valid auth cookies for [${missingServices.join(', ')}]`,
  };
}

export function evaluateCloudBackupRegression({ prevItem = null, currentReport = null, currentCookieCount = null, signedOut = false, force = false, ignoredPlatforms = [] } = {}) {
  if (force === true) {
    return { ok: true, bypassed: 'force', reasons: [] };
  }
  const ignoredSet = new Set(normalizeIgnoredPlatforms(ignoredPlatforms));
  const reasons = [];
  const rawCount = (currentCookieCount !== null && currentCookieCount !== undefined)
    ? Number(currentCookieCount)
    : Number(currentReport?.cookieCount ?? 0);
  const effectiveCount = Number.isFinite(rawCount) ? rawCount : 0;

  if (signedOut === true || currentReport?.googleSignedOut === true) {
    reasons.push('signed_out');
  }
  const broken = (Array.isArray(currentReport?.brokenPlatforms) ? currentReport.brokenPlatforms : [])
    .filter((p) => {
      const norm = normalizeServiceName(p);
      return !norm || !ignoredSet.has(norm);
    });
  if (broken.length > 0) {
    reasons.push(`broken_platforms:${broken.join(',')}`);
  }
  const prevCount = Number(prevItem?.cookieCount || 0);
  if (prevCount > 0 && effectiveCount === 0) {
    reasons.push('zero_cookies_regression');
  }
  const prevPlatforms = Array.isArray(prevItem?.platforms) ? prevItem.platforms : [];
  const curPlatformSet = new Set(
    (Array.isArray(currentReport?.platforms) ? currentReport.platforms : [])
      .map((p) => normalizeServiceName(p))
      .filter(Boolean),
  );
  const hasValidPrevPlatforms = prevPlatforms.some((p) => Boolean(normalizeServiceName(p)));
  if (hasValidPrevPlatforms && currentReport) {
    for (const p of prevPlatforms) {
      const normP = normalizeServiceName(p);
      if (!normP || ignoredSet.has(normP)) continue;
      if (!curPlatformSet.has(normP)) reasons.push(`lost_platform:${p}`);
    }
    if (curPlatformSet.size === 0 && reasons.length === 0) {
      reasons.push('all_platforms_lost');
    }
  }
  if (prevCount >= 20 && effectiveCount < Math.max(5, Math.floor(prevCount * 0.15))) {
    reasons.push(`cookie_cliff:${effectiveCount}/${prevCount}`);
  }

  if (reasons.length > 0) {
    return {
      ok: false,
      code: 'ERR_BACKUP_COOKIE_REGRESSION_BLOCKED',
      reasons,
      message: `ERR_BACKUP_COOKIE_REGRESSION_BLOCKED: Refusing to overwrite healthy backup (${reasons.join(', ')})`,
    };
  }
  return { ok: true, code: 'OK', reasons: [] };
}
