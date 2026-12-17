import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const FIXED_SYSTEM_PATH_DIRS: readonly string[] =
  process.platform === "win32"
    ? [
        path.join(process.env.SystemRoot ?? "C:\\Windows", "System32"),
        path.join(process.env.SystemRoot ?? "C:\\Windows"),
      ]
    : ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];

export const FIXED_SYSTEM_PATH = FIXED_SYSTEM_PATH_DIRS.join(path.delimiter);

const ALLOWED_INHERITED_ENV_KEYS: readonly string[] = [
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "TERM",
  "JAVA_HOME",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
];

function isSafeSystemDir(dirPath: string): boolean {
  if (!path.isAbsolute(dirPath)) return false;
  const normalized = path.resolve(dirPath);
  if (!FIXED_SYSTEM_PATH_DIRS.includes(normalized)) {
    return false;
  }
  try {
    const stat = fs.statSync(normalized);
    if (!stat.isDirectory()) return false;
    // Reject world-writable directories on POSIX
    if (process.platform !== "win32" && (stat.mode & 0o002) !== 0) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function filterTrustedPathEntries(rawPath: string | undefined): string[] {
  if (!rawPath) return [];
  const entries = rawPath.split(path.delimiter).map((e) => e.trim()).filter(Boolean);
  const trusted: string[] = [];
  for (const entry of entries) {
    const resolved = path.resolve(entry);
    if (isSafeSystemDir(resolved) && !trusted.includes(resolved)) {
      trusted.push(resolved);
    }
  }
  return trusted;
}

export function buildSafeSubprocessEnv(
  extraEnv?: NodeJS.ProcessEnv,
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const safeEnv: NodeJS.ProcessEnv = {};

  for (const key of ALLOWED_INHERITED_ENV_KEYS) {
    const val = baseEnv[key];
    if (typeof val === "string" && val.length > 0) {
      safeEnv[key] = val;
    }
  }

  // Always enforce a fixed, non-user-writable system PATH
  const filtered = filterTrustedPathEntries(FIXED_SYSTEM_PATH);
  safeEnv.PATH = filtered.length > 0 ? filtered.join(path.delimiter) : FIXED_SYSTEM_PATH;

  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (k === "PATH") continue; // Never allow callers to inject arbitrary PATH entries
      if (v !== undefined) {
        safeEnv[k] = v;
      }
    }
  }

  return safeEnv;
}

export function resolveTrustedExecutable(
  bin: string,
  options?: { readonly allowUserLocalBin?: boolean }
): string {
  const trimmed = bin.trim();
  if (trimmed.length === 0) {
    throw new Error("Executable name must not be empty");
  }

  if (path.isAbsolute(trimmed)) {
    const stat = fs.statSync(trimmed);
    if (!stat.isFile()) {
      throw new Error(`Trusted executable path is not a regular file: ${trimmed}`);
    }
    fs.accessSync(trimmed, fs.constants.X_OK);
    return trimmed;
  }

  const searchDirs: string[] = [...FIXED_SYSTEM_PATH_DIRS];
  if (options?.allowUserLocalBin) {
    searchDirs.push(path.join(os.homedir(), ".local", "bin"));
  }

  for (const dir of searchDirs) {
    const candidate = path.join(dir, trimmed);
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // Try next directory
    }
  }

  throw new Error(`Trusted executable not found: ${trimmed}`);
}

export function runGitCommand(cwd: string, args: readonly string[]): string {
  const gitBin = resolveTrustedExecutable("git");
  return execFileSync(gitBin, ["-C", cwd, ...args], {
    encoding: "utf8",
    env: buildSafeSubprocessEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
