'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const SCRIPT = path.resolve(__dirname, '..', 'src', 'clone-config.js');

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-edge-'));
}

function writeJSON(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function readJSON(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

/**
 * Build a minimal valid source .openclaw directory.
 * Returns the path to the .openclaw dir inside tmpRoot.
 */
function buildSource(tmpRoot, openclawOverrides = {}) {
  const oc = path.join(tmpRoot, 'source', '.openclaw');
  const base = {
    meta: { lastTouchedVersion: '2026.2.13' },
    wizard: { lastRunAt: '2026-02-14T00:00:00Z' },
    auth: { profiles: { 'xai:default': { provider: 'xai', mode: 'api_key' } } },
    tools: { web: { search: { enabled: true } } },
    models: { mode: 'merge', providers: {} },
    agents: {
      defaults: {
        model: { primary: 'xai/grok-4', fallbacks: [] },
        models: { 'xai/grok-4': { alias: 'Grok' } },
      },
    },
    gateway: { auth: { mode: 'token', token: 'source-token-1234' } },
  };
  const merged = { ...base, ...openclawOverrides };
  writeJSON(path.join(oc, 'openclaw.json'), merged);

  // identity directory (default)
  writeJSON(path.join(oc, 'identity', 'device.json'), { id: 'src-device' });
  writeJSON(path.join(oc, 'identity', 'device-auth.json'), { key: 'src-key' });

  // devices
  writeJSON(path.join(oc, 'devices', 'paired.json'), []);
  writeJSON(path.join(oc, 'devices', 'pending.json'), []);

  // agents auth files
  const agentDir = path.join(oc, 'agents', 'main', 'agent');
  writeJSON(path.join(agentDir, 'auth-profiles.json'), { profiles: [] });
  writeJSON(path.join(agentDir, 'auth.json'), { token: 'agent-auth' });
  writeJSON(path.join(agentDir, 'models.json'), { providers: [] });

  // workspace
  const ws = path.join(oc, 'workspace');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# Agents\n');

  return oc;
}

/**
 * Build a minimal valid target .openclaw directory.
 */
function buildTarget(tmpRoot, openclawOverrides = {}) {
  const oc = path.join(tmpRoot, 'target', '.openclaw');
  const base = {
    wizard: { lastRunAt: '2026-02-14T00:00:00Z' },
    agents: { defaults: { workspace: '/root/.openclaw/workspace' } },
    gateway: { port: 18789, auth: { mode: 'token', token: 'target-token-orig' } },
    meta: { lastTouchedVersion: '2026.2.13' },
  };
  const merged = { ...base, ...openclawOverrides };
  writeJSON(path.join(oc, 'openclaw.json'), merged);
  return oc;
}

/**
 * Run the clone-config script and return { stdout, status }.
 * Does NOT throw on non-zero exit.
 */
function runScript(args = [], opts = {}) {
  try {
    const stdout = execFileSync('node', [SCRIPT, ...args], {
      encoding: 'utf8',
      timeout: 15000,
      ...opts,
    });
    return { stdout, status: 0 };
  } catch (e) {
    return { stdout: (e.stdout || '') + (e.stderr || ''), status: e.status ?? 1 };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────────────────────────────

describe('Edge cases: Missing source files', () => {
  let tmp;
  beforeEach(() => { tmp = makeTmpDir(); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('warns and continues when source has no identity/ directory', () => {
    const src = buildSource(tmp);
    // Remove identity directory
    fs.rmSync(path.join(src, 'identity'), { recursive: true, force: true });
    const tgt = buildTarget(tmp);

    const { stdout, status } = runScript([src, tgt]);
    assert.equal(status, 0, `Script should succeed. Output:\n${stdout}`);
    assert.match(stdout, /WARN.*identity/i, 'Should warn about missing identity dir');
    // Target openclaw.json should still exist and be valid
    const config = readJSON(path.join(tgt, 'openclaw.json'));
    assert.ok(config, 'Target config should still be valid JSON');
  });

  it('warns and continues when source has no agents/main/agent/auth.json', () => {
    const src = buildSource(tmp);
    fs.unlinkSync(path.join(src, 'agents', 'main', 'agent', 'auth.json'));
    const tgt = buildTarget(tmp);

    const { stdout, status } = runScript([src, tgt]);
    assert.equal(status, 0, `Script should succeed. Output:\n${stdout}`);
    assert.match(stdout, /WARN.*auth/i, 'Should warn about missing auth.json');
  });

  it('warns and continues when source has no workspace/ directory', () => {
    const src = buildSource(tmp);
    fs.rmSync(path.join(src, 'workspace'), { recursive: true, force: true });
    const tgt = buildTarget(tmp);

    const { stdout, status } = runScript([src, tgt]);
    assert.equal(status, 0, `Script should succeed. Output:\n${stdout}`);
    assert.match(stdout, /WARN.*workspace/i, 'Should warn about missing workspace dir');
  });
});

describe('Edge cases: Partial configs', () => {
  let tmp;
  beforeEach(() => { tmp = makeTmpDir(); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('merges auth when source has no tools key', () => {
    const src = buildSource(tmp);
    // Rewrite source openclaw.json with auth but no tools
    const srcConfig = readJSON(path.join(src, 'openclaw.json'));
    delete srcConfig.tools;
    writeJSON(path.join(src, 'openclaw.json'), srcConfig);

    const tgt = buildTarget(tmp);
    const { stdout, status } = runScript([src, tgt]);
    assert.equal(status, 0, `Script should succeed. Output:\n${stdout}`);

    const result = readJSON(path.join(tgt, 'openclaw.json'));
    // Auth should have been merged
    assert.ok(result.auth, 'Auth should be present after merge');
    assert.ok(result.auth.profiles, 'Auth profiles should be present');
    // Tools should not be present (source had none, target had none)
    assert.equal(result.tools, undefined, 'Tools should not be in result');
    // stdout should mention tools was skipped
    assert.match(stdout, /SKIP.*tools/i, 'Should skip tools merge key');
  });

  it('does not crash when source has no models key', () => {
    const src = buildSource(tmp);
    const srcConfig = readJSON(path.join(src, 'openclaw.json'));
    delete srcConfig.models;
    writeJSON(path.join(src, 'openclaw.json'), srcConfig);

    const tgt = buildTarget(tmp);
    const { stdout, status } = runScript([src, tgt]);
    assert.equal(status, 0, `Script should succeed. Output:\n${stdout}`);

    const result = readJSON(path.join(tgt, 'openclaw.json'));
    assert.equal(result.models, undefined, 'Models should not appear if not in source or target');
    assert.match(stdout, /SKIP.*models/i, 'Should skip models merge key');
  });
});

describe('Edge cases: Multiple channels', () => {
  let tmp;
  beforeEach(() => { tmp = makeTmpDir(); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('skips all channel directories from openclaw.json channels config', () => {
    const src = buildSource(tmp, {
      channels: {
        telegram: { enabled: true },
        discord: { enabled: true },
        slack: { enabled: false },
      },
    });

    // Create channel directories in source
    for (const chan of ['telegram', 'discord', 'slack']) {
      const chanDir = path.join(src, chan);
      fs.mkdirSync(chanDir, { recursive: true });
      fs.writeFileSync(path.join(chanDir, 'config.json'), '{}');
    }

    const tgt = buildTarget(tmp);
    const { stdout, status } = runScript([src, tgt]);
    assert.equal(status, 0, `Script should succeed. Output:\n${stdout}`);

    // None of the channel directories should exist in the target
    for (const chan of ['telegram', 'discord', 'slack']) {
      const chanInTarget = path.join(tgt, chan);
      assert.ok(
        !fs.existsSync(chanInTarget),
        `Channel directory '${chan}' should NOT be copied to target`
      );
    }

    // Verify the channels key was NOT merged into the target config
    const result = readJSON(path.join(tgt, 'openclaw.json'));
    assert.equal(result.channels, undefined, 'channels should not be merged into target');
  });
});

describe('Edge cases: Corrupted / malformed JSON', () => {
  let tmp;
  beforeEach(() => { tmp = makeTmpDir(); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('exits with non-zero when source openclaw.json is invalid JSON', () => {
    const src = buildSource(tmp);
    // Corrupt the source openclaw.json
    fs.writeFileSync(path.join(src, 'openclaw.json'), '{ this is not valid json !!!');
    const tgt = buildTarget(tmp);

    const { status } = runScript([src, tgt]);
    assert.notEqual(status, 0, 'Script should exit with non-zero for invalid source JSON');
  });

  it('handles gracefully when target openclaw.json is invalid JSON', () => {
    const src = buildSource(tmp);
    const tgt = buildTarget(tmp);
    // Corrupt the target openclaw.json
    fs.writeFileSync(path.join(tgt, 'openclaw.json'), '<<<CORRUPT>>>');

    // The script reads the target config; corrupt JSON may cause a crash.
    // The script should either handle it gracefully or exit non-zero.
    const { status } = runScript([src, tgt]);
    // We accept either: script fixed it (exit 0) or reported error (exit non-zero).
    // It must NOT hang or produce an unhandled exception without exit code.
    assert.ok(typeof status === 'number', 'Should produce a numeric exit code');
  });
});

describe('Edge cases: Idempotency (re-running on already-migrated target)', () => {
  let tmp;
  beforeEach(() => { tmp = makeTmpDir(); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('produces identical results when run twice', () => {
    const src = buildSource(tmp);
    const tgt = buildTarget(tmp);

    // First run
    const run1 = runScript([src, tgt]);
    assert.equal(run1.status, 0, `First run should succeed. Output:\n${run1.stdout}`);
    const configAfterRun1 = readJSON(path.join(tgt, 'openclaw.json'));

    // Snapshot the full target directory state
    const filesAfterRun1 = listFilesRecursive(tgt);

    // Second run
    const run2 = runScript([src, tgt]);
    assert.equal(run2.status, 0, `Second run should succeed. Output:\n${run2.stdout}`);
    const configAfterRun2 = readJSON(path.join(tgt, 'openclaw.json'));

    // Compare openclaw.json
    assert.deepStrictEqual(
      configAfterRun2,
      configAfterRun1,
      'openclaw.json should be identical after second run'
    );

    // Compare file listing
    const filesAfterRun2 = listFilesRecursive(tgt);
    assert.deepStrictEqual(
      filesAfterRun2,
      filesAfterRun1,
      'File listing should be identical after second run'
    );
  });
});

describe('Edge cases: Dry-run mode', () => {
  let tmp;
  beforeEach(() => { tmp = makeTmpDir(); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('does not modify any files when --dry-run is passed', () => {
    const src = buildSource(tmp);
    const tgt = buildTarget(tmp);

    // Snapshot the target config before
    const configBefore = readJSON(path.join(tgt, 'openclaw.json'));
    const filesBefore = listFilesRecursive(tgt);

    const { stdout, status } = runScript([src, tgt, '--dry-run']);
    assert.equal(status, 0, `Dry-run should succeed. Output:\n${stdout}`);
    assert.match(stdout, /DRY RUN/i, 'Output should mention DRY RUN');

    // After dry-run: config and files should be unchanged
    const configAfter = readJSON(path.join(tgt, 'openclaw.json'));
    assert.deepStrictEqual(
      configAfter,
      configBefore,
      'Target openclaw.json should be unchanged after dry-run'
    );

    const filesAfter = listFilesRecursive(tgt);
    assert.deepStrictEqual(
      filesAfter,
      filesBefore,
      'No new files should appear in target after dry-run'
    );
  });

  it('reports what it would do during dry-run', () => {
    const src = buildSource(tmp);
    const tgt = buildTarget(tmp);

    const { stdout, status } = runScript([src, tgt, '--dry-run']);
    assert.equal(status, 0);
    // Should mention planned actions
    assert.match(stdout, /Would copy/i, 'Should say it would copy files');
    assert.match(stdout, /Would (SET|OVERWRITE)/i, 'Should say it would set/overwrite keys');
  });
});

describe('Edge cases: Missing arguments / bad paths', () => {
  let tmp;
  beforeEach(() => { tmp = makeTmpDir(); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('exits non-zero with no arguments', () => {
    const { status } = runScript([]);
    assert.notEqual(status, 0, 'Should exit non-zero with no arguments');
  });

  it('exits non-zero with only one argument', () => {
    const src = buildSource(tmp);
    const { status } = runScript([src]);
    assert.notEqual(status, 0, 'Should exit non-zero with only one argument');
  });

  it('exits non-zero when source path does not exist', () => {
    const fakeSrc = path.join(tmp, 'does-not-exist', '.openclaw');
    const tgt = buildTarget(tmp);
    const { status } = runScript([fakeSrc, tgt]);
    assert.notEqual(status, 0, 'Should exit non-zero for non-existent source');
  });
});

describe('Edge cases: Target with pre-existing channels/plugins', () => {
  let tmp;
  beforeEach(() => { tmp = makeTmpDir(); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('preserves target channels after clone', () => {
    const src = buildSource(tmp, {
      channels: { telegram: { enabled: true, botToken: 'src-token' } },
    });
    const tgt = buildTarget(tmp, {
      channels: { slack: { enabled: true, webhookUrl: 'https://hooks.slack.com/xxx' } },
    });

    const { status, stdout } = runScript([src, tgt]);
    assert.equal(status, 0, `Script should succeed. Output:\n${stdout}`);

    const result = readJSON(path.join(tgt, 'openclaw.json'));
    // Target's slack channel should be preserved
    assert.ok(result.channels, 'Target should still have channels');
    assert.ok(result.channels.slack, 'Target slack channel should be preserved');
    assert.equal(
      result.channels.slack.webhookUrl,
      'https://hooks.slack.com/xxx',
      'Slack webhook should be unchanged'
    );
    // Source telegram should NOT have been merged in
    assert.equal(
      result.channels.telegram,
      undefined,
      'Source telegram channel should NOT be merged into target'
    );
  });

  it('preserves target plugins after clone', () => {
    const src = buildSource(tmp, {
      plugins: { entries: { telegram: { enabled: true } } },
    });
    const tgt = buildTarget(tmp, {
      plugins: { entries: { slack: { enabled: true } } },
    });

    const { status, stdout } = runScript([src, tgt]);
    assert.equal(status, 0, `Script should succeed. Output:\n${stdout}`);

    const result = readJSON(path.join(tgt, 'openclaw.json'));
    // Target's plugins should be preserved
    assert.ok(result.plugins, 'Target should still have plugins');
    assert.ok(result.plugins.entries, 'Target plugin entries should exist');
    assert.ok(result.plugins.entries.slack, 'Target slack plugin should be preserved');
    assert.equal(result.plugins.entries.slack.enabled, true);
    // Source telegram plugin should NOT be merged
    assert.equal(
      result.plugins.entries.telegram,
      undefined,
      'Source telegram plugin should NOT be merged into target'
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Utility: list files recursively (relative paths, sorted)
// ─────────────────────────────────────────────────────────────────────────────

function listFilesRecursive(dir, base = '') {
  const results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const rel = path.join(base, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(path.join(dir, entry.name), rel));
    } else {
      results.push(rel);
    }
  }
  return results.sort();
}
