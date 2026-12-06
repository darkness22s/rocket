#!/usr/bin/env node
// Copies the vmctl agent skill into each agent's skills folder.
//
//   node scripts/install-skill.mjs                    # all targets
//   node scripts/install-skill.mjs --target codex     # one target
//   node scripts/install-skill.mjs --dry-run          # show what would happen
//   node scripts/install-skill.mjs --force            # replace an existing install
//
// Targets: sparky (~/.sparky/skills, which Sparky scans for user skills), codex, opencode, claude.
// Copies, never symlinks, so it works on Windows.
// Writes only inside the target folder under the user's home directory.

import { cpSync, existsSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const SKILL_SRC = resolve(here, '..', 'skills', 'vmctl');

const TARGETS = {
  sparky: { label: 'Sparky', dir: join(homedir(), '.sparky', 'skills', 'vmctl') },
  codex: { label: 'Codex', dir: join(homedir(), '.codex', 'skills', 'vmctl') },
  opencode: { label: 'OpenCode', dir: join(homedir(), '.config', 'opencode', 'skills', 'vmctl') },
  claude: { label: 'Claude Code', dir: join(homedir(), '.claude', 'skills', 'vmctl') },
};

function parseArgs(argv) {
  const args = { targets: [], dryRun: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--force') args.force = true;
    else if (a === '--target') args.targets.push(argv[++i]);
    else if (a === '-h' || a === '--help') args.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (args.targets.length === 0 || args.targets.includes('all')) args.targets = Object.keys(TARGETS);
  for (const t of args.targets) if (!TARGETS[t]) throw new Error(`unknown target "${t}". Use: ${Object.keys(TARGETS).join(', ')}`);
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('usage: install-skill.mjs [--target sparky|codex|opencode|claude|all] [--dry-run] [--force]');
    return;
  }
  if (!existsSync(join(SKILL_SRC, 'SKILL.md'))) throw new Error(`skill source missing: ${SKILL_SRC}`);
  const version = readFileSync(join(SKILL_SRC, 'SKILL.md'), 'utf8').match(/^name:\s*(\S+)/m)?.[1] ?? 'vmctl';

  const results = [];
  for (const key of args.targets) {
    const t = TARGETS[key];
    const exists = existsSync(t.dir);
    if (exists && !args.force) {
      results.push({ target: t.label, path: t.dir, action: 'skipped', reason: 'already installed; use --force to replace' });
      continue;
    }
    if (args.dryRun) {
      results.push({ target: t.label, path: t.dir, action: exists ? 'would replace' : 'would install', skill: version });
      continue;
    }
    if (exists) rmSync(t.dir, { recursive: true, force: true });
    mkdirSync(dirname(t.dir), { recursive: true });
    cpSync(SKILL_SRC, t.dir, { recursive: true });
    results.push({ target: t.label, path: t.dir, action: exists ? 'replaced' : 'installed', skill: version });
  }
  console.log(JSON.stringify({ results }, null, 2));
}

try {
  main();
} catch (e) {
  console.error(JSON.stringify({ error: e.message }));
  process.exit(1);
}
