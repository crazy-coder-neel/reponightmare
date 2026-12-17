import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runSafeCommand } from "../auditor/commandRunner.js";
import { redactString } from "../security/redact.js";
import { runGitCommand } from "../security/subprocessEnv.js";

export type DependencyInstallExecutor = (params: {
  stagingDir: string;
  timeoutSeconds: number;
  secretsToRedact: readonly string[];
  allowLifecycleScripts?: boolean;
}) => Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}>;

export interface ProvisionDependenciesResult {
  readonly status:
    | "PROVISIONED"
    | "REUSED"
    | "ALREADY_PRESENT"
    | "NO_PACKAGE_JSON"
    | "MISSING_LOCKFILE";
  readonly lockfileHash?: string;
  readonly cacheEntryDir?: string;
  readonly nodeModulesPath?: string;
}

const LOCK_ACQUIRE_TIMEOUT_MS = 60_000;
const LOCK_POLL_MS = 40;
const STALE_LOCK_AGE_MS = 5 * 60 * 1000;
const WORKTREE_LOCKHASH_MARKER = ".reponightmare-lockhash";

export function createDefaultDependencyInstallExecutor(): DependencyInstallExecutor {
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  return async ({ stagingDir, timeoutSeconds, secretsToRedact, allowLifecycleScripts }) => {
    const args = allowLifecycleScripts
      ? ["ci", "--no-audit", "--no-fund"]
      : ["ci", "--ignore-scripts", "--no-audit", "--no-fund"];
    const res = await runSafeCommand({
      name: "npm-ci",
      cwd: stagingDir,
      command: { bin: npmBin, args },
      timeoutSeconds,
      secretsToRedact,
    });
    return {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      timedOut: res.timedOut,
    };
  };
}

function findLockfile(worktreePath: string): { path: string; name: string } | null {
  for (const name of ["package-lock.json", "npm-shrinkwrap.json"]) {
    const full = path.join(worktreePath, name);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      return { path: full, name };
    }
  }
  return null;
}

function isGitIgnored(worktreePath: string, relPath: string): boolean {
  try {
    runGitCommand(worktreePath, ["check-ignore", "-q", relPath]);
    return true;
  } catch {
    return false;
  }
}

async function withDirLock<T>(lockPath: string, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  while (true) {
    try {
      const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY);
      try {
        fs.writeFileSync(fd, `${process.pid}\n${new Date().toISOString()}\n`, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") {
        throw err;
      }
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > STALE_LOCK_AGE_MS) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for dependency cache lock: ${lockPath}`);
      }
      await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // Ignore unlock failure
    }
  }
}

function setTreeWritable(rootPath: string): void {
  if (!fs.existsSync(rootPath)) return;
  const stat = fs.lstatSync(rootPath);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    fs.chmodSync(rootPath, (stat.mode & 0o777) | 0o700);
    for (const entry of fs.readdirSync(rootPath)) {
      setTreeWritable(path.join(rootPath, entry));
    }
  } else {
    fs.chmodSync(rootPath, (stat.mode & 0o777) | 0o200);
  }
}

export function cleanupDependencyCache(cacheBaseDir: string): void {
  if (!fs.existsSync(cacheBaseDir)) return;
  setTreeWritable(cacheBaseDir);
  fs.rmSync(cacheBaseDir, { recursive: true, force: true });
}

function setTreeReadOnly(rootPath: string): void {
  const stat = fs.lstatSync(rootPath);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(rootPath)) {
      setTreeReadOnly(path.join(rootPath, entry));
    }
    fs.chmodSync(rootPath, (stat.mode & 0o555) | 0o500);
  } else {
    fs.chmodSync(rootPath, stat.mode & 0o555);
  }
}

function readWorktreeLockhash(nodeModulesDir: string): string | null {
  const markerPath = path.join(nodeModulesDir, WORKTREE_LOCKHASH_MARKER);
  if (!fs.existsSync(markerPath)) return null;
  try {
    return fs.readFileSync(markerPath, "utf8").trim() || null;
  } catch {
    return null;
  }
}

function isUserManagedNodeModules(nodeModulesDir: string, cacheRoot: string): boolean {
  if (!fs.existsSync(nodeModulesDir)) return false;
  const lstat = fs.lstatSync(nodeModulesDir);
  if (lstat.isSymbolicLink()) return false;
  if (readWorktreeLockhash(nodeModulesDir) !== null) return false;

  const entries = fs.readdirSync(nodeModulesDir);
  // Empty directory or directory containing only symlinks into cacheRoot indicates
  // an incomplete/abandoned provisioning attempt, not a user-managed node_modules.
  if (entries.length === 0) return false;
  const resolvedCacheRoot = path.resolve(cacheRoot) + path.sep;
  let hasNonCacheEntry = false;
  for (const entry of entries) {
    const full = path.join(nodeModulesDir, entry);
    const st = fs.lstatSync(full);
    if (!st.isSymbolicLink()) {
      hasNonCacheEntry = true;
      break;
    }
    const linkTarget = path.resolve(path.dirname(full), fs.readlinkSync(full));
    if (!linkTarget.startsWith(resolvedCacheRoot)) {
      hasNonCacheEntry = true;
      break;
    }
  }
  return hasNonCacheEntry;
}

function isReadyEntryValid(
  readyMarker: string,
  cachedNodeModules: string,
  expectedLockfileHash: string,
  expectedAllowLifecycleScripts: boolean
): boolean {
  if (!fs.existsSync(readyMarker) || !fs.existsSync(cachedNodeModules)) {
    return false;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(readyMarker, "utf8")) as {
      lockfileHash?: unknown;
      allowLifecycleScripts?: unknown;
    };
    return (
      raw.lockfileHash === expectedLockfileHash &&
      raw.allowLifecycleScripts === expectedAllowLifecycleScripts
    );
  } catch {
    return false;
  }
}

function cleanupAbandonedTempNodeModules(worktreePath: string): void {
  for (const entry of fs.readdirSync(worktreePath)) {
    if (entry.startsWith(".reponightmare-node_modules.tmp-") || entry.startsWith(".reponightmare-node_modules.bak-")) {
      fs.rmSync(path.join(worktreePath, entry), { recursive: true, force: true });
    }
  }
}

function linkNodeModulesIntoWorktree(
  worktreePath: string,
  cachedNodeModules: string,
  cacheKey: string,
  cacheRoot: string
): void {
  const targetDir = path.join(worktreePath, "node_modules");
  if (!isGitIgnored(worktreePath, "node_modules/") && !isGitIgnored(worktreePath, "node_modules")) {
    throw new Error(
      "Refusing to link node_modules into worktree because 'node_modules' is not gitignored"
    );
  }

  cleanupAbandonedTempNodeModules(worktreePath);

  if (fs.existsSync(targetDir)) {
    const lstat = fs.lstatSync(targetDir);
    if (!lstat.isSymbolicLink()) {
      if (isUserManagedNodeModules(targetDir, cacheRoot)) {
        // Already a user/repo-managed real directory; leave existing worktree node_modules intact
        return;
      }
      const existingKey = readWorktreeLockhash(targetDir);
      if (existingKey === cacheKey) {
        return;
      }
    }
  }

  // Stage the complete symlink tree + validated marker in a sibling temp directory,
  // then promote atomically into `worktree/node_modules` so crashes never leave a
  // partial directory that looks user-managed.
  const suffix = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const stagedLinkDir = path.join(worktreePath, `.reponightmare-node_modules.tmp-${suffix}`);
  const backupDir = path.join(worktreePath, `.reponightmare-node_modules.bak-${suffix}`);

  fs.mkdirSync(stagedLinkDir, { recursive: true });
  try {
    for (const entry of fs.readdirSync(cachedNodeModules)) {
      const srcEntry = path.join(cachedNodeModules, entry);
      const dstEntry = path.join(stagedLinkDir, entry);
      const stat = fs.lstatSync(srcEntry);
      const linkType = stat.isDirectory() ? (process.platform === "win32" ? "junction" : "dir") : "file";
      fs.symlinkSync(srcEntry, dstEntry, linkType);
    }
    const markerPath = path.join(stagedLinkDir, WORKTREE_LOCKHASH_MARKER);
    fs.writeFileSync(markerPath, `${cacheKey}\n`, "utf8");
    if (readWorktreeLockhash(stagedLinkDir) !== cacheKey) {
      throw new Error("Failed to validate staged worktree lockhash marker");
    }

    let movedExistingToBackup = false;
    if (fs.existsSync(targetDir)) {
      const lstat = fs.lstatSync(targetDir);
      if (lstat.isSymbolicLink()) {
        fs.rmSync(targetDir, { recursive: true, force: true });
      } else {
        fs.renameSync(targetDir, backupDir);
        movedExistingToBackup = true;
      }
    }

    try {
      fs.renameSync(stagedLinkDir, targetDir);
    } catch (promoteErr) {
      if (movedExistingToBackup && fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
        try {
          fs.renameSync(backupDir, targetDir);
        } catch {
          // Best-effort restore
        }
      }
      throw promoteErr;
    }

    if (movedExistingToBackup && fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(stagedLinkDir, { recursive: true, force: true });
  }
}

export async function provisionWorktreeDependencies(params: {
  readonly worktreePath: string;
  readonly cacheBaseDir: string;
  readonly installExecutor?: DependencyInstallExecutor;
  readonly timeoutSeconds?: number;
  readonly secretsToRedact?: readonly string[];
  readonly allowLifecycleScripts?: boolean;
}): Promise<ProvisionDependenciesResult> {
  const pkgPath = path.join(params.worktreePath, "package.json");
  if (!fs.existsSync(pkgPath)) {
    return { status: "NO_PACKAGE_JSON" };
  }

  const cacheRoot = path.resolve(params.cacheBaseDir);
  const worktreeNodeModules = path.join(params.worktreePath, "node_modules");
  if (isUserManagedNodeModules(worktreeNodeModules, cacheRoot)) {
    return { status: "ALREADY_PRESENT", nodeModulesPath: worktreeNodeModules };
  }

  const lockfile = findLockfile(params.worktreePath);
  if (!lockfile) {
    return { status: "MISSING_LOCKFILE" };
  }

  const allowLifecycleScripts = params.allowLifecycleScripts === true;
  const modeSuffix = allowLifecycleScripts ? "scripts" : "noscripts";
  const initialLockBytes = fs.readFileSync(lockfile.path);
  const lockfileHash = crypto.createHash("sha256").update(initialLockBytes).digest("hex");
  const cacheKey = `${lockfileHash}:${modeSuffix}`;
  const cacheDirName = `${lockfileHash}-${modeSuffix}`;
  const cacheEntryDir = path.join(cacheRoot, cacheDirName);
  const cachedNodeModules = path.join(cacheEntryDir, "node_modules");
  const readyMarker = path.join(cacheEntryDir, ".ready.json");
  const lockPath = path.join(cacheRoot, `${cacheDirName}.lock`);
  const secrets = params.secretsToRedact ?? [];

  let status: "PROVISIONED" | "REUSED" = "REUSED";

  await withDirLock(lockPath, async () => {
    const lockedBytes = fs.readFileSync(lockfile.path);
    const lockedHash = crypto.createHash("sha256").update(lockedBytes).digest("hex");
    if (lockedHash !== lockfileHash) {
      throw new Error(
        `Lockfile '${lockfile.name}' changed concurrently during dependency provisioning`
      );
    }

    if (isReadyEntryValid(readyMarker, cachedNodeModules, lockfileHash, allowLifecycleScripts)) {
      status = "REUSED";
      return;
    }

    const stagingDir = path.join(
      cacheRoot,
      `${cacheDirName}.staging-${process.pid}-${crypto.randomBytes(4).toString("hex")}`
    );
    fs.mkdirSync(stagingDir, { recursive: true });
    try {
      fs.copyFileSync(pkgPath, path.join(stagingDir, "package.json"));
      fs.writeFileSync(path.join(stagingDir, lockfile.name), lockedBytes);

      const exec = params.installExecutor ?? createDefaultDependencyInstallExecutor();
      const res = await exec({
        stagingDir,
        timeoutSeconds: params.timeoutSeconds ?? 180,
        secretsToRedact: secrets,
        allowLifecycleScripts,
      });

      const stagedModules = path.join(stagingDir, "node_modules");
      if (res.timedOut || res.exitCode !== 0 || !fs.existsSync(stagedModules)) {
        const detail = redactString(
          (res.stderr || res.stdout || "").trim().slice(0, 400),
          secrets
        );
        throw new Error(
          res.timedOut
            ? `Dependency installation timed out for lockfile ${lockfileHash.slice(0, 12)}`
            : `Dependency installation failed (exitCode=${res.exitCode}): ${detail}`
        );
      }

      setTreeWritable(cacheEntryDir);
      fs.rmSync(cacheEntryDir, { recursive: true, force: true });
      fs.mkdirSync(cacheEntryDir, { recursive: true });
      try {
        fs.renameSync(stagedModules, cachedNodeModules);
        setTreeReadOnly(cachedNodeModules);
        fs.writeFileSync(
          readyMarker,
          JSON.stringify({
            lockfileHash,
            lockfile: lockfile.name,
            allowLifecycleScripts,
            createdAt: new Date().toISOString(),
          }),
          "utf8"
        );
      } catch (promoteErr) {
        try {
          setTreeWritable(cacheEntryDir);
          fs.rmSync(cacheEntryDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of partial cache entry
        }
        throw promoteErr;
      }
      status = "PROVISIONED";
    } finally {
      try {
        setTreeWritable(stagingDir);
      } catch {
        // Ignore permission restore errors on staging cleanup
      }
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  });

  linkNodeModulesIntoWorktree(params.worktreePath, cachedNodeModules, cacheKey, cacheRoot);

  return {
    status,
    lockfileHash,
    cacheEntryDir,
    nodeModulesPath: path.join(params.worktreePath, "node_modules"),
  };
}
