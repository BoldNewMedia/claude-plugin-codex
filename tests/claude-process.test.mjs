import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createClaudeProcessResolver } from "../plugins/claude-code-advisor/scripts/lib/claude-process.mjs";

const service = "Synthetic Keychain item";
const account = "synthetic-account";
const token = "SYNTHETIC_OAUTH_VALUE";

function fixture(t) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "claude-keychain-test-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const config = path.join(homeDir, ".codex", "claude-plugin-codex", "keychain-auth.json");

  return {
    homeDir,
    writeConfig(contents) {
      fs.mkdirSync(path.dirname(config), { recursive: true });
      fs.writeFileSync(config, contents, { mode: 0o600 });
    },
    writeClaudeSettings(contents) {
      const settings = path.join(homeDir, ".claude", "settings.json");
      fs.mkdirSync(path.dirname(settings), { recursive: true });
      fs.writeFileSync(settings, contents, { mode: 0o600 });
    }
  };
}

test("unconfigured, unsupported and disabled Keychain launch use inherited Claude", (t) => {
  const home = fixture(t);
  const env = { PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: "SYNTHETIC_INHERITED_VALUE" };
  const options = {
    homeDir: home.homeDir,
    disabled: false,
    lookup() { assert.fail("an unconfigured launch must not query Keychain"); }
  };

  const unconfigured = createClaudeProcessResolver({ ...options, platform: "darwin" });
  assert.equal(unconfigured.keychainConfigured(), false);
  assert.deepEqual(unconfigured.resolve(env), { executable: "claude", env });

  home.writeConfig(JSON.stringify({ service, account }));
  const unsupported = createClaudeProcessResolver({ ...options, platform: "linux" });
  assert.equal(unsupported.keychainConfigured(), false);
  assert.deepEqual(unsupported.resolve(env), { executable: "claude", env });

  const disabled = createClaudeProcessResolver({ ...options, platform: "darwin", disabled: true });
  assert.equal(disabled.keychainConfigured(), false);
  assert.deepEqual(disabled.resolve(env), { executable: "claude", env });
});

test("reads the home Keychain preference and puts the token only in fresh child environments", (t) => {
  const home = fixture(t);
  home.writeConfig(JSON.stringify({ service, account }));
  const stateRoot = path.join(home.homeDir, "separate-state");
  fs.mkdirSync(stateRoot);
  fs.writeFileSync(path.join(stateRoot, "keychain-auth.json"), JSON.stringify({
    service: "Wrong item",
    account: "wrong-account"
  }));
  const inherited = Object.freeze({
    PATH: "/other/bin",
    CLAUDE_COMPANION_STATE_ROOT: stateRoot
  });
  const calls = [];
  const resolver = createClaudeProcessResolver({
    homeDir: home.homeDir,
    disabled: false,
    platform: "darwin",
    lookup(...args) {
      calls.push(args);
      return { status: 0, stdout: token + "\n" };
    }
  });

  assert.equal(resolver.keychainConfigured(), true);
  assert.deepEqual(calls, []);
  const first = resolver.resolve(inherited);
  const second = resolver.resolve({ ...inherited, NO_COLOR: "1" });

  assert.deepEqual(calls, [[
    "/usr/bin/security",
    ["find-generic-password", "-w", "-s", service, "-a", account],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 8000, maxBuffer: 4096 }
  ]]);
  assert.equal(first.executable, path.join(home.homeDir, ".local", "bin", "claude"));
  assert.deepEqual(first.env, {
    ...inherited,
    CLAUDE_CODE_OAUTH_TOKEN: token,
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1"
  });
  assert.deepEqual(second.env, { ...first.env, NO_COLOR: "1" });
  assert.equal(inherited.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(inherited.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, undefined);
});

test("uses the explicit Claude executable from a valid Keychain preference", (t) => {
  const home = fixture(t);
  const executable = path.join(home.homeDir, "trusted", "claude");
  home.writeConfig(JSON.stringify({ service, account, executable }));
  const resolver = createClaudeProcessResolver({
    homeDir: home.homeDir,
    disabled: false,
    platform: "darwin",
    lookup: () => ({ status: 0, stdout: token })
  });

  assert.equal(resolver.resolve({}).executable, executable);
});

test("rejects malformed Keychain preferences before looking up credentials", (t) => {
  const home = fixture(t);
  const nameMarker = "SYNTHETIC_CONFIG_PRIVATE_MARKER";
  const invalid = [
    nameMarker,
    JSON.stringify({ service: nameMarker, account: "" }),
    JSON.stringify({ service: "", account: nameMarker }),
    JSON.stringify({ service, account, executable: "relative/" + nameMarker })
  ];

  for (const contents of invalid) {
    home.writeConfig(contents);
    assert.throws(() => {
      createClaudeProcessResolver({
        homeDir: home.homeDir,
        disabled: false,
        platform: "darwin",
        lookup() { assert.fail("malformed preferences must not reach Keychain"); }
      }).resolve({});
    }, (error) => {
      assert.match(error.message, /Keychain/i);
      assert.equal(error.message.includes(nameMarker), false);
      return true;
    });
  }
});

test("a failed Keychain lookup stays redacted and is never used as the child token", (t) => {
  const home = fixture(t);
  home.writeConfig(JSON.stringify({ service, account }));
  const marker = "SYNTHETIC_PRIVATE_DIAGNOSTIC";
  const results = [
    { status: 44, stdout: marker, stderr: marker },
    { error: new Error(marker), stdout: marker, stderr: marker },
    { status: 0, stdout: token + "\n" + marker },
    { status: 0, stdout: token + "\0" + marker },
    { status: 0, stdout: token + "\x1b" + marker },
    { status: 0, stdout: "" },
    { status: 0, stdout: token }
  ];
  const resolver = createClaudeProcessResolver({
    homeDir: home.homeDir,
    disabled: false,
    platform: "darwin",
    lookup: () => results.shift()
  });

  const invalidLookups = results.length - 1;
  for (let attempt = 0; attempt < invalidLookups; attempt += 1) {
    assert.throws(() => resolver.resolve({}), (error) => {
      assert.match(error.message, /Keychain/i);
      assert.equal(error.message.includes(marker), false);
      assert.equal(error.message.includes(token), false);
      return true;
    });
  }
  assert.equal(resolver.resolve({}).env.CLAUDE_CODE_OAUTH_TOKEN, token);
  assert.deepEqual(results, []);
});

test("only opted-in model launches restrict settings scope and disable hooks", (t) => {
  const home = fixture(t);
  const resolverFor = (disabled) => createClaudeProcessResolver({
    homeDir: home.homeDir,
    disabled,
    platform: "darwin",
    lookup() { assert.fail("constructing arguments must not query Keychain"); }
  });
  const print = Object.freeze(["-p", "--output-format", "json"]);
  const status = Object.freeze(["auth", "status"]);
  assert.deepEqual(resolverFor(false).modelArguments(print), print);

  home.writeConfig(JSON.stringify({ service, account }));
  const enabled = resolverFor(false);
  assert.deepEqual(enabled.modelArguments(print), [
    ...print,
    "--setting-sources", "user",
    "--settings", '{"disableAllHooks":true}'
  ]);
  assert.deepEqual(enabled.modelArguments(status), status);
  assert.deepEqual(resolverFor(true).modelArguments(print), print);
});

test("rejects inherited conflicting providers and config paths before reading a Keychain token", (t) => {
  const home = fixture(t);
  home.writeConfig(JSON.stringify({ service, account }));
  const marker = "SYNTHETIC_PRIVATE_OVERRIDE";
  const prohibitedEnvironments = [
    { ANTHROPIC_BASE_URL: "https://alternate.invalid/" + marker },
    { ANTHROPIC_API_KEY: marker },
    { ANTHROPIC_AUTH_TOKEN: marker },
    { CLAUDE_CODE_OAUTH_TOKEN: marker },
    { CLAUDE_CODE_USE_BEDROCK: "1" },
    { CLAUDE_CODE_USE_VERTEX: "1" },
    { CLAUDE_CONFIG_DIR: path.join(home.homeDir, marker) }
  ];
  let lookups = 0;
  const resolver = createClaudeProcessResolver({
    homeDir: home.homeDir,
    disabled: false,
    platform: "darwin",
    lookup() {
      lookups += 1;
      return { status: 0, stdout: token };
    }
  });

  for (const env of prohibitedEnvironments) {
    assert.throws(() => resolver.resolve(env), (error) => {
      assert.match(error.message, /Keychain/i);
      assert.equal(error.message.includes(marker), false);
      return true;
    });
  }
  assert.equal(lookups, 0);
  assert.equal(resolver.resolve({ CLAUDE_CONFIG_DIR: path.join(home.homeDir, ".claude") }).env.CLAUDE_CODE_OAUTH_TOKEN, token);
});

test("rejects trusted user settings with conflicting credentials before reading Keychain", (t) => {
  const home = fixture(t);
  home.writeConfig(JSON.stringify({ service, account }));
  const marker = "SYNTHETIC_PRIVATE_USER_SETTING";
  const settingOverrides = [
    { apiKeyHelper: marker },
    { env: { ANTHROPIC_BASE_URL: "https://alternate.invalid/" + marker } },
    { env: { ANTHROPIC_API_KEY: marker } },
    { env: { CLAUDE_CODE_USE_VERTEX: "1" } }
  ];

  for (const setting of settingOverrides) {
    home.writeClaudeSettings(JSON.stringify(setting));
    let lookups = 0;
    const resolver = createClaudeProcessResolver({
      homeDir: home.homeDir,
      disabled: false,
      platform: "darwin",
      lookup() {
        lookups += 1;
        return { status: 0, stdout: token };
      }
    });
    assert.throws(() => resolver.resolve({}), (error) => {
      assert.match(error.message, /Keychain/i);
      assert.equal(error.message.includes(marker), false);
      return true;
    });
    assert.equal(lookups, 0);
  }
});
