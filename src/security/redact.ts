const TOKEN_PATTERNS: readonly RegExp[] = [
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsq[puab]_[A-Za-z0-9]{16,}\b/g,
  /\b(Bearer|Basic)[ \t]{1,8}[A-Za-z0-9+/=._-]{12,256}\b/gi,
  /https?:\/\/[^/\s:@]{1,128}:[^/\s@]{1,256}@/gi,
];

export function redactString(
  input: string,
  knownSecrets: readonly string[] = []
): string {
  let output = input;

  for (const secret of knownSecrets) {
    if (secret.length >= 4) {
      output = output.split(secret).join("[REDACTED]");
    }
  }

  for (const pattern of TOKEN_PATTERNS) {
    output = output.replace(pattern, (match) => {
      if (match.toLowerCase().startsWith("bearer ")) return "Bearer [REDACTED]";
      if (match.toLowerCase().startsWith("basic ")) return "Basic [REDACTED]";
      return "[REDACTED]";
    });
  }

  return output;
}

export function redactValue(
  value: unknown,
  knownSecrets: readonly string[] = [],
  seen: WeakSet<object> = new WeakSet<object>()
): unknown {
  if (typeof value === "string") {
    return redactString(value, knownSecrets);
  }
  if (value instanceof Error) {
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);
    return {
      name: value.name,
      message: redactString(value.message, knownSecrets),
      stack: value.stack !== undefined ? redactString(value.stack, knownSecrets) : undefined,
    };
  }
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) {
      return "[Circular]";
    }
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map((item) => redactValue(item, knownSecrets, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactValue(v, knownSecrets, seen);
    }
    return out;
  }
  return value;
}
