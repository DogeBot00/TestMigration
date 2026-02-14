#!/usr/bin/env node

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const process = require('node:process');

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Read and parse a JSON file. Returns null on any error. */
function readJSON(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/** Write an object as pretty-printed JSON. Creates parent dirs as needed. */
function writeJSON(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

/** Copy a single file, creating parent dirs as needed. */
function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

/** Returns true if `name` matches a .bak or .bak.N pattern. */
function isBackupFile(name) {
  return /\.bak(\.\d+)?$/.test(name);
}

/**
 * Recursively copy a directory from src to dest.
 * Skips backup files (.bak, .bak.N).
 * Returns an array of copied relative paths.
 */
function copyDirRecursive(src, dest) {
  const copied = [];
  if (!fs.existsSync(src)) return copied;

  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    if (isBackupFile(entry.name)) continue;

    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);

    if (entry.isDirectory()) {
      copied.push(...copyDirRecursive(srcPath, destPath));
    } else {
      copyFile(srcPath, destPath);
      copied.push(destPath);
    }
  }
  return copied;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  const args = process.argv.slice(2);

  if (args.length < 2) {
    console.error('Usage: clone-config-v1.js <source-.openclaw-path> <target-.openclaw-path>');
    process.exit(1);
  }

  const sourcePath = path.resolve(args[0]);
  const targetPath = path.resolve(args[1]);

  // --- Validate paths ---
  for (const [label, p] of [['Source', sourcePath], ['Target', targetPath]]) {
    if (!fs.existsSync(p)) {
      console.error(`${label} path does not exist: ${p}`);
      process.exit(1);
    }
    if (!fs.statSync(p).isDirectory()) {
      console.error(`${label} path is not a directory: ${p}`);
      process.exit(1);
    }
  }

  // Tracking counters
  const stats = { copied: [], merged: [], skipped: [] };

  // ---------------------------------------------------------------------------
  // Read source openclaw.json to determine channel dirs to skip
  // ---------------------------------------------------------------------------
  const sourceOpenclawPath = path.join(sourcePath, 'openclaw.json');
  const sourceOpenclaw = readJSON(sourceOpenclawPath);
  if (!sourceOpenclaw) {
    console.error(`Cannot read source openclaw.json at ${sourceOpenclawPath}`);
    process.exit(1);
  }

  const channelKeys = Object.keys(sourceOpenclaw.channels || {});

  // Directories that must always be skipped
  const SKIP_DIRS = new Set([
    'credentials',
    'logs',
    'cron',
    'canvas',
    'completions',
    ...channelKeys,  // e.g. "telegram"
  ]);

  // Files at root level that must be skipped
  const SKIP_ROOT_FILES = new Set([
    'update-check.json',
  ]);

  // ---------------------------------------------------------------------------
  // 1. COPY: identity/ directory
  // ---------------------------------------------------------------------------
  const identitySrc = path.join(sourcePath, 'identity');
  const identityDest = path.join(targetPath, 'identity');
  if (fs.existsSync(identitySrc)) {
    const copied = copyDirRecursive(identitySrc, identityDest);
    stats.copied.push(...copied.map(f => path.relative(targetPath, f)));
  } else {
    console.warn('WARN: source identity/ directory not found, skipping.');
  }

  // ---------------------------------------------------------------------------
  // 2. COPY: devices/ directory
  // ---------------------------------------------------------------------------
  const devicesSrc = path.join(sourcePath, 'devices');
  const devicesDest = path.join(targetPath, 'devices');
  if (fs.existsSync(devicesSrc)) {
    const copied = copyDirRecursive(devicesSrc, devicesDest);
    stats.copied.push(...copied.map(f => path.relative(targetPath, f)));
  } else {
    console.warn('WARN: source devices/ directory not found, skipping.');
  }

  // ---------------------------------------------------------------------------
  // 3. COPY: agents/main/agent/auth-profiles.json
  // ---------------------------------------------------------------------------
  const agentFiles = [
    'agents/main/agent/auth-profiles.json',
    'agents/main/agent/auth.json',
    'agents/main/agent/models.json',
  ];

  for (const relPath of agentFiles) {
    const src = path.join(sourcePath, relPath);
    const dest = path.join(targetPath, relPath);
    if (fs.existsSync(src)) {
      copyFile(src, dest);
      stats.copied.push(relPath);
    } else {
      console.warn(`WARN: source ${relPath} not found, skipping.`);
    }
  }

  // ---------------------------------------------------------------------------
  // 4. COPY: workspace/*.md files
  // ---------------------------------------------------------------------------
  const workspaceSrc = path.join(sourcePath, 'workspace');
  const workspaceDest = path.join(targetPath, 'workspace');
  if (fs.existsSync(workspaceSrc)) {
    const entries = fs.readdirSync(workspaceSrc);
    for (const name of entries) {
      if (isBackupFile(name)) continue;
      if (!name.endsWith('.md')) continue;

      const src = path.join(workspaceSrc, name);
      const dest = path.join(workspaceDest, name);

      // Only copy files, not directories
      if (fs.statSync(src).isFile()) {
        copyFile(src, dest);
        stats.copied.push(path.join('workspace', name));
      }
    }
  } else {
    console.warn('WARN: source workspace/ directory not found, skipping.');
  }

  // ---------------------------------------------------------------------------
  // 5. MERGE: openclaw.json
  // ---------------------------------------------------------------------------
  const targetOpenclawPath = path.join(targetPath, 'openclaw.json');
  const targetOpenclaw = readJSON(targetOpenclawPath);
  if (!targetOpenclaw) {
    console.error(`Cannot read target openclaw.json at ${targetOpenclawPath}`);
    process.exit(1);
  }

  // Merge auth
  if (sourceOpenclaw.auth !== undefined) {
    targetOpenclaw.auth = sourceOpenclaw.auth;
    stats.merged.push('openclaw.json -> auth');
  }

  // Merge tools
  if (sourceOpenclaw.tools !== undefined) {
    targetOpenclaw.tools = sourceOpenclaw.tools;
    stats.merged.push('openclaw.json -> tools');
  }

  // Merge models
  if (sourceOpenclaw.models !== undefined) {
    targetOpenclaw.models = sourceOpenclaw.models;
    stats.merged.push('openclaw.json -> models');
  }

  // Merge agents.defaults.model
  if (sourceOpenclaw.agents?.defaults?.model !== undefined) {
    if (!targetOpenclaw.agents) targetOpenclaw.agents = {};
    if (!targetOpenclaw.agents.defaults) targetOpenclaw.agents.defaults = {};
    targetOpenclaw.agents.defaults.model = sourceOpenclaw.agents.defaults.model;
    stats.merged.push('openclaw.json -> agents.defaults.model');
  }

  // Merge agents.defaults.models
  if (sourceOpenclaw.agents?.defaults?.models !== undefined) {
    if (!targetOpenclaw.agents) targetOpenclaw.agents = {};
    if (!targetOpenclaw.agents.defaults) targetOpenclaw.agents.defaults = {};
    targetOpenclaw.agents.defaults.models = sourceOpenclaw.agents.defaults.models;
    stats.merged.push('openclaw.json -> agents.defaults.models');
  }

  // Merge gateway.auth.token (ONLY the token, preserve rest of target gateway)
  if (sourceOpenclaw.gateway?.auth?.token !== undefined) {
    if (!targetOpenclaw.gateway) targetOpenclaw.gateway = {};
    if (!targetOpenclaw.gateway.auth) targetOpenclaw.gateway.auth = {};
    targetOpenclaw.gateway.auth.token = sourceOpenclaw.gateway.auth.token;
    stats.merged.push('openclaw.json -> gateway.auth.token');
  }

  // Record what we explicitly skipped in openclaw.json
  if (sourceOpenclaw.channels !== undefined) {
    stats.skipped.push('openclaw.json -> channels (never copy)');
  }
  if (sourceOpenclaw.plugins !== undefined) {
    stats.skipped.push('openclaw.json -> plugins (never copy)');
  }

  // Write merged openclaw.json
  writeJSON(targetOpenclawPath, targetOpenclaw);

  // ---------------------------------------------------------------------------
  // 6. Record skipped directories / files
  // ---------------------------------------------------------------------------
  for (const dirName of SKIP_DIRS) {
    const srcDir = path.join(sourcePath, dirName);
    if (fs.existsSync(srcDir)) {
      stats.skipped.push(`${dirName}/ (skipped directory)`);
    }
  }

  for (const fileName of SKIP_ROOT_FILES) {
    const srcFile = path.join(sourcePath, fileName);
    if (fs.existsSync(srcFile)) {
      stats.skipped.push(`${fileName} (skipped file)`);
    }
  }

  // Sessions directory
  const sessionsDir = path.join(sourcePath, 'agents', 'main', 'sessions');
  if (fs.existsSync(sessionsDir)) {
    stats.skipped.push('agents/main/sessions/ (skipped, fresh sessions)');
  }

  // Backup files -- scan source for .bak files to report
  const backupFiles = findBackupFiles(sourcePath);
  for (const bf of backupFiles) {
    stats.skipped.push(`${path.relative(sourcePath, bf)} (backup file)`);
  }

  // ---------------------------------------------------------------------------
  // Summary
  // ---------------------------------------------------------------------------
  console.log('\n=== Clone Configuration Summary ===\n');

  console.log(`Files copied (${stats.copied.length}):`);
  for (const f of stats.copied) {
    console.log(`  + ${f}`);
  }

  console.log(`\nKeys merged in openclaw.json (${stats.merged.length}):`);
  for (const m of stats.merged) {
    console.log(`  ~ ${m}`);
  }

  console.log(`\nFiles/dirs skipped (${stats.skipped.length}):`);
  for (const s of stats.skipped) {
    console.log(`  - ${s}`);
  }

  console.log('\nDone.');
}

/**
 * Recursively find all .bak / .bak.N files under a directory.
 */
function findBackupFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findBackupFiles(fullPath));
    } else if (isBackupFile(entry.name)) {
      results.push(fullPath);
    }
  }
  return results;
}

main();
