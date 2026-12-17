/**
 * Which build of the web app a page runs, and which one the server serves.
 *
 * The build output names its entry files with a content hash
 * (`main-ABCD1234.js`, `styles-EFGH5678.css`); `index.html` loads them. The
 * build's identity is the sorted list of these names: the server reads it
 * from its `index.html`, the page from the elements that loaded it. Any
 * change to the code changes the hash of `main` (it imports the hashed
 * chunks), any change to the global styles the hash of `styles`.
 */

/** An entry file of the build output, with its content hash. */
const ENTRY_FILE = /^(?:main|polyfills|styles)-[A-Za-z0-9_-]{8,}\.(?:js|css)$/;

/** `src` and `href` values in an HTML document. */
const REFERENCE = /\b(?:src|href)\s*=\s*["']([^"']+)["']/g;

/**
 * The build ID from the `src`/`href` values of a page's scripts and
 * stylesheets; `null` without hashed entry files (a development build,
 * whose names never change, so there is nothing to compare).
 */
export function webBuildId(references: readonly string[]): string | null {
  const entries = new Set<string>();
  for (const reference of references) {
    const name = reference.split(/[?#]/)[0].split('/').pop() ?? '';
    if (ENTRY_FILE.test(name)) {
      entries.add(name);
    }
  }
  return entries.size > 0 ? [...entries].sort().join(' ') : null;
}

/** The build ID of an `index.html`. */
export function webBuildIdOfHtml(html: string): string | null {
  return webBuildId([...html.matchAll(REFERENCE)].map((match) => match[1]));
}

/** Built files with a content hash in their name never change. */
export function isHashedAsset(pathname: string): boolean {
  return /-[A-Za-z0-9_-]{8}\.(js|css|woff2?|ttf)$/.test(pathname);
}
