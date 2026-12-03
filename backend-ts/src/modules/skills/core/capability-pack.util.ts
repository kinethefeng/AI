import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import type {
  CapabilityPackManifest,
  SkillCapability,
} from '../interfaces/capability-pack.interface';

const MANIFEST_NAME = 'capability-pack.json';
const MAX_MANIFEST_BYTES = 1024 * 1024;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SKILL_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim().length > 0);
}

export function validateSkillCapability(value: unknown): asserts value is SkillCapability {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Skill capability metadata must be an object');
  }
  const capability = value as Record<string, unknown>;
  if (typeof capability.id !== 'string' || !SKILL_ID_RE.test(capability.id)) {
    throw new Error('Skill capability id must use lowercase letters, numbers, and hyphens');
  }
  if (typeof capability.version !== 'string' || !SEMVER_RE.test(capability.version)) {
    throw new Error('Skill capability version must be semantic');
  }
  for (const field of ['scenarios', 'prerequisites', 'permissions', 'failure_semantics'] as const) {
    if (!isStringArray(capability[field])) {
      throw new Error(`Skill capability ${field} must be a non-empty string array`);
    }
  }
  if (!Array.isArray(capability.golden_examples) || capability.golden_examples.length === 0) {
    throw new Error('Skill capability golden_examples must not be empty');
  }
  for (const example of capability.golden_examples) {
    if (!example || typeof example !== 'object' || Array.isArray(example)) {
      throw new Error('Skill capability golden example must be an object');
    }
    const item = example as Record<string, unknown>;
    if (typeof item.input !== 'string' || !item.input.trim()) {
      throw new Error('Skill capability golden example input is required');
    }
    if (!isStringArray(item.expected_tools)) {
      throw new Error('Skill capability golden example expected_tools must be a string array');
    }
    if (!['completed', 'partial', 'failed'].includes(String(item.expected_status))) {
      throw new Error('Skill capability golden example expected_status is invalid');
    }
  }
}

function assertSafeRelativePath(root: string, relativePath: string): string {
  const rel = relativePath.replace(/\\/g, '/');
  if (!rel || rel === MANIFEST_NAME || path.posix.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) {
    throw new Error(`Capability pack contains invalid path: ${relativePath}`);
  }
  const file = path.resolve(root, rel);
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Capability pack contains escaping path: ${relativePath}`);
  }
  return file;
}

async function assertRealPathInside(root: string, file: string, relativePath: string): Promise<void> {
  const realRoot = await fs.realpath(root);
  const realFile = await fs.realpath(file);
  const relative = path.relative(realRoot, realFile);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Capability pack file escapes package through symlink: ${relativePath}`);
  }
}

export async function verifyCapabilityPack(
  skillDir: string,
  expected?: { id: string; version: string },
): Promise<CapabilityPackManifest> {
  const root = path.resolve(skillDir);
  const manifestPath = path.join(root, MANIFEST_NAME);
  let raw: string;
  try {
    const stat = await fs.stat(manifestPath);
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) {
      throw new Error('manifest is not a bounded regular file');
    }
    raw = await fs.readFile(manifestPath, 'utf8');
  } catch (error) {
    throw new Error(`Capability pack manifest missing or unreadable: ${MANIFEST_NAME} (${error instanceof Error ? error.message : String(error)})`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Capability pack manifest is invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Capability pack manifest must be an object');
  }
  const manifest = parsed as Record<string, unknown>;
  if (manifest.schemaVersion !== 1 || typeof manifest.packageId !== 'string' || typeof manifest.version !== 'string') {
    throw new Error('Capability pack manifest format is not supported');
  }
  if (expected && (manifest.packageId !== expected.id || manifest.version !== expected.version)) {
    throw new Error(`Capability pack version mismatch: expected ${expected.id}@${expected.version}, got ${manifest.packageId}@${manifest.version}`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('Capability pack manifest has no file records');
  }

  const seen = new Set<string>();
  for (const entry of manifest.files) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Capability pack file record must be an object');
    }
    const item = entry as Record<string, unknown>;
    const relativePath = typeof item.path === 'string' ? item.path : '';
    const normalized = relativePath.replace(/\\/g, '/');
    if (seen.has(normalized)) throw new Error(`Capability pack contains duplicate path: ${relativePath}`);
    seen.add(normalized);
    const file = assertSafeRelativePath(root, relativePath);
    await assertRealPathInside(root, file, relativePath);
    const stat = await fs.stat(file);
    if (!stat.isFile()) throw new Error(`Capability pack entry is not a file: ${relativePath}`);
    if (typeof item.bytes !== 'number' || stat.size !== item.bytes) {
      throw new Error(`Capability pack file size mismatch: ${relativePath}`);
    }
    const actual = createHash('sha256').update(await fs.readFile(file)).digest('hex');
    if (actual !== item.sha256) {
      throw new Error(`Capability pack file hash mismatch: ${relativePath}`);
    }
  }
  return manifest as unknown as CapabilityPackManifest;
}

export function assertCapabilityPermissions(required: readonly string[], allowed: readonly string[]): void {
  const allowedSet = new Set(allowed);
  const missing = [...new Set(required)].filter((tool) => !allowedSet.has(tool));
  if (missing.length > 0) {
    throw new Error(`Capability permissions are not satisfied: ${missing.join(', ')}`);
  }
}

export { MANIFEST_NAME as CAPABILITY_PACK_MANIFEST_NAME };
