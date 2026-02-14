#!/usr/bin/env node
// clone-config-v2.js — Declarative .openclaw config cloner
// Pure Node.js, zero external dependencies.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const process = require('node:process');

// ─────────────────────────────────────────────────────────────────────────────
// ANSI color helpers (no dependencies)
// ─────────────────────────────────────────────────────────────────────────────

const isTTY = process.stdout.isTTY;

const color = {
  reset:   isTTY ? '\x1b[0m'  : '',
  bold:    isTTY ? '\x1b[1m'  : '',
  dim:     isTTY ? '\x1b[2m'  : '',
  red:     isTTY ? '\x1b[31m' : '',
  green:   isTTY ? '\x1b[32m' : '',
  yellow:  isTTY ? '\x1b[33m' : '',
  blue:    isTTY ? '\x1b[34m' : '',
  cyan:    isTTY ? '\x1b[36m' : '',
  magenta: isTTY ? '\x1b[35m' : '',
};

function log(msg)     { console.log(msg); }
function info(msg)    { log(`${color.cyan}[INFO]${color.reset}  ${msg}`); }
function ok(msg)      { log(`${color.green}[OK]${color.reset}    ${msg}`); }
function warn(msg)    { log(`${color.yellow}[WARN]${color.reset}  ${msg}`); }
function skip(msg)    { log(`${color.dim}[SKIP]${color.reset}  ${msg}`); }
function err(msg)     { log(`${color.red}[ERR]${color.reset}   ${msg}`); }
function heading(msg) { log(`\n${color.bold}${color.blue}=== ${msg} ===${color.reset}`); }

// ─────────────────────────────────────────────────────────────────────────────
// Deep-merge utility
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Deep-merges `source` into `target`, returning a new object.
 * - Plain objects are recursively merged.
 * - Arrays and primitives from source overwrite target values.
 * - Keys present only in target are preserved.
 */
function deepMerge(target, source) {
  if (!isPlainObject(target) || !isPlainObject(source)) {
    return source;
  }

  const result = { ...target };

  for (const key of Object.keys(source)) {
    if (isPlainObject(source[key]) && isPlainObject(result[key])) {
      result[key] = deepMerge(result[key], source[key]);
    } else {
      result[key] = structuredCloneJSON(source[key]);
    }
  }

  return result;
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/** Deep-clone via JSON round-trip (sufficient for JSON config data). */
function structuredCloneJSON(val) {
  if (val === undefined) return undefined;
  return JSON.parse(JSON.stringify(val));
}

/**
 * Reads a nested value from an object using a dot-separated key path.
 * e.g. getNestedValue(obj, 'gateway.auth.token') => obj.gateway.auth.token
 */
function getNestedValue(obj, keyPath) {
  const keys = keyPath.split('.');
  let current = obj;
  for (const key of keys) {
    if (current == null || typeof current !== 'object') return undefined;
    current = current[key];
  }
  return current;
}

/**
 * Sets a nested value in an object using a dot-separated key path.
 * Creates intermediate objects as needed.
 * Returns a new object (does not mutate the original).
 */
function setNestedValue(obj, keyPath, value) {
  const result = structuredCloneJSON(obj);
  const keys = keyPath.split('.');
  let current = result;
  for (let i = 0; i < keys.length - 1; i++) {
    const key = keys[i];
    if (!isPlainObject(current[key])) {
      current[key] = {};
    }
    current = current[key];
  }
  current[keys[keys.length - 1]] = structuredCloneJSON(value);
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// File-system helpers
// ─────────────────────────────────────────────────────────────────────────────

function readJSON(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw);
}

function writeJSON(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function fileExists(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function dirExists(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

/** Check if a filename is a backup file (.bak, .bak.1, .bak.2, etc.) */
function isBackupFile(name) {
  return /\.bak(\.\d+)?$/.test(name);
}

/**
 * Recursively copy a directory, skipping backup files.
 * Creates the destination directory if it does not exist.
 */
function copyDirRecursive(srcDir, destDir, stats) {
  if (!dirExists(srcDir)) {
    warn(`Source directory does not exist, skipping: ${srcDir}`);
    return;
  }

  fs.mkdirSync(destDir, { recursive: true });

  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (isBackupFile(entry.name)) {
      stats.skipped.push(path.join(srcDir, entry.name));
      continue;
    }

    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);

    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath, stats);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
      stats.copied.push(destPath);
    }
  }
}

/**
 * Copy a single file from src to dest.
 * Creates parent directories as needed.
 */
function copySingleFile(srcPath, destPath, stats) {
  if (!fileExists(srcPath)) {
    warn(`Source file does not exist, skipping: ${srcPath}`);
    stats.warnings.push(`Missing source: ${srcPath}`);
    return;
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.copyFileSync(srcPath, destPath);
  stats.copied.push(destPath);
}

// ─────────────────────────────────────────────────────────────────────────────
// Declarative rule definitions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Each rule is an object with:
 *   type: 'copy-dir' | 'copy-file' | 'copy-glob'
 *   src: relative path from .openclaw root (source)
 *   dest: relative path from .openclaw root (target) — defaults to src if omitted
 *   glob: (for copy-glob) file pattern to match
 *   description: human-readable label
 */
const COPY_RULES = [
  {
    type: 'copy-dir',
    src: 'identity',
    description: 'Identity directory (device keys)',
  },
  {
    type: 'copy-dir',
    src: 'devices',
    description: 'Devices directory (paired/pending)',
  },
  {
    type: 'copy-file',
    src: 'agents/main/agent/auth-profiles.json',
    description: 'Agent auth profiles',
  },
  {
    type: 'copy-file',
    src: 'agents/main/agent/auth.json',
    description: 'Agent auth credentials',
  },
  {
    type: 'copy-file',
    src: 'agents/main/agent/models.json',
    description: 'Agent model providers',
  },
  {
    type: 'copy-glob',
    src: 'workspace',
    glob: '*.md',
    description: 'Workspace markdown files',
  },
];

/**
 * Keys to deep-merge from source openclaw.json into target openclaw.json.
 * Each entry is a dot-separated key path. Top-level keys overwrite; nested
 * paths are set surgically.
 */
const MERGE_KEYS = [
  { path: 'auth',                   description: 'Auth provider profiles' },
  { path: 'tools',                  description: 'Tool configs (Brave, web fetch)' },
  { path: 'models',                 description: 'Custom model providers' },
  { path: 'agents.defaults.model',  description: 'Primary model + fallbacks' },
  { path: 'agents.defaults.models', description: 'Model registry (aliases)' },
  { path: 'gateway.auth.token',     description: 'Gateway auth token' },
];

/**
 * Directories and files to always skip.
 * These are relative to the .openclaw root.
 */
const SKIP_DIRS = new Set([
  'credentials',
  'agents/main/sessions',
  'logs',
  'cron',
  'canvas',
  'completions',
]);

const SKIP_FILES = new Set([
  'update-check.json',
]);

/** Keys in openclaw.json that must never be merged from source. */
const NEVER_MERGE_KEYS = new Set([
  'channels',
  'plugins',
]);

// ─────────────────────────────────────────────────────────────────────────────
// Argument parsing & validation
// ─────────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = argv.slice(2);
  const flags = {
    dryRun: false,
    help: false,
  };
  const positional = [];

  for (const arg of args) {
    if (arg === '--dry-run') {
      flags.dryRun = true;
    } else if (arg === '--help' || arg === '-h') {
      flags.help = true;
    } else if (arg.startsWith('-')) {
      err(`Unknown flag: ${arg}`);
      process.exit(1);
    } else {
      positional.push(arg);
    }
  }

  return { positional, flags };
}

function printUsage() {
  log(`
${color.bold}Usage:${color.reset}
  node src/clone-config-v2.js <source-.openclaw-path> <target-.openclaw-path> [--dry-run]

${color.bold}Description:${color.reset}
  Clones .openclaw bot configuration from a fully-configured source bot to a
  raw/fresh target bot. Copies identity, devices, auth profiles, workspace docs,
  and deep-merges selected keys into the target's openclaw.json.

${color.bold}Options:${color.reset}
  --dry-run    Preview all changes without writing to disk
  --help, -h   Show this help message

${color.bold}Examples:${color.reset}
  node src/clone-config-v2.js Bot-initial/.openclaw Bot-raw/.openclaw
  node src/clone-config-v2.js /bots/source/.openclaw /bots/target/.openclaw --dry-run
`);
}

function validatePaths(sourcePath, targetPath) {
  const errors = [];

  const resolvedSource = path.resolve(sourcePath);
  const resolvedTarget = path.resolve(targetPath);

  if (!dirExists(resolvedSource)) {
    errors.push(`Source path does not exist or is not a directory: ${resolvedSource}`);
  }

  if (!fileExists(path.join(resolvedSource, 'openclaw.json'))) {
    errors.push(`Source openclaw.json not found at: ${path.join(resolvedSource, 'openclaw.json')}`);
  }

  // Target directory will be created if it doesn't exist, but its parent must exist.
  const targetParent = path.dirname(resolvedTarget);
  if (!dirExists(targetParent)) {
    errors.push(`Target parent directory does not exist: ${targetParent}`);
  }

  return { resolvedSource, resolvedTarget, errors };
}

// ─────────────────────────────────────────────────────────────────────────────
// Core cloning engine
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Compute the set of channel directory names to skip,
 * derived from source openclaw.json channels config.
 */
function getChannelDirNames(sourceConfig) {
  if (!sourceConfig.channels || typeof sourceConfig.channels !== 'object') {
    return new Set();
  }
  return new Set(Object.keys(sourceConfig.channels));
}

/**
 * Execute a single copy rule.
 */
function executeCopyRule(rule, sourcePath, targetPath, stats, dryRun) {
  const srcFull = path.join(sourcePath, rule.src);
  const destFull = path.join(targetPath, rule.dest || rule.src);

  switch (rule.type) {
    case 'copy-dir': {
      if (!dirExists(srcFull)) {
        warn(`${rule.description}: source dir missing (${srcFull})`);
        stats.warnings.push(`Missing source dir: ${rule.src}`);
        return;
      }
      if (dryRun) {
        info(`[DRY RUN] Would copy directory: ${rule.src}/ -> ${rule.dest || rule.src}/`);
        // Count files that would be copied
        const count = countFilesRecursive(srcFull);
        info(`  (${count} file(s))`);
        return;
      }
      copyDirRecursive(srcFull, destFull, stats);
      ok(`${rule.description}: ${rule.src}/`);
      break;
    }

    case 'copy-file': {
      if (!fileExists(srcFull)) {
        warn(`${rule.description}: source file missing (${srcFull})`);
        stats.warnings.push(`Missing source file: ${rule.src}`);
        return;
      }
      if (dryRun) {
        info(`[DRY RUN] Would copy file: ${rule.src}`);
        return;
      }
      copySingleFile(srcFull, destFull, stats);
      ok(`${rule.description}: ${rule.src}`);
      break;
    }

    case 'copy-glob': {
      if (!dirExists(srcFull)) {
        warn(`${rule.description}: source dir missing (${srcFull})`);
        stats.warnings.push(`Missing source dir: ${rule.src}`);
        return;
      }
      const pattern = rule.glob || '*';
      const entries = fs.readdirSync(srcFull, { withFileTypes: true });
      let matchCount = 0;
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (isBackupFile(entry.name)) continue;
        if (!matchesGlob(entry.name, pattern)) continue;

        const srcFile = path.join(srcFull, entry.name);
        const destFile = path.join(destFull, entry.name);

        if (dryRun) {
          info(`[DRY RUN] Would copy: ${rule.src}/${entry.name}`);
        } else {
          fs.mkdirSync(destFull, { recursive: true });
          fs.copyFileSync(srcFile, destFile);
          stats.copied.push(destFile);
        }
        matchCount++;
      }
      if (!dryRun && matchCount > 0) {
        ok(`${rule.description}: ${matchCount} file(s) from ${rule.src}/`);
      }
      break;
    }

    default:
      warn(`Unknown rule type: ${rule.type}`);
  }
}

/**
 * Minimal glob matcher supporting only *.ext patterns.
 * Sufficient for our use case (*.md, *.json).
 */
function matchesGlob(filename, pattern) {
  if (pattern === '*') return true;
  if (pattern.startsWith('*.')) {
    const ext = pattern.slice(1); // e.g. '.md'
    return filename.endsWith(ext);
  }
  return filename === pattern;
}

/** Count files recursively in a directory (excluding backup files). */
function countFilesRecursive(dirPath) {
  let count = 0;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (isBackupFile(entry.name)) continue;
    if (entry.isDirectory()) {
      count += countFilesRecursive(path.join(dirPath, entry.name));
    } else if (entry.isFile()) {
      count++;
    }
  }
  return count;
}

/**
 * Perform the openclaw.json merge operation.
 * Reads both source and target configs, merges specified keys,
 * and writes the result back to the target.
 */
function mergeOpenclawConfig(sourcePath, targetPath, stats, dryRun) {
  const sourceConfigPath = path.join(sourcePath, 'openclaw.json');
  const targetConfigPath = path.join(targetPath, 'openclaw.json');

  const sourceConfig = readJSON(sourceConfigPath);

  // If the target openclaw.json doesn't exist yet, start with an empty object
  let targetConfig = {};
  if (fileExists(targetConfigPath)) {
    targetConfig = readJSON(targetConfigPath);
  } else {
    warn('Target openclaw.json not found; starting from empty config.');
  }

  let mergedConfig = structuredCloneJSON(targetConfig);

  for (const mergeKey of MERGE_KEYS) {
    const sourceValue = getNestedValue(sourceConfig, mergeKey.path);

    if (sourceValue === undefined) {
      skip(`Merge key '${mergeKey.path}': not present in source`);
      stats.mergeSkipped.push(mergeKey.path);
      continue;
    }

    if (dryRun) {
      const currentValue = getNestedValue(mergedConfig, mergeKey.path);
      const label = currentValue === undefined ? 'SET' : 'OVERWRITE';
      info(`[DRY RUN] Would ${label} '${mergeKey.path}': ${mergeKey.description}`);
      continue;
    }

    mergedConfig = setNestedValue(mergedConfig, mergeKey.path, sourceValue);
    stats.merged.push(mergeKey.path);
    ok(`Merged '${mergeKey.path}': ${mergeKey.description}`);
  }

  // Verify never-merge keys are untouched
  for (const neverKey of NEVER_MERGE_KEYS) {
    if (getNestedValue(sourceConfig, neverKey) !== undefined) {
      skip(`Excluded '${neverKey}' from merge (never-copy policy)`);
    }
  }

  if (!dryRun) {
    writeJSON(targetConfigPath, mergedConfig);
    ok(`Wrote merged openclaw.json`);
  }

  return sourceConfig;
}

// ─────────────────────────────────────────────────────────────────────────────
// Summary reporter
// ─────────────────────────────────────────────────────────────────────────────

function printSummary(stats, dryRun) {
  heading(dryRun ? 'DRY RUN SUMMARY' : 'CLONE SUMMARY');

  const label = dryRun ? 'Would copy' : 'Files copied';
  log(`  ${color.green}${label}:${color.reset}           ${stats.copied.length}`);
  log(`  ${color.cyan}Keys merged:${color.reset}           ${stats.merged.length}`);
  log(`  ${color.dim}Merge keys skipped:${color.reset}    ${stats.mergeSkipped.length}`);
  log(`  ${color.dim}Backup files skipped:${color.reset}  ${stats.skipped.length}`);

  if (stats.warnings.length > 0) {
    log(`  ${color.yellow}Warnings:${color.reset}              ${stats.warnings.length}`);
    for (const w of stats.warnings) {
      log(`    ${color.yellow}-${color.reset} ${w}`);
    }
  }

  if (stats.channelDirsSkipped.length > 0) {
    log(`  ${color.dim}Channel dirs skipped:${color.reset}  ${stats.channelDirsSkipped.join(', ')}`);
  }

  log('');
  if (dryRun) {
    log(`${color.magenta}${color.bold}No changes were written (dry run mode).${color.reset}`);
  } else {
    log(`${color.green}${color.bold}Clone complete.${color.reset}`);
  }
  log('');
}

// ─────────────────────────────────────────────────────────────────────────────
// Main orchestrator
// ─────────────────────────────────────────────────────────────────────────────

function main() {
  const { positional, flags } = parseArgs(process.argv);

  if (flags.help) {
    printUsage();
    process.exit(0);
  }

  if (positional.length !== 2) {
    err('Expected exactly 2 arguments: <source-.openclaw-path> <target-.openclaw-path>');
    log('');
    printUsage();
    process.exit(1);
  }

  const [rawSource, rawTarget] = positional;
  const { resolvedSource, resolvedTarget, errors } = validatePaths(rawSource, rawTarget);

  if (errors.length > 0) {
    for (const e of errors) err(e);
    process.exit(1);
  }

  const dryRun = flags.dryRun;

  heading(dryRun ? 'OPENCLAW CONFIG CLONE (DRY RUN)' : 'OPENCLAW CONFIG CLONE');
  info(`Source: ${resolvedSource}`);
  info(`Target: ${resolvedTarget}`);
  if (dryRun) {
    log(`${color.magenta}${color.bold}  -- DRY RUN: no files will be modified --${color.reset}`);
  }

  // Ensure target directory exists
  if (!dirExists(resolvedTarget)) {
    if (dryRun) {
      info(`[DRY RUN] Would create target directory: ${resolvedTarget}`);
    } else {
      fs.mkdirSync(resolvedTarget, { recursive: true });
      info(`Created target directory: ${resolvedTarget}`);
    }
  }

  // Stats accumulator
  const stats = {
    copied: [],
    merged: [],
    mergeSkipped: [],
    skipped: [],
    warnings: [],
    channelDirsSkipped: [],
  };

  // ── Phase 1: Merge openclaw.json ──────────────────────────────────────────
  heading('Phase 1: Merge openclaw.json');
  const sourceConfig = mergeOpenclawConfig(resolvedSource, resolvedTarget, stats, dryRun);

  // Determine channel directories to skip
  const channelDirNames = getChannelDirNames(sourceConfig);
  if (channelDirNames.size > 0) {
    info(`Channel directories that will be skipped: ${[...channelDirNames].join(', ')}`);
  }

  // ── Phase 2: Execute declarative copy rules ───────────────────────────────
  heading('Phase 2: Copy files & directories');

  for (const rule of COPY_RULES) {
    // Check if this rule's source directory is a channel dir (should be skipped)
    const topLevelDir = rule.src.split('/')[0];
    if (channelDirNames.has(topLevelDir)) {
      skip(`${rule.description}: '${rule.src}' matches channel directory '${topLevelDir}'`);
      stats.channelDirsSkipped.push(rule.src);
      continue;
    }

    // Check if this rule targets a known skip directory
    if (SKIP_DIRS.has(rule.src)) {
      skip(`${rule.description}: '${rule.src}' is in skip list`);
      continue;
    }

    // Check if this rule targets a known skip file
    const basename = path.basename(rule.src);
    if (SKIP_FILES.has(basename)) {
      skip(`${rule.description}: '${basename}' is in skip file list`);
      continue;
    }

    executeCopyRule(rule, resolvedSource, resolvedTarget, stats, dryRun);
  }

  // ── Phase 3: Log skipped items for transparency ──────────────────────────
  heading('Phase 3: Skipped items');

  for (const skipDir of SKIP_DIRS) {
    const fullPath = path.join(resolvedSource, skipDir);
    if (dirExists(fullPath)) {
      skip(`Directory: ${skipDir}/`);
    }
  }

  for (const skipFile of SKIP_FILES) {
    const fullPath = path.join(resolvedSource, skipFile);
    if (fileExists(fullPath)) {
      skip(`File: ${skipFile}`);
    }
  }

  for (const chanDir of channelDirNames) {
    const fullPath = path.join(resolvedSource, chanDir);
    if (dirExists(fullPath)) {
      skip(`Channel directory: ${chanDir}/`);
      stats.channelDirsSkipped.push(chanDir);
    }
  }

  for (const neverKey of NEVER_MERGE_KEYS) {
    skip(`openclaw.json key: '${neverKey}' (never-merge policy)`);
  }

  // ── Summary ──────────────────────────────────────────────────────────────
  printSummary(stats, dryRun);
}

// ─────────────────────────────────────────────────────────────────────────────
// Entry point
// ─────────────────────────────────────────────────────────────────────────────

try {
  main();
} catch (error) {
  err(`Fatal error: ${error.message}`);
  if (process.env.DEBUG) {
    console.error(error.stack);
  }
  process.exit(2);
}
