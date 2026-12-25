const SENSITIVE_KEY_RE =
  /(?:^|_)(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|AUTH|CREDENTIAL|COOKIE|SESSION)(?:$|_)/i;

const SENSITIVE_EXACT = new Set([
  'GROQ_API_KEY',
  'GEMINI_API_KEY',
  'LLM_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'AMMU_LAUNCH_TOKEN',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GITHUB_TOKEN',
  'GH_TOKEN',
]);

/**
 * Produces a sanitized environment dictionary for untrusted or semi-trusted child processes
 * (e.g., PowerShell commands, Playwright launches, workspace tools) so LLM/API secrets never leak.
 */
export function scrubEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string') continue;
    if (SENSITIVE_EXACT.has(key) || SENSITIVE_KEY_RE.test(key)) continue;
    clean[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (SENSITIVE_EXACT.has(key) || SENSITIVE_KEY_RE.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}
