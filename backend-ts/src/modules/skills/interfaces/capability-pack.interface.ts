export interface SkillCapabilityExample {
  input: string;
  expected_tools: string[];
  expected_status: 'completed' | 'partial' | 'failed';
}

/** 技能的能力包元数据：用于分发、权限核对和黄金回归。 */
export interface SkillCapability {
  id: string;
  version: string;
  scenarios: string[];
  prerequisites: string[];
  permissions: string[];
  failure_semantics: string[];
  golden_examples: SkillCapabilityExample[];
}

export interface CapabilityPackFile {
  path: string;
  bytes: number;
  sha256: string;
}

/** 能力包完整性清单；rich metadata 保留在 SKILL.md frontmatter。 */
export interface CapabilityPackManifest {
  schemaVersion: 1;
  packageId: string;
  version: string;
  generatedAt?: string;
  files: CapabilityPackFile[];
}
