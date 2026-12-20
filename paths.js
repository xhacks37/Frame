'use strict';
/*
 * paths.js — single source of truth for the app's writable data root.
 *
 * Normal `node server.js` runs: DATA_DIR = this file's directory (the repo /
 * app dir) — identical behaviour to before packaging existed, so frames and
 * dev machines are untouched by the change.
 *
 * Packaged binary (@yao-pkg/pkg, process.pkg is set): __dirname points inside
 * pkg's read-only in-memory snapshot, while the real data (photos/,
 * .env, design-notes.json) lives next to the executable. DATA_DIR
 * resolves there instead, so a frame can run ./photo-frame with its photos
 * directory right beside it — no environment variable needed.
 */
const path = require('path');

const DATA_DIR = process.pkg ? path.dirname(process.execPath) : __dirname;

module.exports = { DATA_DIR };