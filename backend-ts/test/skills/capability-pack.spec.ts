/// <reference types="jest" />

import { afterAll, beforeAll, describe, expect, it } from "@jest/globals";
import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { SkillLoaderService } from "../../src/modules/skills/core/skill-loader.service";
import {
  assertCapabilityPermissions,
  verifyCapabilityPack,
} from "../../src/modules/skills/core/capability-pack.util";

let tmpDir: string;
let loader: SkillLoaderService;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "capability-pack-test-"));
  loader = new SkillLoaderService();
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function capability(id: string) {
  return {
    id,
    version: "1.0.0",
    scenarios: ["读取授权文件"],
    prerequisites: ["工作区已授权"],
    permissions: ["read_file"],
    failure_semantics: ["失败时提交 partial"],
    golden_examples: [{
      input: "读取 src/index.ts",
      expected_tools: ["read_file"],
      expected_status: "completed",
    }],
  };
}

function writePack(name: string): string {
  const packDir = path.join(tmpDir, name);
  fs.mkdirSync(packDir, { recursive: true });
  const content = [
    "---",
    `name: ${name}`,
    "description: Demo capability pack for loader validation",
    "version: 1.0.0",
    `capability: ${JSON.stringify(capability(name))}`,
    "---",
    "",
    "Demo capability instructions.",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(packDir, "SKILL.md"), content);
  writeManifest(packDir);
  return packDir;
}

function writeManifest(packDir: string, version = "1.0.0"): void {
  const file = path.join(packDir, "SKILL.md");
  const content = fs.readFileSync(file, "utf8");
  const manifest = {
    schemaVersion: 1,
    packageId: path.basename(packDir),
    version,
    files: [{
      path: "SKILL.md",
      bytes: Buffer.byteLength(content),
      sha256: createHash("sha256").update(content).digest("hex"),
    }],
  };
  fs.writeFileSync(path.join(packDir, "capability-pack.json"), JSON.stringify(manifest, null, 2));
}

describe("capability packs", () => {
  it("加载器接受完整能力包并保留元数据", async () => {
    const packDir = writePack("demo-capability");
    const skill = await loader.loadManifest(packDir, "system", tmpDir);
    expect(skill.manifest.capability?.id).toBe("demo-capability");
    expect(skill.manifest.capability?.permissions).toEqual(["read_file"]);
  });

  it("缺少能力包清单时拒绝加载", async () => {
    const packDir = writePack("missing-manifest");
    fs.rmSync(path.join(packDir, "capability-pack.json"));
    await expect(loader.loadManifest(packDir, "system", tmpDir)).rejects.toThrow(/manifest missing or unreadable/);
  });

  it("文件哈希被篡改时拒绝加载", async () => {
    const packDir = writePack("tampered-pack");
    fs.appendFileSync(path.join(packDir, "SKILL.md"), "tampered");
    await expect(loader.loadManifest(packDir, "system", tmpDir)).rejects.toThrow(/size mismatch|hash mismatch/);
  });

  it("清单版本不匹配时拒绝加载", async () => {
    const packDir = writePack("version-mismatch");
    writeManifest(packDir, "2.0.0");
    await expect(loader.loadManifest(packDir, "system", tmpDir)).rejects.toThrow(/version mismatch/);
  });

  it("权限核对拒绝缺失工具并允许完整工具集", async () => {
    const required = ["read_file", "search_files"];
    expect(() => assertCapabilityPermissions(required, ["read_file"])).toThrow(/search_files/);
    expect(() => assertCapabilityPermissions(required, ["read_file", "search_files", "finish_execution"])).not.toThrow();
  });

  it("三个内置 Qwen 能力包均通过运行时完整性校验", async () => {
    for (const id of ["qwen-file-read", "qwen-file-write", "qwen-safe-finish"]) {
      const packDir = path.resolve(process.cwd(), "bundled-skills", id);
      const manifest = await verifyCapabilityPack(packDir, { id, version: "1.0.0" });
      expect(manifest.files.length).toBeGreaterThan(0);
      const extracted = await loader.extractSkill(packDir);
      expect(extracted.manifest.capability?.id).toBe(id);
    }
  });
});
