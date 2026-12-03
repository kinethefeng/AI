const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const defaultSource = path.join(repoRoot, '）guada-python-bricks');
const defaultDest = path.join(repoRoot, 'plugins', 'python-bricks', 'python');
const manifestName = 'runtime-manifest.json';
const ignoredDirs = new Set(['__pycache__', '.pytest_cache', '.mypy_cache', 'data']);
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
    } else if (entry.isFile() && !ignoredFile.test(entry.name)) {
      files.push(rel);
    }
  }
  return files.sort((a, b) => a.localeCompare(b));
}

function buildPythonBricks(options = {}) {
  const sourceDir = path.resolve(options.sourceDir || process.env.GUADA_PYTHON_BRICKS_SOURCE || defaultSource);
  const destDir = path.resolve(options.destDir || process.env.GUADA_PYTHON_BRICKS_DEST || defaultDest);
  const version = String(options.version || process.env.GUADA_PYTHON_BRICKS_VERSION || '1.0.0');
  const generatedAt = options.generatedAt || new Date().toISOString();
  const runner = path.join(sourceDir, 'runner.py');
  if (!fs.existsSync(runner)) throw new Error(`Python 积木源目录缺少 runner.py：${sourceDir}`);

  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  fs.cpSync(sourceDir, destDir, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(sourceDir, src);
      if (!rel) return true;
      const first = rel.split(path.sep)[0];
      if (ignoredDirs.has(first)) return false;
      return !ignoredFile.test(src);
    },
  });

  const files = listFiles(destDir).map((rel) => {
    const file = path.join(destDir, rel);
    return {
      path: rel.split(path.sep).join('/'),
      bytes: fs.statSync(file).size,
      sha256: sha256(file),
    };
  });
  const manifest = {
    schemaVersion: 1,
    packageId: 'guada-python-bricks-runtime',
    version,
    generatedAt,
    files,
  };
  fs.writeFileSync(path.join(destDir, manifestName), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { sourceDir, destDir, manifest };
}

function verifyPythonBricks(options = {}) {
  const destDir = path.resolve(options.destDir || process.env.GUADA_PYTHON_BRICKS_DEST || defaultDest);
  const expectedVersion = options.version ? String(options.version) : undefined;
  const manifestPath = path.join(destDir, manifestName);
  if (!fs.existsSync(manifestPath)) throw new Error(`Python 积木运行副本缺少 ${manifestName}：${destDir}`);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.schemaVersion !== 1 || manifest.packageId !== 'guada-python-bricks-runtime') {
    throw new Error('Python 积木运行清单格式不受支持');
  }
  if (expectedVersion && manifest.version !== expectedVersion) {
    throw new Error(`Python 积木版本不一致：期望 ${expectedVersion}，实际 ${manifest.version}`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('Python 积木运行清单没有文件记录');
  }
  for (const item of manifest.files) {
    const rel = String(item.path || '');
    const file = path.resolve(destDir, rel);
    const relative = path.relative(destDir, file);
    if (!rel || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new Error(`Python 积木清单包含越界路径：${rel}`);
    }
    if (!fs.existsSync(file)) throw new Error(`Python 积木运行副本缺文件：${rel}`);
    const actual = sha256(file);
    if (actual !== item.sha256) {
      throw new Error(`Python 积木文件哈希不一致：${rel}`);
    }
  }
  return manifest;
}

if (require.main === module) {
  try {
    if (process.argv.includes('--check')) {
      const manifest = verifyPythonBricks();
      console.log(`Python bricks runtime verified: v${manifest.version}, ${manifest.files.length} files`);
    } else {
      const result = buildPythonBricks();
      console.log(`Python bricks runtime built: v${result.manifest.version}, ${result.manifest.files.length} files -> ${result.destDir}`);
    }
  } catch (error) {
    console.error(`Python bricks build failed: ${error.message}`);
    process.exit(1);
  }
}

module.exports = { buildPythonBricks, verifyPythonBricks, manifestName };
