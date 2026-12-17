import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactString } from "../security/redact.js";
import type {
  FindingCategory,
  FindingSeverity,
  ScanOptions,
  ScanResult,
  ScoutFinding,
} from "./types.js";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".cache",
  "out",
  ".reponightmare",
  ".turbo",
  ".parcel-cache",
]);

const DEFAULT_MAX_FILES = 2000;
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;

const TEST_DIR_PATTERN = /(?:^|\/)(?:test|tests|__tests__)(?:\/|$)/i;
const TEST_EXT_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;

function isTestFilePath(relFile: string): boolean {
  return TEST_DIR_PATTERN.test(relFile) || TEST_EXT_PATTERN.test(relFile);
}

function hasEmptyCatchBlock(line: string): boolean {
  const idx = line.indexOf("catch");
  if (idx === -1) return false;
  let i = idx + 5;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  if (line[i] === "(") {
    const closeParen = line.indexOf(")", i + 1);
    if (closeParen === -1) return false;
    i = closeParen + 1;
    while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  }
  if (line[i] !== "{") return false;
  i++;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  return line[i] === "}";
}

const SOURCE_EXT_PATTERN = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php)$/i;

const SECRET_REGEXES: readonly { rule: string; severity: FindingSeverity; regex: RegExp }[] = [
  {
    rule: "private_key",
    severity: "BLOCKER",
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g,
  },
  {
    rule: "github_token",
    severity: "CRITICAL",
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  },
  {
    rule: "sonar_token",
    severity: "CRITICAL",
    regex: /\bsq[puab]_[A-Za-z0-9]{16,}\b/g,
  },
  {
    rule: "aws_access_key",
    severity: "CRITICAL",
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    rule: "hardcoded_credential",
    severity: "CRITICAL",
    regex:
      /\b(?:api[_-]?key|apikey|secret[_-]?key|password|passwd|auth[_-]?token|access[_-]?token)\b[ \t]{0,10}[:=][ \t]{0,10}["']([A-Za-z0-9_+/=.-]{12,256})["']/gi,
  },
];

const PLACEHOLDER_VALUE_RE = /^(?:example|dummy|test|changeme|placeholder|your_|redacted|<.+>|\*+)$/i;

function makeFingerprint(
  category: FindingCategory,
  relFile: string,
  line: number,
  ruleKey: string
): string {
  return crypto
    .createHash("sha256")
    .update(`${category}:${relFile}:${line}:${ruleKey}`)
    .digest("hex");
}

function makeFinding(params: {
  category: FindingCategory;
  severity: FindingSeverity;
  source: "TEST" | "STATIC_AUDIT";
  file: string;
  line: number;
  ruleKey: string;
  title: string;
  explanation: string;
  evidence: string;
  priorityScore: number;
  secrets: readonly string[];
}): ScoutFinding {
  const fingerprint = makeFingerprint(params.category, params.file, params.line, params.ruleKey);
  return {
    id: `fnd_${fingerprint.slice(0, 12)}`,
    fingerprint,
    file: params.file,
    line: params.line,
    category: params.category,
    severity: params.severity,
    source: params.source,
    title: redactString(params.title, params.secrets),
    explanation: redactString(params.explanation, params.secrets),
    evidence: redactString(params.evidence.trim().slice(0, 240), params.secrets),
    priorityScore: params.priorityScore,
  };
}

export function validateGitRepository(repoPath: string): string {
  if (typeof repoPath !== "string" || repoPath.trim().length === 0) {
    throw new Error("Repository path must be a non-empty string");
  }

  let realRoot: string;
  try {
    realRoot = fs.realpathSync(repoPath);
  } catch {
    throw new Error(`Repository path does not exist: ${repoPath}`);
  }

  const rootStat = fs.statSync(realRoot);
  if (!rootStat.isDirectory()) {
    throw new Error(`Repository path is not a directory: ${repoPath}`);
  }

  const gitEntry = path.join(realRoot, ".git");
  if (!fs.existsSync(gitEntry)) {
    throw new Error(`Path is not a Git repository (missing .git): ${repoPath}`);
  }

  return realRoot;
}

function isInsideRoot(realTarget: string, realRoot: string): boolean {
  return realTarget === realRoot || realTarget.startsWith(realRoot + path.sep);
}

function isBinaryBuffer(buf: Buffer): boolean {
  const checkLen = Math.min(buf.length, 1024);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function maskLineSecrets(line: string, secrets: readonly string[]): string {
  let masked = redactString(line, secrets);
  for (const { regex } of SECRET_REGEXES) {
    const cloned = new RegExp(regex.source, regex.flags);
    masked = masked.replace(cloned, (full, captured?: string) => {
      if (typeof captured === "string" && captured.length > 0) {
        return full.replace(captured, "[REDACTED]");
      }
      return "[REDACTED]";
    });
  }
  return masked;
}

export function scanRepository(repoPath: string, options: ScanOptions = {}): ScanResult {
  const realRoot = validateGitRepository(repoPath);
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileBytes = options.maxFileSizeBytes ?? DEFAULT_MAX_FILE_BYTES;
  const secrets = options.secretsToRedact ?? [];

  const findings: ScoutFinding[] = [];
  const visitedDirs = new Set<string>([realRoot]);
  let filesScanned = 0;
  let filesSkipped = 0;
  let hasTests = false;
  let hasPackageJson = false;
  let hasLockfile = false;
  let packageJsonRelPath = "package.json";
  let packageJsonContent: string | null = null;
  let packageLockContent: string | null = null;

  function walk(dir: string): void {
    if (filesScanned >= maxFiles) return;

    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (filesScanned >= maxFiles) break;
      const fullPath = path.join(dir, entry.name);

      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(fullPath);
      } catch {
        filesSkipped++;
        continue;
      }

      let resolvedPath = fullPath;
      if (lstat.isSymbolicLink()) {
        try {
          resolvedPath = fs.realpathSync(fullPath);
        } catch {
          filesSkipped++;
          continue;
        }
        if (!isInsideRoot(resolvedPath, realRoot)) {
          filesSkipped++;
          continue;
        }
      }

      let stat: fs.Stats;
      try {
        stat = fs.statSync(resolvedPath);
      } catch {
        filesSkipped++;
        continue;
      }

      if (stat.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        if (visitedDirs.has(resolvedPath)) {
          continue;
        }
        visitedDirs.add(resolvedPath);
        walk(resolvedPath);
        continue;
      }

      if (!stat.isFile()) continue;

      const relFile = path.relative(realRoot, fullPath).split(path.sep).join("/");
      if (isTestFilePath(relFile)) {
        hasTests = true;
      }
      if (relFile === "package.json") {
        hasPackageJson = true;
        packageJsonRelPath = relFile;
      }
      if (
        relFile === "package-lock.json" ||
        relFile === "pnpm-lock.yaml" ||
        relFile === "yarn.lock"
      ) {
        hasLockfile = true;
      }

      if (stat.size > maxFileBytes) {
        filesSkipped++;
        continue;
      }

      let buf: Buffer;
      try {
        buf = fs.readFileSync(resolvedPath);
      } catch {
        filesSkipped++;
        continue;
      }

      if (isBinaryBuffer(buf)) {
        filesSkipped++;
        continue;
      }

      filesScanned++;
      const text = buf.toString("utf8");

      if (relFile === "package.json") {
        packageJsonContent = text;
      } else if (relFile === "package-lock.json") {
        packageLockContent = text;
      }

      scanFileContent(relFile, text, secrets, findings);
    }
  }

  walk(realRoot);

  // Dependency hygiene checks
  if (hasPackageJson && packageJsonContent !== null) {
    checkDependencies(
      packageJsonRelPath,
      packageJsonContent,
      hasLockfile,
      packageLockContent,
      secrets,
      findings
    );
  }

  // Missing tests check
  if (filesScanned > 0 && !hasTests) {
    findings.push(
      makeFinding({
        category: "MISSING_TESTS",
        severity: "MAJOR",
        source: "TEST",
        file: ".",
        line: 1,
        ruleKey: "no_test_files",
        title: "No test directories or test files detected",
        explanation:
          "Repository contains source files but no test/tests/__tests__ directory or *.test.*/*.spec.* files.",
        evidence: `filesScanned=${filesScanned}, testFiles=0`,
        priorityScore: 75,
        secrets,
      })
    );
  }

  return {
    repoPath: realRoot,
    filesScanned,
    filesSkipped,
    findings,
  };
}

function scanFileContent(
  relFile: string,
  text: string,
  secrets: readonly string[],
  findings: ScoutFinding[]
): void {
  const lines = text.split(/\r?\n/);
  const isSource = SOURCE_EXT_PATTERN.test(relFile);
  const isTest = isTestFilePath(relFile);

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i] ?? "";

    // 1. Hardcoded potential secrets (checked first; always masked)
    for (const { rule, severity, regex } of SECRET_REGEXES) {
      const re = new RegExp(regex.source, regex.flags);
      const match = re.exec(line);
      if (match) {
        const captured = match[1];
        if (typeof captured === "string" && PLACEHOLDER_VALUE_RE.test(captured)) {
          continue;
        }
        findings.push(
          makeFinding({
            category: "HARDCODED_SECRET",
            severity,
            source: "STATIC_AUDIT",
            file: relFile,
            line: lineNo,
            ruleKey: rule,
            title: `Potential hardcoded secret (${rule}) in ${relFile}:${lineNo}`,
            explanation:
              "Detected a pattern resembling a credential or API token. Rotate if real and move to environment variables.",
            evidence: maskLineSecrets(line, secrets),
            priorityScore: severity === "BLOCKER" ? 100 : 95,
            secrets,
          })
        );
      }
    }

    // 2. TODO / FIXME comments
    const todoMatch = /\b(TODO|FIXME)\b/i.exec(line);
    if (todoMatch) {
      const kind = (todoMatch[1] ?? "TODO").toUpperCase();
      const isFixme = kind === "FIXME";
      findings.push(
        makeFinding({
          category: "TODO_FIXME",
          severity: isFixme ? "MAJOR" : "MINOR",
          source: "STATIC_AUDIT",
          file: relFile,
          line: lineNo,
          ruleKey: kind,
          title: `${kind} comment in ${relFile}:${lineNo}`,
          explanation: `Found ${kind} marker indicating unfinished or defective code.`,
          evidence: maskLineSecrets(line, secrets),
          priorityScore: isFixme ? 55 : 30,
          secrets,
        })
      );
    }

    // 3. Basic code-quality issues in non-test source files
    if (isSource && !isTest) {
      if (/\bconsole\.log\s*\(/.test(line)) {
        findings.push(
          makeFinding({
            category: "CODE_QUALITY",
            severity: "MINOR",
            source: "STATIC_AUDIT",
            file: relFile,
            line: lineNo,
            ruleKey: "console_log",
            title: `Debug console.log in ${relFile}:${lineNo}`,
            explanation: "Leftover console.log statement in non-test source code.",
            evidence: maskLineSecrets(line, secrets),
            priorityScore: 25,
            secrets,
          })
        );
      }
      if (hasEmptyCatchBlock(line)) {
        findings.push(
          makeFinding({
            category: "CODE_QUALITY",
            severity: "MAJOR",
            source: "STATIC_AUDIT",
            file: relFile,
            line: lineNo,
            ruleKey: "empty_catch",
            title: `Empty catch block in ${relFile}:${lineNo}`,
            explanation: "Swallowing exceptions in an empty catch block hides runtime failures.",
            evidence: maskLineSecrets(line, secrets),
            priorityScore: 50,
            secrets,
          })
        );
      }
    }
  }
}

function checkDependencies(
  pkgPath: string,
  pkgContent: string,
  hasLockfile: boolean,
  lockContent: string | null,
  secrets: readonly string[],
  findings: ScoutFinding[]
): void {
  let pkg: {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };

  try {
    pkg = JSON.parse(pkgContent) as typeof pkg;
  } catch {
    findings.push(
      makeFinding({
        category: "DEPENDENCY_HYGIENE",
        severity: "CRITICAL",
        source: "STATIC_AUDIT",
        file: pkgPath,
        line: 1,
        ruleKey: "invalid_package_json",
        title: "Invalid JSON in package.json",
        explanation: "package.json could not be parsed as valid JSON.",
        evidence: "JSON.parse(package.json) failed",
        priorityScore: 90,
        secrets,
      })
    );
    return;
  }

  const allDeps = {
    ...(pkg.dependencies ?? {}),
    ...(pkg.devDependencies ?? {}),
  };
  const depEntries = Object.entries(allDeps);

  if (depEntries.length > 0 && !hasLockfile) {
    findings.push(
      makeFinding({
        category: "DEPENDENCY_HYGIENE",
        severity: "MAJOR",
        source: "STATIC_AUDIT",
        file: pkgPath,
        line: 1,
        ruleKey: "missing_lockfile",
        title: "Missing lockfile for declared dependencies",
        explanation:
          "package.json declares dependencies but no package-lock.json, pnpm-lock.yaml, or yarn.lock was found.",
        evidence: `dependencies=${depEntries.length}, lockfile=missing`,
        priorityScore: 60,
        secrets,
      })
    );
  }

  for (const [depName, version] of depEntries) {
    if (version === "*" || version === "latest") {
      findings.push(
        makeFinding({
          category: "DEPENDENCY_HYGIENE",
          severity: "MAJOR",
          source: "STATIC_AUDIT",
          file: pkgPath,
          line: 1,
          ruleKey: `unpinned_${depName}`,
          title: `Unpinned dependency version for ${depName} (${version})`,
          explanation: "Using '*' or 'latest' makes builds non-reproducible.",
          evidence: `"${depName}": "${version}"`,
          priorityScore: 55,
          secrets,
        })
      );
    }
  }

  if (lockContent !== null) {
    try {
      const lock = JSON.parse(lockContent) as { lockfileVersion?: number };
      if (typeof lock.lockfileVersion === "number" && lock.lockfileVersion < 2) {
        findings.push(
          makeFinding({
            category: "DEPENDENCY_HYGIENE",
            severity: "MINOR",
            source: "STATIC_AUDIT",
            file: "package-lock.json",
            line: 1,
            ruleKey: "outdated_lockfile",
            title: `Outdated package-lock.json lockfileVersion (${lock.lockfileVersion})`,
            explanation: "Lockfile uses legacy v1 format; consider upgrading with npm.",
            evidence: `lockfileVersion=${lock.lockfileVersion}`,
            priorityScore: 35,
            secrets,
          })
        );
      }
    } catch {
      findings.push(
        makeFinding({
          category: "DEPENDENCY_HYGIENE",
          severity: "MAJOR",
          source: "STATIC_AUDIT",
          file: "package-lock.json",
          line: 1,
          ruleKey: "invalid_lockfile_json",
          title: "Invalid JSON in package-lock.json",
          explanation: "package-lock.json could not be parsed as valid JSON.",
          evidence: "JSON.parse(package-lock.json) failed",
          priorityScore: 65,
          secrets,
        })
      );
    }
  }
}
