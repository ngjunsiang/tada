/**
 * §12.2 `app://<slug>` privileged scheme: one declared local origin —
 * a custom standard scheme (secure context + SW-capable) with ZERO open
 * loopback TCP ports. Registration MUST happen before `app.whenReady()`;
 * the handler serves the web bundle read-only from the dist directory.
 */
import { readFile } from 'node:fs/promises';
import * as nodePath from 'node:path';

import type {
  ElectronProtocol,
  ElectronProtocolRequest,
} from './electron-types.js';

export interface ResolvedStaticAsset {
  /** Absolute path inside distDir (path-traversal rejected). */
  filePath: string;
  mimeType: string;
  cacheControl: string;
  /** true when the request was extension-less and fell back to index.html. */
  spaFallback: boolean;
}

/**
 * Exact MIME whitelist. Fail closed: any extension outside this map is a
 * 404 — the shell serves a known bundle, never arbitrary files.
 */
const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
};

const DEFAULT_SCHEME = 'app';

/**
 * Register the privileged scheme. MUST run before `app.whenReady()` (§12.2):
 * standard + secure (secure context / window.isSecureContext === true),
 * supportFetchAPI + corsEnabled so the page can talk to the MemoGarden API.
 */
export function registerAppScheme(
  protocol: ElectronProtocol,
  scheme: string = DEFAULT_SCHEME,
): void {
  if (typeof protocol.registerSchemesAsPrivileged !== 'function') {
    throw new Error(
      'registerAppScheme: protocol.registerSchemesAsPrivileged is unavailable — ' +
        'the privileged scheme MUST be registered before app.whenReady() (§12.2)',
    );
  }
  protocol.registerSchemesAsPrivileged([
    {
      scheme,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
      },
    },
  ]);
}

function normalizeExpectedHost(expectedHost: string): string {
  // Accept both a bare host name and the origin form (scheme://host).
  return expectedHost
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/\/.*$/, '')
    .toLowerCase();
}

const EXT_RE = /\.[a-zA-Z0-9]+$/;

/**
 * Pure, testable resolver: map an `app://host/path` request URL to a file
 * inside `distDir`.
 *
 * - host mismatch → null (clean 404)
 * - path traversal in ANY encoding (../, %2e%2e, backslash, NUL) → null
 * - extension-less path (SPA route) → distDir/index.html fallback
 * - unknown extension → null (MIME whitelist is fail closed)
 * - `.html` gets `Cache-Control: no-cache`; other assets cache short.
 */
export function resolveStaticAsset(
  distDir: string,
  requestUrl: string,
  expectedHost: string,
): ResolvedStaticAsset | null {
  const root = nodePath.resolve(distDir);
  const expected = normalizeExpectedHost(expectedHost);
  let parsed: URL;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return null;
  }
  if ((parsed.hostname || '').toLowerCase() !== expected) {
    return null;
  }
  let pathname: string;
  try {
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (pathname.includes('\0') || pathname.includes('\\')) return null;
  const segments = pathname
    .split('/')
    .filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    return null;
  }
  const last = segments[segments.length - 1];
  const hasExtension = segments.length > 0 && EXT_RE.test(last);
  let relative: string[];
  let spaFallback = false;
  if (!hasExtension) {
    relative = ['index.html'];
    spaFallback = true;
  } else {
    relative = segments;
  }
  const filePath = nodePath.resolve(root, ...relative);
  // Defense in depth: even with '..' segments rejected above, never let the
  // resolved path escape distDir.
  const rootPrefix = root.endsWith(nodePath.sep) ? root : root + nodePath.sep;
  if (filePath !== root && !filePath.startsWith(rootPrefix)) return null;
  const ext = nodePath.extname(filePath).toLowerCase();
  const mimeType = MIME_BY_EXT[ext];
  if (!mimeType) return null;
  return {
    filePath,
    mimeType,
    cacheControl: ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    spaFallback,
  };
}

export interface AppProtocolHandlerOptions {
  distDir: string;
  slug: string;
  scheme?: string;
}

function notFound(): Response {
  return new Response('not found\n', {
    status: 404,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

/**
 * Install the read-only static handler for `scheme://slug/...` (after
 * ready). Purely serves files under distDir; nothing writable, no fetch
 * handler, no secrets.
 */
export function installAppProtocolHandler(
  protocol: ElectronProtocol,
  opts: AppProtocolHandlerOptions,
): void {
  const scheme = opts.scheme ?? DEFAULT_SCHEME;
  protocol.handle(scheme, async (request: ElectronProtocolRequest) => {
    const resolved = resolveStaticAsset(opts.distDir, request.url, opts.slug);
    if (!resolved) return notFound();
    let data: Buffer;
    try {
      data = await readFile(resolved.filePath);
    } catch {
      return notFound();
    }
    return new Response(new Uint8Array(data), {
      status: 200,
      headers: {
        'Content-Type': resolved.mimeType,
        'Cache-Control': resolved.cacheControl,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });
}
