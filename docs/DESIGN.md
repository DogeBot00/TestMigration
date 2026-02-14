# clone-config.js -- Technical Design Document

## 1. Architecture Overview

### Entry Point

`src/clone-config.js` -- a single-file, zero-dependency Node.js script invoked as:

```
node src/clone-config.js <source-.openclaw-path> <target-.openclaw-path>
```

Both arguments are absolute or relative paths to `.openclaw/` directories (e.g. `./Bot-initial/.openclaw`).

### Module Decomposition (internal functions)

The script is self-contained in one file. It exposes no npm exports; all logic lives in named functions within the file:

| Function | Responsibility |
|---|---|
| `main(srcRoot, tgtRoot)` | CLI arg parsing, orchestration, summary printing |
| `copyDirectoryWholesale(srcDir, tgtDir)` | Recursively copy an entire directory (for `identity/`, `devices/`) |
| `copyFileWholesale(srcPath, tgtPath)` | Copy a single file, creating parent dirs as needed |
| `copyWorkspaceMarkdown(srcDir, tgtDir)` | Copy all `*.md` files from source workspace to target workspace |
| `mergeOpenclawJson(srcPath, tgtPath)` | Read both JSONs, deep-merge allowed keys, write result to target |
| `deepMerge(target, source)` | Recursive plain-object merge utility (source wins on leaf conflicts) |
| `deriveChannelDirs(openclawJson)` | Return `Set<string>` of channel directory names from `openclaw.json.channels` |
| `shouldSkipEntry(name, channelDirs)` | Predicate: returns true for any file/dir that must not be copied |
| `ensureDir(dirPath)` | `fs.mkdirSync(dirPath, { recursive: true })` wrapper |
| `readJson(filePath)` | Read + `JSON.parse` with error wrapping |
| `writeJson(filePath, obj)` | `JSON.stringify(obj, null, 2)` + write with parent dir creation |
| `printSummary(actions)` | Format and print the list of copy/merge/skip actions to stdout |

### Execution Flow

```
main()
  |
  +-- Validate CLI args (exactly 2 paths, both directories exist)
  |
  +-- Read source openclaw.json  -->  derive channel directory names
  |
  +-- Phase 1: Wholesale directory copies
  |     +-- copyDirectoryWholesale("identity/")
  |     +-- copyDirectoryWholesale("devices/")
  |
  +-- Phase 2: Wholesale file copies
  |     +-- copyFileWholesale("agents/main/agent/auth-profiles.json")
  |     +-- copyFileWholesale("agents/main/agent/auth.json")
  |     +-- copyFileWholesale("agents/main/agent/models.json")
  |
  +-- Phase 3: Workspace markdown replacement
  |     +-- copyWorkspaceMarkdown("workspace/")
  |
  +-- Phase 4: openclaw.json deep merge
  |     +-- mergeOpenclawJson()
  |
  +-- Phase 5: Print summary
```

### Dependencies

None. The script uses only:
- `node:fs` (readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync, copyFileSync, rmSync)
- `node:path` (join, dirname, basename, resolve, extname)
- `node:process` (argv, exit)


## 2. File Copy Strategy

### 2a. Wholesale Directory Copies -- `identity/` and `devices/`

These directories are copied in their entirety from source to target.

**Algorithm:**
1. If the source directory does not exist, skip with a warning (non-fatal).
2. If the target directory exists, remove it first (`rmSync` with `{ recursive: true, force: true }`), then recreate it. This ensures no stale files from a previous target state linger.
3. Recursively walk the source directory. For each entry:
   - Skip any `.bak` / `.bak.N` file (see Section 5).
   - If it is a file, copy it with `copyFileSync`.
   - If it is a directory, recurse.

**Rationale for delete-then-copy:** The identity and device data forms a cohesive unit (keypair + device ID + paired devices). Partial merging would create inconsistent state. A clean replacement is the only safe approach.

### 2b. Wholesale File Copies -- Agent Config Files

Three files under `agents/main/agent/`:
- `auth-profiles.json`
- `auth.json`
- `models.json`

**Algorithm:**
1. For each file, check if the source file exists. If not, skip with a warning.
2. Ensure the target parent directory exists (`agents/main/agent/`).
3. Copy via `copyFileSync`.

**Note:** The `agents/main/sessions/` directory is explicitly NOT copied -- each bot starts with a fresh session history.

### 2c. Workspace Markdown Replacement

All `*.md` files in `source/workspace/` replace their counterparts in `target/workspace/`.

**Algorithm:**
1. Read the source `workspace/` directory.
2. Filter to files with `.md` extension.
3. For each `.md` file, copy it to the target workspace (overwriting if it exists in target).
4. Do NOT delete `.md` files from the target that do not exist in the source. The target may have its own workspace files that should be preserved.

### 2d. Handling Missing Source Files

Every copy operation checks `existsSync()` on the source before attempting the copy. If a source file or directory is missing:
- Log a warning: `[WARN] Source missing: <path> -- skipped`
- Record the skip in the summary actions array.
- Continue execution (non-fatal).

This makes the script resilient to partial source configurations (e.g. a bot that was set up with only OpenAI but no xAI would still have a valid `auth-profiles.json`, just without the xAI entry).


## 3. JSON Deep Merge Strategy for openclaw.json

This is the most delicate operation. The goal: transplant specific configuration subtrees from source into target, while preserving everything the target already has that is not in the merge set.

### 3a. Keys to Merge (Source Wins)

| Key Path | Merge Behavior |
|---|---|
| `auth` | Deep merge. Source `auth.profiles` entries overwrite target entries with the same key; target-only profile keys are preserved. |
| `tools` | Deep merge. Source tool config overlays target. If target has a tool the source does not, it is preserved. |
| `models` | Deep merge. Source `models.providers` entries overwrite same-key providers in target; target-only providers preserved. |
| `agents.defaults.model` | Replace wholesale. The entire `model` object (primary + fallbacks array) comes from source. |
| `agents.defaults.models` | Deep merge. Source model registry entries overlay target entries; target-only model entries preserved. |
| `gateway.auth.token` | Scalar replace. Set `target.gateway.auth.token = source.gateway.auth.token`. |

### 3b. Keys to Explicitly Skip

These keys in `openclaw.json` must NEVER be copied from source to target, even if they exist in source:
- `channels`
- `plugins`

### 3c. Keys Left Untouched (Target Preserved)

Any key in the target's `openclaw.json` that is NOT in the merge set above is left as-is. Examples from the fixture data:
- `meta` -- target keeps its own metadata
- `wizard` -- target keeps its own wizard history
- `messages` -- target keeps its own message config
- `commands` -- target keeps its own command config
- `gateway.port`, `gateway.mode`, `gateway.bind`, `gateway.tailscale`, `gateway.nodes` -- all preserved from target

### 3d. Deep Merge Algorithm

```
function deepMerge(target, source):
    for each key in source:
        if source[key] is a plain object AND target[key] is a plain object:
            deepMerge(target[key], source[key])
        else:
            target[key] = structuredClone(source[key])
    return target
```

- "Plain object" means `typeof val === 'object' && val !== null && !Array.isArray(val)`.
- Arrays are NOT recursively merged -- they are replaced wholesale (e.g., the `fallbacks` array in `agents.defaults.model` is replaced entirely with the source's version).
- `structuredClone` (available in Node 17+) is used to avoid shared references. If targeting Node 16, use `JSON.parse(JSON.stringify(val))` as a fallback.

### 3e. Merge Orchestration

```
function mergeOpenclawJson(srcPath, tgtPath):
    srcJson = readJson(srcPath)
    tgtJson = readJson(tgtPath)

    // Merge allowed top-level keys
    for key in ["auth", "tools", "models"]:
        if srcJson[key] exists:
            tgtJson[key] = deepMerge(tgtJson[key] ?? {}, srcJson[key])

    // Merge nested agents.defaults.model (replace wholesale)
    if srcJson.agents?.defaults?.model:
        ensurePath(tgtJson, "agents.defaults")
        tgtJson.agents.defaults.model = structuredClone(srcJson.agents.defaults.model)

    // Merge nested agents.defaults.models (deep merge)
    if srcJson.agents?.defaults?.models:
        ensurePath(tgtJson, "agents.defaults")
        tgtJson.agents.defaults.models = deepMerge(
            tgtJson.agents.defaults.models ?? {},
            srcJson.agents.defaults.models
        )

    // Merge gateway.auth.token (scalar)
    if srcJson.gateway?.auth?.token:
        ensurePath(tgtJson, "gateway.auth")
        tgtJson.gateway.auth.token = srcJson.gateway.auth.token

    writeJson(tgtPath, tgtJson)
```

### 3f. Concrete Example (from fixtures)

**Source openclaw.json** contains:
```json
{
  "auth": { "profiles": { "openai-codex:default": {...}, "xai:default": {...} } },
  "tools": { "web": { "search": { "enabled": true, "apiKey": "BSA..." }, "fetch": { "enabled": true } } },
  "models": { "mode": "merge", "providers": { "xai": {...} } },
  "agents": { "defaults": { "model": { "primary": "xai/grok-4", "fallbacks": ["openai-codex/gpt-5.3-codex"] }, "models": { "openai-codex/gpt-5.3-codex": {}, "xai/grok-4": { "alias": "Grok" } } } },
  "gateway": { "auth": { "token": "d12e28ed..." } },
  "channels": { "telegram": {...} },
  "plugins": { "entries": { "telegram": {...} } }
}
```

**Target openclaw.json** (raw) contains:
```json
{
  "wizard": { "lastRunCommand": "onboard", ... },
  "agents": { "defaults": { "workspace": "/root/.openclaw/workspace", "compaction": {...}, ... } },
  "gateway": { "auth": { "mode": "token", "token": "aabbccdd..." } },
  "meta": { ... }
}
```

**Result after merge:**
```json
{
  "wizard": { "lastRunCommand": "onboard", ... },
  "auth": { "profiles": { "openai-codex:default": {...}, "xai:default": {...} } },
  "tools": { "web": { "search": { "enabled": true, "apiKey": "BSA..." }, "fetch": { "enabled": true } } },
  "models": { "mode": "merge", "providers": { "xai": {...} } },
  "agents": {
    "defaults": {
      "workspace": "/root/.openclaw/workspace",
      "compaction": { "mode": "safeguard" },
      "maxConcurrent": 4,
      "subagents": { "maxConcurrent": 8 },
      "model": { "primary": "xai/grok-4", "fallbacks": ["openai-codex/gpt-5.3-codex"] },
      "models": { "openai-codex/gpt-5.3-codex": {}, "xai/grok-4": { "alias": "Grok" } }
    }
  },
  "messages": { "ackReactionScope": "group-mentions" },
  "commands": { "native": "auto", "nativeSkills": "auto" },
  "gateway": {
    "port": 18789,
    "mode": "local",
    "bind": "loopback",
    "auth": {
      "mode": "token",
      "token": "d12e28ed8e19d736df6d74e71803eee9a6ae9339b262953c"
    },
    "tailscale": { "mode": "off", "resetOnExit": false },
    "nodes": { "denyCommands": [...] }
  },
  "meta": { ... }
}
```

Key observations:
- `channels` and `plugins` are absent from the result (not carried from source; not present in target).
- `gateway.auth.token` was replaced with the source value; all other `gateway.*` keys preserved from target.
- `agents.defaults.model` and `agents.defaults.models` were injected; `agents.defaults.workspace`, `compaction`, `maxConcurrent`, `subagents` were preserved from target.


## 4. Channel Directory Exclusion Algorithm

Channel integrations (Telegram, Discord, Slack, etc.) store runtime state in top-level directories whose names match the channel keys in `openclaw.json`. These must NOT be copied.

### Detection Algorithm

```
function deriveChannelDirs(sourceOpenclawJson):
    channels = sourceOpenclawJson.channels ?? {}
    return new Set(Object.keys(channels))
```

### Application

The channel directory set is used as an exclusion filter. It is NOT applied during the copy phases described above (which target specific paths). Instead, it serves as a guard for any future expansion of the script where a "copy everything not excluded" approach might be used, and it documents the exclusion rule explicitly.

In the current design, channel directories are never encountered because the script copies only named paths (identity/, devices/, agents/main/agent/*, workspace/*.md, openclaw.json). The script does NOT do a blanket recursive copy of the source root. However, the `deriveChannelDirs` function exists for:

1. **Validation**: After all copies, the script can log which channel directories it detected and confirms it skipped them.
2. **Future-proofing**: If the script ever needs to support a "copy all remaining" mode.

### Concrete Example

From the Bot-initial fixture, `openclaw.json.channels` is:
```json
{ "telegram": { "enabled": true, ... } }
```

So `deriveChannelDirs()` returns `Set { "telegram" }`.

The source `.openclaw/` root contains a `telegram/` directory (with `update-offset-default.json`). This directory is confirmed skipped.


## 5. .bak File Filtering Approach

Backup files matching the pattern `*.bak` or `*.bak.N` (where N is a positive integer) must be excluded from all copy operations.

### Detection

```
function isBakFile(filename):
    return /\.bak(\.\d+)?$/.test(filename)
```

This matches:
- `openclaw.json.bak`
- `openclaw.json.bak.1`
- `openclaw.json.bak.42`
- `anything.bak`
- `anything.bak.999`

This does NOT match:
- `backup.json` (no `.bak` suffix)
- `file.bak.txt` (suffix after `.bak` is not a number)

### Application Points

The `.bak` filter is applied in:
1. `copyDirectoryWholesale()` -- skip `.bak` files when recursively copying `identity/` and `devices/`.
2. `copyWorkspaceMarkdown()` -- already filtered by `.md` extension, so `.bak` files are naturally excluded. An explicit check is added as defense-in-depth.
3. The top-level merge does not encounter `.bak` files since it targets `openclaw.json` by exact name.


## 6. Error Handling Strategy

### 6a. Error Categories

| Category | Severity | Behavior |
|---|---|---|
| Missing CLI arguments | Fatal | Print usage message, exit code 1 |
| Source path does not exist | Fatal | Print error, exit code 1 |
| Target path does not exist | Fatal | Print error, exit code 1 |
| Source `openclaw.json` missing | Fatal | Cannot derive channel dirs or merge; print error, exit code 1 |
| Target `openclaw.json` missing | Fatal | Cannot perform merge; print error, exit code 1 |
| Source `openclaw.json` malformed JSON | Fatal | Print parse error with file path, exit code 1 |
| Target `openclaw.json` malformed JSON | Fatal | Print parse error with file path, exit code 1 |
| Source subdirectory missing (e.g. no `devices/`) | Warning | Log skip, continue |
| Source file missing (e.g. no `auth.json`) | Warning | Log skip, continue |
| Permission error on read | Fatal | Print error with path, exit code 1 |
| Permission error on write | Fatal | Print error with path, exit code 1 |
| Target subdirectory doesn't exist for copy | Auto-fix | Create with `mkdirSync({ recursive: true })` |

### 6b. Implementation Pattern

All file I/O is wrapped in try/catch blocks with contextual error messages:

```javascript
function readJson(filePath) {
    try {
        const raw = fs.readFileSync(filePath, 'utf-8');
        return JSON.parse(raw);
    } catch (err) {
        if (err.code === 'ENOENT') {
            return null; // caller decides if fatal or warning
        }
        if (err instanceof SyntaxError) {
            throw new Error(`Malformed JSON in ${filePath}: ${err.message}`);
        }
        throw new Error(`Failed to read ${filePath}: ${err.message}`);
    }
}
```

### 6c. Exit Codes

| Code | Meaning |
|---|---|
| 0 | Success -- all operations completed |
| 1 | Fatal error -- missing args, missing critical files, parse errors, permission errors |


## 7. Summary Output Format

After all operations complete, the script prints a human-readable summary to stdout.

### Format

```
=== OpenClaw Config Clone Summary ===

Source: /path/to/source/.openclaw
Target: /path/to/target/.openclaw

--- Directories Copied ---
  [OK] identity/          (2 files)
  [OK] devices/           (2 files)

--- Files Copied ---
  [OK] agents/main/agent/auth-profiles.json
  [OK] agents/main/agent/auth.json
  [OK] agents/main/agent/models.json

--- Workspace Files ---
  [OK] workspace/AGENTS.md
  [OK] workspace/BOOTSTRAP.md
  [OK] workspace/IDENTITY.md
  [OK] workspace/SOUL.md
  [OK] workspace/TOOLS.md
  [OK] workspace/USER.md

--- openclaw.json Merge ---
  [MERGED] auth
  [MERGED] tools
  [MERGED] models
  [MERGED] agents.defaults.model
  [MERGED] agents.defaults.models
  [MERGED] gateway.auth.token

--- Skipped (by design) ---
  [SKIP] channels (key in openclaw.json)
  [SKIP] plugins (key in openclaw.json)
  [SKIP] credentials/
  [SKIP] telegram/ (channel directory)
  [SKIP] agents/main/sessions/
  [SKIP] logs/
  [SKIP] cron/
  [SKIP] canvas/
  [SKIP] update-check.json
  [SKIP] openclaw.json.bak
  [SKIP] openclaw.json.bak.1

Done. Target bot is ready for fresh start.
```

### Implementation

An `actions` array accumulates objects during execution:

```javascript
const actions = [];
// During execution:
actions.push({ phase: 'dir-copy', path: 'identity/', status: 'ok', fileCount: 2 });
actions.push({ phase: 'file-copy', path: 'agents/main/agent/auth.json', status: 'ok' });
actions.push({ phase: 'merge', key: 'auth', status: 'merged' });
actions.push({ phase: 'skip', path: 'telegram/', reason: 'channel directory' });
actions.push({ phase: 'file-copy', path: 'devices/', status: 'warn', reason: 'source missing' });
```

The `printSummary()` function groups actions by phase and formats them as shown above.


## 8. Edge Cases

### 8a. Source has no channels at all

If `openclaw.json` has no `channels` key, `deriveChannelDirs()` returns an empty set. No channel directories are excluded. The script proceeds normally.

### 8b. Source has multiple channels

If `channels` contains `{ "telegram": {...}, "discord": {...}, "slack": {...} }`, then `deriveChannelDirs()` returns `Set { "telegram", "discord", "slack" }` and all three directories are excluded from any copy.

### 8c. Target already has agent config files

The wholesale copy overwrites them. This is intentional -- the source is the authoritative configuration.

### 8d. Target has extra workspace .md files not in source

They are preserved. The script only copies source .md files into the target; it does not delete target files absent from source.

### 8e. Source workspace has non-.md files

They are ignored. Only `*.md` files are copied from workspace.

### 8f. Target openclaw.json already has `auth`, `tools`, or `models` keys

Deep merge applies. Source entries overlay target entries at the leaf level. Target-only entries within those subtrees are preserved.

### 8g. Source agents/main/agent/ directory does not exist

Each of the three files (auth-profiles.json, auth.json, models.json) is checked individually. Missing files produce warnings, not errors. If the entire directory is missing, all three are logged as skipped.

### 8h. Concurrent execution / partial writes

The script is NOT designed for concurrent execution. It performs synchronous I/O (`*Sync` methods) to ensure atomicity within a single run. If two instances run simultaneously against the same target, results are undefined.

To mitigate partial-write risk for `openclaw.json`, the script could optionally write to a temporary file first, then rename (atomic on most filesystems). This is a nice-to-have, not a requirement for v1.

### 8i. Source and target are the same path

The script should detect this and exit with an error: `"Source and target paths must be different."` Comparison uses `path.resolve()` to normalize before comparing.

### 8j. Very large .bak.N numbers

The regex `\.bak(\.\d+)?$` has no upper bound on N. This is correct -- `openclaw.json.bak.999` should still be excluded.

### 8k. Empty source identity/ or devices/ directory

The directory is still created in the target (empty). This is valid -- an empty `devices/paired.json` scenario could exist before any device is paired.

### 8l. Target openclaw.json has `channels` or `plugins` keys pre-existing

They are untouched. The merge only writes the allowed key set. Pre-existing `channels` or `plugins` in the target survive the merge unmodified.

### 8m. Source openclaw.json keys not in the merge set

Keys like `meta`, `wizard`, `messages`, `commands` are ignored from the source. Only the six specified key paths are transferred.

### 8n. Nested path creation for agent files

If the target has no `agents/` directory at all (even rawer than the raw fixture), `ensureDir` creates the full path `agents/main/agent/` before copying files into it.
