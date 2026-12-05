// Copyright (c) 2026 Building Blocks (kinethefeng). All rights reserved.
import { Injectable, Logger } from "@nestjs/common";
import * as fs from "fs";
import * as path from "path";

/**
 * 标准 PII 脱敏：在本地清洗产物上做占位替换，映射表留本地。
 * 支持：姓名、电话、邮箱、身份证、地址、银行卡。
 * 可逆：映射表保存到 <outputDir>/pii_mapping.json，占位符可在本地还原。
 */

interface PiiRule {
  kind: string;
  pattern: RegExp;
  label: string;
}

const PII_RULES: PiiRule[] = [
  { kind: "ID_CARD", label: "身份证", pattern: /\b\d{17}[\dXx]\b/g },
  { kind: "BANK_CARD", label: "银行卡", pattern: /\b\d{16,19}\b/g },
  { kind: "PHONE", label: "电话", pattern: /\b1[3-9]\d{9}\b/g },
  { kind: "EMAIL", label: "邮箱", pattern: /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g },
  { kind: "ADDRESS", label: "地址", pattern: /[\u4e00-\u9fa5]{2,12}(?:省|市|区|县)[\u4e00-\u9fa5\d]{2,40}(?:路|街|巷|号|栋|室|楼)/g },
  { kind: "NAME", label: "姓名", pattern: /(?<=联系人[:：]?|姓名[:：]?|法定代表人[:：]?|负责人[:：]?)[\u4e00-\u9fa5]{2,4}/g },
];

export interface PiiRedactionResult {
  applied: boolean;
  redactedCount: number;
  mappingPath?: string;
}

@Injectable()
export class PiiRedactionService {
  private readonly logger = new Logger(PiiRedactionService.name);

  /**
   * 对文本做 PII 脱敏，返回脱敏文本与映射表。
   */
  redactText(text: string): { text: string; mapping: Record<string, string>; count: number } {
    const mapping: Record<string, string> = {};
    const counters: Record<string, number> = {};
    let result = text;

    for (const rule of PII_RULES) {
      result = result.replace(rule.pattern, (match) => {
        counters[rule.kind] = (counters[rule.kind] ?? 0) + 1;
        const placeholder = `[${rule.label}_${counters[rule.kind]}]`;
        mapping[placeholder] = match;
        return placeholder;
      });
    }

    return { text: result, mapping, count: Object.keys(mapping).length };
  }

  /**
   * 对 DOCX 清洗产物做脱敏（替换 word/document.xml 的文本节点）。
   * 需要 adm-zip 或 jszip；此处用轻量 XML 正则替换，仅处理 <w:t> 节点文本。
   */
  async redactDocx(filePath: string): Promise<PiiRedactionResult> {
    try {
      // 使用项目已有依赖 adm-zip
      const AdmZip = require("adm-zip");
      const zip = new AdmZip(filePath);
      let docXml = zip.readAsText("word/document.xml");

      const { mapping, count } = this.redactText(docXml);
      if (count === 0) return { applied: false, redactedCount: 0 };

      const reverse: Record<string, string> = {};
      for (const [placeholder, original] of Object.entries(mapping)) {
        reverse[original] = placeholder;
      }
      for (const [original, placeholder] of Object.entries(reverse)) {
        docXml = docXml.split(original).join(placeholder);
      }

      zip.updateFile("word/document.xml", Buffer.from(docXml, "utf-8"));
      zip.writeZip(filePath);

      // 保存映射表
      const mappingPath = path.join(path.dirname(filePath), "pii_mapping.json");
      await fs.promises.writeFile(mappingPath, JSON.stringify(mapping, null, 2), "utf-8");
      this.logger.log(`[PII] 脱敏 ${count} 处，映射表: ${mappingPath}`);
      return { applied: true, redactedCount: count, mappingPath };
    } catch (error: any) {
      this.logger.warn(`[PII] DOCX 脱敏失败: ${error?.message ?? error}`);
      return { applied: false, redactedCount: 0 };
    }
  }

  /** 对文本类产物（CSV/TSV）做脱敏 */
  async redactTextFile(filePath: string): Promise<PiiRedactionResult> {
    try {
      const text = await fs.promises.readFile(filePath, "utf-8");
      const { text: redacted, mapping, count } = this.redactText(text);
      if (count === 0) return { applied: false, redactedCount: 0 };
      await fs.promises.writeFile(filePath, redacted, "utf-8");
      const mappingPath = path.join(path.dirname(filePath), "pii_mapping.json");
      await fs.promises.writeFile(mappingPath, JSON.stringify(mapping, null, 2), "utf-8");
      this.logger.log(`[PII] 文本脱敏 ${count} 处，映射表: ${mappingPath}`);
      return { applied: true, redactedCount: count, mappingPath };
    } catch (error: any) {
      this.logger.warn(`[PII] 文本脱敏失败: ${error?.message ?? error}`);
      return { applied: false, redactedCount: 0 };
    }
  }
}
