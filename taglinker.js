'use strict';
/*
 * Tag linker — multi-folder photos without duplicate copies.
 *
 * Convention: a directory whose name contains a comma declares tag folders,
 * e.g.  photos/holidays/christmas/1991/craig,erin/photo.jpg
 * A space inside one of the comma-separated tags nests it ("christmas 1999,craig"
 * -> .../christmas/1999 and .../craig); spaces only act inside comma-named
 * bundles, so ordinary folder names containing spaces are untouched.
 * When found, the linker hard-links photo.jpg into every tag folder
 * (.../1991/craig and .../1991/erin, created if missing), deletes the source
 * copy from the bundle folder, and removes the now-empty bundle directory.
 * One physical file exists on disk no matter how many folders reference it.
 *
 * Why a server-side linker: Windows/SMB clients cannot create hard links (or
 * symlinks) themselves, so Samba is only the delivery channel — drop images
 * into the comma-named folder and this poll (2 s, plus a boot sweep) does the
 * rest. Hard links are used because they are indistinguishable from regular
 * files to every SMB client: deleting one copy in Explorer just unlinks that
 * name and can never touch the other copies.
 *
 * A file whose mtime is fresher than MIN_AGE_MS is skipped so a still-arriving
 * SMB transfer is never linked half-written; it links on the next sweep once
 * quiet. Any failure (missing tag folder, name conflict in a tag folder) leaves
 * the source copy untouched in the bundle — nothing is ever lost, and the sweep
 * self-heals once the conflicting target is cleared.
 *
 * Bundle directories are plumbing: server.js excludes any directory whose name
 * contains a comma from the folder tree, playback and the filter UI, so bundles
 * never surface in the app. See README ("Tag-drop folders").
 */
const fs = require('fs');
const path = require('path');

const POLL_MS = 2000;          // sweep cadence
const MIN_AGE_MS = 2000;       // skip files written more recently than this
const MAX_SEGMENT_LEN = 120;   // per name segment inside a tag path
const MAX_TAG_DEPTH = 8;       // nesting cap ("a b c" -> a/b/c)
const MAX_DEPTH = 32;          // tree-walk recursion guard
// Characters Windows/Samba reject in names (control chars + <>:"|?* and \x7f).
const ILLEGAL_NAME_RE = new RegExp('[\\x00-\\x1f<>:"|?*' + String.fromCharCode(127) + ']');

// One source of truth for image extensions; server.js imports this too.
const ALLOWED_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);

function isTagBundleDirName(name) {
  return typeof name === 'string' && name.indexOf(',') !== -1;
}

// Parse a bundle directory name into tag paths. Commas split tags; within a tag,
// whitespace nests it ("christmas 1999" -> "christmas/1999"). Returns null when
// unusable (no usable tags, or any segment invalid).
function sanitizeTags(raw) {
  const out = [];
  for (const part of String(raw).split(',')) {
    let t = part.trim();
    if (!t) continue;                    // ignore empty segments ("a,,b")
    let tagPath = '';
    let depth = 0;
    for (const seg of t.split(/\s+/)) {  // space-separated segments nest the tag
      if (!seg) continue;
      depth++;
      if (/^\.*$/.test(seg)) return null;   // ".", "..", etc. garbage
      if (seg.includes('/') || seg.includes('\\')) return null;
      if (ILLEGAL_NAME_RE.test(seg) || seg.length > MAX_SEGMENT_LEN) return null;
      tagPath += '/' + seg;
    }
    if (!tagPath) continue;              // nothing usable in this token
    if (depth > MAX_TAG_DEPTH) return null;
    out.push(tagPath.slice(1));          // drop the leading "/"
  }
  const uniq = [...new Set(out)];
  return uniq.length ? uniq : null;
}

class TagLinker {
  constructor(photosDir, opts) {
    opts = opts || {};
    this.root = photosDir;
    this.pollMs = Number(opts.pollMs) > 0 ? Number(opts.pollMs) : POLL_MS;
    this.onActed = typeof opts.onActed === 'function' ? opts.onActed : null;
    this.timer = null;
    this.loggedWarn = new Set();   // log each distinct warning at most once per session
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.run(false), this.pollMs);
    // Boot sweep a tick after module load finishes, so synchronous callbacks
    // registered by the caller are safe to fire.
    setImmediate(() => this.run(true));
    console.log('[taglinker] watching ' + this.root + ' for tag-drop folders (every ' + this.pollMs + ' ms)');
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  // One pass: collect every bundle directory in the tree, then process them.
  // Returns the number of source files linked away. Exposed for testing.
  sweepOnce() {
    const bundles = [];
    this.collectBundles(this.root, '', bundles, 0);
    let acted = 0;
    for (const rel of bundles) acted += this.processBundle(rel);
    return acted;
  }

  run(boot) {
    const acted = this.sweepOnce();
    if (acted > 0 && this.onActed) this.onActed();
  }

  // Find every directory whose name contains a comma, at any depth. Bundles are
  // not descended into: their files are linked away by processBundle.
  collectBundles(dirAbs, relPrefix, out, depth) {
    if (depth > MAX_DEPTH) return;
    let entries;
    try { entries = fs.readdirSync(dirAbs, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const rel = relPrefix ? relPrefix + '/' + ent.name : ent.name;
      if (isTagBundleDirName(ent.name)) { out.push(rel); continue; }
      this.collectBundles(path.join(dirAbs, ent.name), rel, out, depth + 1);
    }
  }

  processBundle(rel) {
    const abs = path.join(this.root, rel);
    let st;
    try { st = fs.lstatSync(abs); } catch (e) { return 0; }   // vanished / became a file
    if (!st.isDirectory()) return 0;

    const tags = sanitizeTags(path.basename(rel));
    if (!tags) {
      this.warnOnce('badname:' + rel, 'invalid tag-folder name "' + rel + '" — ignored');
      return 0;
    }

    let files;
    try { files = fs.readdirSync(abs); } catch (e) { return 0; }
    let linked = 0;
    for (const f of files) {
      const fAbs = path.join(abs, f);
      let fst;
      try { fst = fs.lstatSync(fAbs); } catch (e) { continue; }
      if (!fst.isFile()) continue;                     // keep the bundle alive
      if (!ALLOWED_EXTS.has(path.extname(f).toLowerCase())) {
        this.warnOnce('unsupported:' + fAbs, 'ignoring non-image "' + f + '" in tag folder "' + rel + '"');
        continue;
      }
      if (Date.now() - fst.mtimeMs < MIN_AGE_MS) continue;   // still arriving over SMB
      if (this.linkInto(fAbs, fst, tags, f, path.dirname(abs))) linked++;
    }

    let left;
    try { left = fs.readdirSync(abs); } catch (e) { return 0; }
    if (left.length === 0) {
      try { fs.rmdirSync(abs); this.info('removed empty tag folder "' + rel + '"'); } catch (e) { /* race; next sweep */ }
    }
    return linked;
  }

  // Hard-link one source file into every tag folder of its bundle. Returns true
  // only when all tags succeeded AND the source copy was removed; on any failure
  // the source stays in place (self-heals on a later sweep once conflicts clear).
  // baseDir is the bundle folder's parent: tag folders are its siblings
  // (".../1991/craig,erin" -> ".../1991/craig" and ".../1991/erin"). Tags were
  // sanitized to plain name segments joined with "/" (nesting), so they cannot
  // escape baseDir — verified anyway before anything is written.
  linkInto(fAbs, fst, tags, name, baseDir) {
    for (const tag of tags) {
      const tagDir = path.join(baseDir, tag);
      if (!path.resolve(tagDir).startsWith(path.resolve(baseDir))) return false;   // defense in depth
      const target = path.join(tagDir, name);
      try { fs.mkdirSync(tagDir, { recursive: true }); } catch (e) {
        this.warnOnce('mktag:' + tagDir, 'cannot create tag folder "' + tag + '" (' + e.message + ')');
        return false;
      }

      let tst = null;
      try { tst = fs.lstatSync(target); } catch (e) {
        if (e.code !== 'ENOENT') {
          this.warnOnce('lstat:' + target, 'cannot stat "' + name + '" in "' + tag + '" (' + e.message + ')');
          return false;
        }
      }
      if (tst) {
        if (tst.isSymbolicLink()) {
          try { fs.unlinkSync(target); } catch (e) {
            this.warnOnce('rmlink:' + target, 'cannot remove stale symlink "' + name + '" in "' + tag + '" (' + e.message + ')');
            return false;
          }
        } else if (tst.dev === fst.dev && tst.ino === fst.ino) {
          continue;   // that tag folder already points at this same file
        } else {
          this.warnOnce('conflict:' + target,
            '"' + name + '" in "' + tag + '" is a different file — photo left in bundle (clear the conflict to resume linking)');
          return false;
        }
      }

      try { fs.linkSync(fAbs, target); } catch (e) {
        if (e.code === 'EEXIST') {
          this.warnOnce('exists:' + target, '"' + name + '" appeared in "' + tag + '" while linking');
          return false;
        }
        this.warnOnce('link:' + target, 'cannot hard-link "' + name + '" into "' + tag + '" (' + e.message + ')');
        return false;
      }
    }

    try { fs.unlinkSync(fAbs); } catch (e) {
      this.warnOnce('unlink:' + fAbs, 'cannot remove source copy of "' + name + '" (' + e.message + ')');
      return false;
    }
    this.info('linked "' + path.relative(this.root, fAbs) + '" into [' + tags.join(', ') + ']');
    return true;
  }

  warnOnce(key, msg) {
    if (this.loggedWarn.has(key)) return;
    this.loggedWarn.add(key);
    console.warn('[taglinker] ' + msg);
  }

  info(msg) { console.log('[taglinker] ' + msg); }
}

module.exports = { TagLinker, isTagBundleDirName, sanitizeTags, ALLOWED_EXTS, POLL_MS };
