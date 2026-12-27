import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const credentialOverrides = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_PROFILE", "ANTHROPIC_FEDERATION_RULE_ID", "CLAUDE_CODE_OAUTH_TOKEN"
];
const providerOverrides = [
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"
];

function isNonemptyString(value) {
  return typeof value === "string" && Boolean(value.trim()) && !value.includes("\0");
}

function readKeychainConfig(homeDir) {
  const configPath = path.join(homeDir, ".codex", "claude-plugin-codex", "keychain-auth.json");
  try {
    const { service, account, executable = path.join(homeDir, ".local", "bin", "claude") } =
      JSON.parse(readFileSync(configPath, "utf8"));
    if (
      !isNonemptyString(service) ||
      !isNonemptyString(account) ||
      !isNonemptyString(executable) ||
      !path.isAbsolute(executable)
    ) {
      throw new Error("Invalid configuration.");
    }
    return { service, account, executable };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error("Claude Advisor Keychain configuration is invalid.");
  }
}

function hasAuthOverride(env) {
  return credentialOverrides.some((name) => Boolean(env[name])) ||
    providerOverrides.some((name) => env[name] && !/^(0|false|no|off)$/i.test(env[name])) ||
    (env.ANTHROPIC_BASE_URL && !/^https:\/\/api\.anthropic\.com\/?$/.test(env.ANTHROPIC_BASE_URL));
}

function checkUserAuthentication(homeDir, env) {
  const configDir = path.join(homeDir, ".claude");
  if (env.CLAUDE_CONFIG_DIR && path.resolve(env.CLAUDE_CONFIG_DIR) !== configDir) {
    throw new Error("Claude Advisor Keychain authentication requires the default Claude configuration directory.");
  }
  if (hasAuthOverride(env)) {
    throw new Error("Claude Advisor Keychain authentication conflicts with the environment's Claude provider or credentials.");
  }
  let settings;
  try {
    settings = JSON.parse(readFileSync(path.join(configDir, "settings.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw new Error("Claude Advisor could not validate the user's Claude settings for Keychain authentication.");
  }
  if (settings?.apiKeyHelper || hasAuthOverride(settings?.env ?? {})) {
    throw new Error("Claude Advisor Keychain authentication conflicts with the user's Claude provider or credentials.");
  }
}

function readOAuthToken(config, lookup) {
  try {
    const result = lookup("/usr/bin/security", [
      "find-generic-password", "-w", "-s", config.service, "-a", config.account
    ], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 8_000,
      maxBuffer: 4_096
    });
    const token = result.stdout?.trim();
    if (!result.error && result.status === 0 && token && /^[\x21-\x7e]+$/.test(token)) return token;
  } catch {
    // Keep the Keychain process output and arguments out of diagnostics.
  }
  throw new Error("Claude Advisor could not read its OAuth token from the login Keychain.");
}

export function createClaudeProcessResolver({
  homeDir = homedir(),
  platform = process.platform,
  lookup = spawnSync,
  disabled = process.env.CLAUDE_COMPANION_DISABLE_KEYCHAIN === "1"
} = {}) {
  let keychain;
  let token;

  function configuration() {
    if (keychain === undefined) {
      keychain = platform === "darwin" && !disabled ? readKeychainConfig(homeDir) : null;
    }
    return keychain;
  }

  return {
    keychainConfigured() {
      return configuration() !== null;
    },
    modelArguments(args) {
      if (!configuration() || !args.includes("-p")) return args;
      return [...args, "--setting-sources", "user", "--settings", JSON.stringify({ disableAllHooks: true })];
    },
    resolve(env) {
      const config = configuration();
      if (!config) return { executable: "claude", env };
      checkUserAuthentication(homeDir, env);
      token ??= readOAuthToken(config, lookup);
      return {
        executable: config.executable,
        env: {
          ...env,
          CLAUDE_CODE_OAUTH_TOKEN: token,
          CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1"
        }
      };
    }
  };
}
