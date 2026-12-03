const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const defaultBundledDir = path.join(repoRoot, 'backend-ts', 'bundled-skills');
const manifestName = 'capability-pack.json';
const capabilityPackIds = ['qwen-file-read', 'qwen-file-write', 'qwen-safe-finish'];
const ignoredDirs = new Set(['__pycache__', '.git', 'node_modules']);
const ignoredFile = /\.(?:pyc|pyo|tmp|log)$/i;

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function listFiles(root, relative = '') {
  const files = [];
  for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const rel = relative ? path.join(relative, entry.name) : entry.name;
    if (entry.isDirectory()) {
      if (ignoredDirs.has(entry.name)) continue;
      files.push(...listFiles(root, rel));
    } else if (entry.isFile() && entry.name !== manifestName && !ignoredFile.test(entry.name)) {
      files.push(rel);
    }
  }
  return files.sort((a, b) => a.localeCompare(b));
}

function readSkillVersion(packDir) {
  const skillMd = path.join(packDir, 'SKILL.md');
  if (!fs.existsSync(skillMd)) throw new Error(`Capability pack missing SKILL.md: ${packDir}`);
  const content = fs.readFileSync(skillMd, 'utf8');
  const match = content.match(/^version:\s*['"]?([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)['"]?\s*$/m);
  if (!match) throw new Error(`Capability pack missing semantic version: ${skillMd}`);
  return match[1];
}

function buildCapabilityPack(packDir, options = {}) {
  const root = path.resolve(packDir);
  const id = path.basename(root);
  const version = options.version || readSkillVersion(root);
  const files = listFiles(root).map((rel) => {
    const file = path.join(root, rel);
    return {
      path: rel.split(path.sep).join('/'),
      bytes: fs.statSync(file).size,
      sha256: sha256(file),
    };
  });
  if (files.length === 0) throw new Error(`Capability pack has no files: ${root}`);
  const manifest = {
    schemaVersion: 1,
    packageId: id,
    version,
    generatedAt: options.generatedAt || new Date().toISOString(),
    files,
  };
  fs.writeFileSync(path.join(root, manifestName), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { packDir: root, manifest };
}

function verifyCapabilityPack(packDir, options = {}) {
  const root = path.resolve(packDir);
  const manifestPath = path.join(root, manifestName);
  if (!fs.existsSync(manifestPath)) throw new Error(`Capability pack missing ${manifestName}: ${root}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const expectedId = options.id || path.basename(root);
  const expectedVersion = options.version || readSkillVersion(root);
  if (manifest.schemaVersion !== 1 || manifest.packageId !== expectedId) {
    throw new Error(`Capability pack manifest format or id mismatch: ${root}`);
  }
  if (manifest.version !== expectedVersion) {
    throw new Error(`Capability pack version mismatch: expected ${expectedVersion}, got ${manifest.version}`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error(`Capability pack manifest has no files: ${root}`);
  }
  const seen = new Set();
  for (const item of manifest.files) {
    const rel = String(item.path || '').replace(/\\/g, '/');
    if (!rel || rel === manifestName || path.posix.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) {
      throw new Error(`Capability pack contains invalid path: ${rel}`);
    }
    if (seen.has(rel)) throw new Error(`Capability pack contains duplicate path: ${rel}`);
    seen.add(rel);
    const file = path.resolve(root, rel);
    const relative = path.relative(root, file);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`Capability pack contains escaping path: ${rel}`);
    }
    if (!fs.existsSync(file)) throw new Error(`Capability pack missing file: ${rel}`);
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error(`Capability pack entry is not a file: ${rel}`);
    if (stat.size !== item.bytes) throw new Error(`Capability pack file size mismatch: ${rel}`);
    if (sha256(file) !== item.sha256) throw new Error(`Capability pack file hash mismatch: ${rel}`);
  }
  return manifest;
}

function buildCapabilityPacks(options = {}) {
  const bundledDir = path.resolve(options.bundledDir || defaultBundledDir);
  const ids = options.packIds || capabilityPackIds;
  return ids.map((id) => buildCapabilityPack(path.join(bundledDir, id), options));
}

function verifyCapabilityPacks(options = {}) {
  const bundledDir = path.resolve(options.bundledDir || defaultBundledDir);
  const ids = options.packIds || capabilityPackIds;
  return ids.map((id) => verifyCapabilityPack(path.join(bundledDir, id), { id }));
}

if (require.main === module) {
  try {
    if (process.argv.includes('--check')) {
      const manifests = verifyCapabilityPacks();
      console.log(`Capability packs verified: ${manifests.length} packs, ${manifests.reduce((sum, manifest) => sum + manifest.files.length, 0)} files`);
    } else {
      const results = buildCapabilityPacks();
      console.log(`Capability packs built: ${results.length} packs, ${results.reduce((sum, item) => sum + item.manifest.files.length, 0)} files`);
    }
  } catch (error) {
    console.error(`Capability pack build failed: ${error.message}`);
    process.exit(1);
  }
}

module.exports = {
  buildCapabilityPack,
  verifyCapabilityPack,
  buildCapabilityPacks,
  verifyCapabilityPacks,
  capabilityPackIds,
  manifestName,
};
