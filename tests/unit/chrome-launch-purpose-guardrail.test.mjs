import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(__dirname, '../../../webmcp-cli/bin/webmcp-cli.mjs');

function makeFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'webmcp-launch-purpose-'));
  const managedDir = path.join(root, 'managed-profiles');
  for (const slug of ['hieu2906090', 'scum']) {
    const dir = path.join(managedDir, slug);
    mkdirSync(path.join(dir, slug === 'scum' ? 'Profile 9' : 'Default'), { recursive: true });
    writeFileSync(
      path.join(dir, '.webmcp-meta.json'),
      JSON.stringify({
        name: slug,
        profileDir: slug === 'scum' ? 'Profile 9' : 'Default',
        createdAt: 1,
      }),
    );
  }
  return root;
}

function runLaunchCli(root, cwd, args, extraEnv = {}) {
  return spawnSync(process.execPath, [BIN, 'launch', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      WEBMCP_CHROME_BINARY: process.execPath,
      WEBMCP_DATA_DIR: root,
      WEBMCP_HOME: root,
      WEBMCP_BOUND_PROFILE: '',
      WEBMCP_BOUND_PROFILE_CONFIG: '',
      WEBMCP_LAUNCH_PURPOSE: '',
      ...extraEnv,
    },
  });
}

test('mobile-only fb_growth_config without desktop bindings allows launching existing managed profile', () => {
  const root = makeFixture();
  try {
    const projRoot = path.join(root, 'ho-so-cong-trinh');
    mkdirSync(path.join(projRoot, 'config'), { recursive: true });
    writeFileSync(
      path.join(projRoot, 'config', 'fb_growth_config.json'),
      JSON.stringify({
        channel_id: 'ho-so-cong-trinh',
        channel_display_name: 'Hồ Sơ Công Trình (Ch1 — Isolated Slot)',
        publish: {
          mode: 'mobile',
          enable_desktop_fallback: false,
        },
      }),
    );

    const res = runLaunchCli(root, projRoot, ['--name', 'hieu2906090', '--gateway', '--dry-run', '--json']);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /managed-profiles\/hieu2906090/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('desktop-bound fb_growth_config blocks mismatched publish launch but allows --purpose douyin', () => {
  const root = makeFixture();
  try {
    const projRoot = path.join(root, 'scum-story-reup');
    mkdirSync(path.join(projRoot, 'config'), { recursive: true });
    writeFileSync(
      path.join(projRoot, 'config', 'fb_growth_config.json'),
      JSON.stringify({
        channel_id: 'scum-story-reup',
        managed_profile_id: 'managed:scum',
        chrome_profile: 'Profile 9',
        publish: {
          mode: 'mobile',
          enable_desktop_fallback: false,
        },
      }),
    );

    // Default publish purpose still blocks mismatched profile.
    const blockedPub = runLaunchCli(root, projRoot, ['--name', 'hieu2906090', '--dry-run', '--json']);
    assert.equal(blockedPub.status, 1);
    assert.match(blockedPub.stderr, /\[GUARDRAIL BLOCKED\]/);

    // --purpose douyin without binding.local.json allows launching hieu2906090.
    const okNoBind = runLaunchCli(root, projRoot, ['--name', 'hieu2906090', '--purpose', 'douyin', '--dry-run', '--json']);
    assert.equal(okNoBind.status, 0, okNoBind.stderr || okNoBind.stdout);
    assert.match(okNoBind.stdout, /managed-profiles\/hieu2906090/);

    // --purpose douyin WITH binding.local.json allows pinned profile and blocks mismatch.
    writeFileSync(
      path.join(projRoot, 'config', 'binding.local.json'),
      JSON.stringify({
        chrome: {
          defaultProfile: 'hieu2906090',
          profiles: { douyin: 'hieu2906090' },
        },
      }),
    );

    const okBound = runLaunchCli(root, projRoot, ['--name', 'hieu2906090', '--purpose', 'douyin', '--dry-run', '--json']);
    assert.equal(okBound.status, 0, okBound.stderr || okBound.stdout);

    const blockedMismatch = runLaunchCli(root, projRoot, ['--name', 'scum', '--purpose', 'douyin', '--dry-run', '--json']);
    assert.equal(blockedMismatch.status, 1);
    assert.match(blockedMismatch.stderr, /\[GUARDRAIL BLOCKED\]/);

    // Env WEBMCP_LAUNCH_PURPOSE=ingest also scopes to binding.local.json.
    const okEnv = runLaunchCli(root, projRoot, ['--name', 'hieu2906090', '--dry-run', '--json'], {
      WEBMCP_LAUNCH_PURPOSE: 'ingest',
    });
    assert.equal(okEnv.status, 0, okEnv.stderr || okEnv.stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
