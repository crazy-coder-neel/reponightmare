# RepoNightmare

Autonomous overnight repository maintenance system built with TypeScript, Node.js 22+, `@future-agi/omega-core`, Tirion CLI, SQLite (`node:sqlite`), SonarQube Cloud, and GitHub Pull Request automation.

## Build & Test

```bash
npm run build
npm test
npm run test:coverage
```

## CLI Commands

Build first (`npm run build`), then run any command:

```bash
# Start a 6-hour autonomous patrol (scans every 10 minutes)
npm run patrol -- --repo /path/to/repo

# Dry-run patrol without GitHub publishing
npm run patrol -- --repo /path/to/repo --dry-run

# Resume an interrupted or stopped patrol (recovers stale state safely)
npm run patrol:resume -- --repo /path/to/repo --run-id <run-id>

# Check persisted status of the latest run or a specific run
npm run status -- --run-id <run-id>

# Request graceful persisted cancellation of a running patrol
npm run stop -- --run-id <run-id>

# Generate Markdown and JSON morning reports from persisted SQLite records
npm run report -- --run-id <run-id>
```

### Help & Version

```bash
node dist/src/cli.js --help
node dist/src/cli.js --version
```

### Key Options

- `--run-id <id>`: Target run ID (auto-generated for `patrol`, optional latest-run lookup for `patrol:resume`, `report`, `status`, `stop`).
- `--repo <path>`: Local Git repository path (defaults to current working directory).
- `--data-dir <path>`: SQLite, worktree, log, and report directory (defaults to `.reponightmare`).
- `--output-dir <path>`: Custom output directory for `npm run report`.
- `--hours <n>`: Patrol duration in hours (default `6`).
- `--interval-minutes <n>`: Scan interval in minutes (default `10`).
- `--max-cycles <n>`: Stop after `<n>` scan cycles.
- `--dry-run`: Disable GitHub publishing while running local discovery, planning, implementation, and local audit.
- `--no-sonar`: Disable SonarQube PR analysis (also skips Ready-for-Review promotion).
- `--recover-stale`: Recover stale `RUNNING` state from an abruptly terminated process.
- `--approve-task <id>`: Explicitly approve a `HIGH`-risk task (repeatable).
