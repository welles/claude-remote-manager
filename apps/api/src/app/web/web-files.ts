import { createHash } from 'node:crypto';
import { readFileSync, statSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ServeStaticModuleOptions } from '@nestjs/serve-static';
import {
  isHashedAsset,
  webBuildIdOfHtml,
} from '@claude-remote-manager/shared-types';

/** Hashed files: a new build has new names, so they never change. */
export const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
/** Everything else: the browser asks every time (a cheap 304 if unchanged). */
export const REVALIDATE_CACHE_CONTROL = 'no-cache';

/**
 * The built web app the API serves (`WEB_ROOT`), and how browsers may cache
 * it.
 *
 * Express validates cached files by size and modification time only. In the
 * Nix store every file is dated 1970, and `index.html` and `sw.js` often keep
 * their size from one build to the next: the browser asked whether its
 * `index.html` was still current, got `304 Not Modified` and kept starting
 * the old build until its cache was cleared. Files without a hash in their
 * name therefore get an ETag from their content and must be revalidated on
 * every use; hashed files are cached for good.
 *
 * The app's routes (deep links) still send `Last-Modified: 1970` (the
 * fallback of `@nestjs/serve-static` ignores `lastModified: false`), and
 * Cloudflare drops ETags when it changes HTML on the way (e.g. Email
 * Obfuscation). A browser that then revalidates by date only would get a
 * 304 again: for these files the date is not asked at all.
 */
export class WebFiles {
  private readonly etags = new Map<string, { key: string; etag: string }>();
  private build: { key: string; id: string | null } | null = null;

  /** `root`: the directory with the built app, `null` when none is served. */
  constructor(readonly root: string | null) {}

  /** Options of `ServeStaticModule` for the app (see AppModule). */
  serveOptions(): ServeStaticModuleOptions {
    return {
      rootPath: this.root ?? undefined,
      exclude: ['/api/{*path}'],
      serveStaticOptions: {
        lastModified: false,
        setHeaders: this.setHeaders,
      },
    };
  }

  /** `setHeaders` of the static file serving (also for the app's routes). */
  readonly setHeaders = (
    response: ServerResponse,
    path: string,
    stat: Stats,
  ): void => {
    if (isHashedAsset(path)) {
      response.setHeader('Cache-Control', IMMUTABLE_CACHE_CONTROL);
      return;
    }
    response.setHeader('Cache-Control', REVALIDATE_CACHE_CONTROL);
    // Runs before `send` decides on a 304; the date says nothing here.
    const request = (response as { req?: IncomingMessage }).req;
    delete request?.headers['if-modified-since'];
    const etag = this.contentEtag(path, stat);
    if (etag) {
      // `send` keeps an ETag that is already set instead of its own.
      response.setHeader('ETag', etag);
    }
  };

  /**
   * The build of the app served now (see `webBuildId`); read again when
   * `index.html` changes (a development build rebuilt in place).
   */
  currentBuild(): string | null {
    if (!this.root) {
      return null;
    }
    const path = join(this.root, 'index.html');
    try {
      const key = statKey(statSync(path));
      if (this.build?.key !== key) {
        this.build = { key, id: webBuildIdOfHtml(readFileSync(path, 'utf8')) };
      }
      return this.build.id;
    } catch {
      return null;
    }
  }

  private contentEtag(path: string, stat: Stats): string | null {
    const key = statKey(stat);
    const known = this.etags.get(path);
    if (known?.key === key) {
      return known.etag;
    }
    try {
      const hash = createHash('sha256')
        .update(readFileSync(path))
        .digest('base64url')
        .slice(0, 27);
      const etag = `"${hash}"`;
      this.etags.set(path, { key, etag });
      return etag;
    } catch {
      return null;
    }
  }
}

function statKey(stat: Stats): string {
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}
