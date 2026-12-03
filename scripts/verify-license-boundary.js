const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const corePackages = ['package.json', 'backend-ts/package.json', 'frontend/package.json'];
const runtimeRoots = ['backend-ts/src', 'frontend/src', 'electron', 'plugins'];
const ignoredDirs = new Set(['node_modules', 'dist', '.git', 'coverage', 'test-logs']);
const forbiddenPatterns = [
  /(?:from\s*|import\s*\(\s*|require\s*\(\s*)["'](?:@guada\/enterprise|enterprise)(?:\/[^"']*)?["']/,
  /["'][^"']*(?:^|\/)enterprise\/(?:src|dist|package\.json)[^"']*["']/,
  /\.\.\/(?:\.\.\/)*enterprise\//,
];

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(root, relativePath), 'utf8'));
}

function walk(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ignoredDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else if (/\.(?:[cm]?[jt]sx?|vue|json)$/.test(entry.name)) files.push(full);
  }
  return files;
}

function verify() {
  const errors = [];
  const rootPkg = readJson('package.json');
  const enterprisePkg = readJson('enterprise/package.json');

  for (const relativePath of corePackages) {
    const pkg = readJson(relativePath);
    if (pkg.license !== 'MIT') errors.push(`${relativePath} license must be MIT`);
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      if (pkg[section] && Object.hasOwn(pkg[section], '@guada/enterprise')) {
        errors.push(`${relativePath} must not depend on @guada/enterprise`);
      }
    }
  }

  const license = fs.readFileSync(path.join(root, 'LICENSE'), 'utf8');
  if (!license.startsWith('MIT License')) errors.push('Root LICENSE must remain MIT');

  for (const relativePath of ['THIRD_PARTY_NOTICES.md', 'enterprise/LICENSE', 'enterprise/THIRD_PARTY_NOTICES.md']) {
    if (!fs.existsSync(path.join(root, relativePath))) errors.push(`Missing ${relativePath}`);
  }

  if (enterprisePkg.license !== 'SEE LICENSE IN LICENSE') {
    errors.push('enterprise/package.json must point to its commercial LICENSE');
  }
  if (enterprisePkg.version !== rootPkg.version) {
    errors.push(`Enterprise version ${enterprisePkg.version} must match core version ${rootPkg.version}`);
  }
  for (const required of ['dist', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    if (!enterprisePkg.files?.includes(required)) errors.push(`Enterprise package files must include ${required}`);
  }

  const publicBuild = JSON.stringify(rootPkg.build || {});
  if (/enterprise/i.test(publicBuild)) errors.push('Public electron-builder config must not include enterprise artifacts');

  for (const relativeRoot of runtimeRoots) {
    const dir = path.join(root, relativeRoot);
    if (!fs.existsSync(dir)) continue;
    for (const file of walk(dir)) {
      const content = fs.readFileSync(file, 'utf8');
      for (const pattern of forbiddenPatterns) {
        if (pattern.test(content)) {
          errors.push(`Core runtime references enterprise: ${path.relative(root, file)}`);
          break;
        }
      }
    }
  }

  if (errors.length) {
    throw new Error(`License boundary verification failed:\n- ${errors.join('\n- ')}`);
  }

  return {
    ok: true,
    coreLicense: 'MIT',
    enterpriseLicense: 'commercial',
    version: rootPkg.version,
    checkedRuntimeRoots: runtimeRoots,
  };
}

if (require.main === module) {
  const result = verify();
  console.log(`License boundary verified: core=${result.coreLicense}, enterprise=${result.enterpriseLicense}, version=${result.version}`);
}

module.exports = { verify };
