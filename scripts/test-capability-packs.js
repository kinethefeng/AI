const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  buildCapabilityPack,
  verifyCapabilityPack,
  manifestName,
} = require('./build-capability-packs');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guada-capability-pack-'));
  const packDir = path.join(root, 'demo-pack');
  fs.mkdirSync(packDir, { recursive: true });
  fs.writeFileSync(path.join(packDir, 'SKILL.md'), '---\nname: demo-pack\nversion: 1.0.0\n---\n\nDemo skill\n');
  return { root, packDir };
}

function cleanup(root) {
  fs.rmSync(root, { recursive: true, force: true });
}

test('正常生成并校验能力包清单', () => {
  const { root, packDir } = fixture();
  try {
    const { manifest } = buildCapabilityPack(packDir, { generatedAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(manifest.packageId, 'demo-pack');
    assert.equal(manifest.version, '1.0.0');
    assert.equal(manifest.files.length, 1);
    assert.equal(manifest.files[0].path, 'SKILL.md');
    assert.equal(verifyCapabilityPack(packDir).files[0].sha256, manifest.files[0].sha256);
  } finally {
    cleanup(root);
  }
});

test('文件被篡改后校验失败', () => {
  const { root, packDir } = fixture();
  try {
    buildCapabilityPack(packDir);
    fs.appendFileSync(path.join(packDir, 'SKILL.md'), 'tampered\n');
    assert.throws(() => verifyCapabilityPack(packDir), /hash mismatch|size mismatch/);
  } finally {
    cleanup(root);
  }
});

test('缺少清单时校验失败', () => {
  const { root, packDir } = fixture();
  try {
    buildCapabilityPack(packDir);
    fs.rmSync(path.join(packDir, manifestName));
    assert.throws(() => verifyCapabilityPack(packDir), /missing capability-pack\.json/);
  } finally {
    cleanup(root);
  }
});

test('清单版本与 SKILL.md 不一致时校验失败', () => {
  const { root, packDir } = fixture();
  try {
    buildCapabilityPack(packDir);
    const file = path.join(packDir, manifestName);
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    manifest.version = '2.0.0';
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
    assert.throws(() => verifyCapabilityPack(packDir), /version mismatch/);
  } finally {
    cleanup(root);
  }
});

test('清单包含越界路径时校验失败', () => {
  const { root, packDir } = fixture();
  try {
    buildCapabilityPack(packDir);
    fs.writeFileSync(path.join(root, 'outside.txt'), 'outside');
    const file = path.join(packDir, manifestName);
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    manifest.files[0].path = '../outside.txt';
    fs.writeFileSync(file, JSON.stringify(manifest, null, 2));
    assert.throws(() => verifyCapabilityPack(packDir), /escaping path/);
  } finally {
    cleanup(root);
  }
});
