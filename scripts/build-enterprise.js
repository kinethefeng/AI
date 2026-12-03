const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { verify } = require('./verify-license-boundary');

const root = path.resolve(__dirname, '..');
const enterpriseDir = path.join(root, 'enterprise');
const outDir = path.join(root, 'release', 'enterprise');
const manifestPath = path.join(outDir, 'license-manifest.json');
const checkOnly = process.argv.includes('--check');

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function verifyExisting() {
  const boundary = verify();
  if (!fs.existsSync(manifestPath)) throw new Error('Missing enterprise license-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const artifact = path.join(outDir, manifest.artifact);
  if (!fs.existsSync(artifact)) throw new Error(`Missing enterprise artifact: ${artifact}`);
  if (sha256(artifact) !== manifest.sha256) throw new Error('Enterprise artifact hash mismatch');
  if (manifest.coreLicense !== 'MIT' || manifest.enterpriseLicense !== 'commercial') {
    throw new Error('Enterprise license manifest has invalid license values');
  }
  console.log(`Enterprise package verified: ${manifest.artifact}`);
  return manifest;
}

function build() {
  const boundary = verify();
  const pkg = JSON.parse(fs.readFileSync(path.join(enterpriseDir, 'package.json'), 'utf8'));
  fs.rmSync(path.join(enterpriseDir, 'dist'), { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  execSync('pnpm exec tsc -p enterprise/tsconfig.json', { cwd: root, stdio: 'inherit' });
  const output = execSync(`npm pack ./enterprise --pack-destination "${outDir}" --json`, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const packed = JSON.parse(output);
  if (!Array.isArray(packed) || !packed[0]?.filename) throw new Error('npm pack did not return an artifact');
  const artifact = packed[0].filename;
  const artifactPath = path.join(outDir, artifact);
  const manifest = {
    schemaVersion: 1,
    packageId: pkg.name,
    version: pkg.version,
    artifact,
    sha256: sha256(artifactPath),
    coreLicense: boundary.coreLicense,
    enterpriseLicense: boundary.enterpriseLicense,
    generatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  fs.copyFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), path.join(outDir, 'CORE_THIRD_PARTY_NOTICES.md'));
  console.log(`Enterprise package built: ${artifact}`);
  console.log(`License manifest: ${path.relative(root, manifestPath)}`);
  return manifest;
}

try {
  const result = checkOnly ? verifyExisting() : build();
  if (checkOnly) console.log(`Enterprise package verified: ${result.artifact}`);
} catch (error) {
  console.error(`FAILED: ${error.message}`);
  process.exit(1);
}
