// Synthetic provider tests must never pick up the developer's live Keychain preference.
process.env.CLAUDE_COMPANION_DISABLE_KEYCHAIN = "1";
