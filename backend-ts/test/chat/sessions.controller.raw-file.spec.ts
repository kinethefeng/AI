import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import * as fs from 'fs';
import * as path from 'path';
import { SessionsController } from '../../src/modules/chat/sessions.controller';

function buildController(root: string, session: unknown = { id: 's1' }) {
  const sessionService = {
    getSessionById: jest.fn(async () => session),
  };
  const workspaceService = {
    resolveSessionWorkspaceDir: jest.fn(async () => root),
    resolveFilePath: jest.fn((filePath: string, workspaceDir: string) =>
      path.isAbsolute(filePath) ? path.normalize(filePath) : path.resolve(workspaceDir, filePath),
    ),
  };
  const controller = new SessionsController(
    sessionService as any,
    workspaceService as any,
    {} as any,
    {} as any,
    {} as any,
  );
  return { controller, sessionService };
}

function buildResponse() {
  const headers: Record<string, string | number> = {};
  const response = {
    setHeader: jest.fn((name: string, value: string | number) => {
      headers[name] = value;
      return response;
    }),
    sendFile: jest.fn((_filePath: string, _options: unknown, callback: (error: null) => void) => callback(null)),
    status: jest.fn(),
    json: jest.fn(),
  };
  response.status.mockReturnValue(response);
  return { response, headers };
}

describe('SessionsController - workspace raw-file data artifacts', () => {
  let root: string;

  beforeAll(() => {
    const tempBase = path.resolve(process.cwd(), 'temp');
    fs.mkdirSync(tempBase, { recursive: true });
    root = fs.mkdtempSync(path.join(tempBase, 'raw-file-artifacts-'));
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('下载响应携带安全的中文文件名，并发送工作区内的真实文件', async () => {
    const filePath = path.join(root, '清洗 结果.xlsx');
    fs.writeFileSync(filePath, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const { controller } = buildController(root);
    const { response, headers } = buildResponse();

    await controller.getWorkspaceRawFile('s1', '清洗 结果.xlsx', '1', response as any);

    expect(headers['Content-Type']).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(headers['Content-Disposition']).toContain("filename*=UTF-8''");
    expect(headers['Content-Disposition']).toContain(
      encodeURIComponent('清洗 结果.xlsx'),
    );
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(response.sendFile).toHaveBeenCalledWith(filePath, { dotfiles: 'allow' }, expect.any(Function));
  });

  it('CSV 清洗产物可使用 200MB 数据文件上限，不再被普通二进制 10MB 上限拦截', async () => {
    const filePath = path.join(root, 'large.csv');
    fs.writeFileSync(filePath, 'name,value\n');
    fs.truncateSync(filePath, 15 * 1024 * 1024);
    const { controller } = buildController(root);
    const { response } = buildResponse();

    await expect(
      controller.getWorkspaceRawFile('s1', 'large.csv', undefined, response as any),
    ).resolves.toBeUndefined();
    expect(response.sendFile).toHaveBeenCalled();
  });

  it('超过 200MB 的数据产物仍返回 413', async () => {
    const filePath = path.join(root, 'oversized.xlsx');
    fs.writeFileSync(filePath, Buffer.from([0x50, 0x4b]));
    fs.truncateSync(filePath, 201 * 1024 * 1024);
    const { controller } = buildController(root);
    const { response } = buildResponse();

    await expect(
      controller.getWorkspaceRawFile('s1', 'oversized.xlsx', '1', response as any),
    ).rejects.toMatchObject({ status: 413 });
    expect(response.sendFile).not.toHaveBeenCalled();
  });

  it('目录穿越返回 403，不读取工作区外文件', async () => {
    const { controller } = buildController(root);
    const { response } = buildResponse();

    await expect(
      controller.getWorkspaceRawFile('s1', '../outside.csv', undefined, response as any),
    ).rejects.toMatchObject({ status: 403 });
    expect(response.sendFile).not.toHaveBeenCalled();
  });

  it('文件不存在返回 404，会话无权访问时不泄露文件状态', async () => {
    const { controller } = buildController(root);
    const missingResponse = buildResponse();
    await expect(
      controller.getWorkspaceRawFile('s1', 'missing.csv', undefined, missingResponse.response as any),
    ).rejects.toMatchObject({ status: 404 });

    const unauthorized = buildController(root, null);
    const unauthorizedResponse = buildResponse();
    await expect(
      unauthorized.controller.getWorkspaceRawFile('other', 'large.csv', undefined, unauthorizedResponse.response as any),
    ).rejects.toMatchObject({ status: 404 });
    expect(unauthorizedResponse.response.sendFile).not.toHaveBeenCalled();
  });

  it('目录不能作为文件下载', async () => {
    fs.mkdirSync(path.join(root, 'folder.csv'), { recursive: true });
    const { controller } = buildController(root);
    const { response } = buildResponse();

    await expect(
      controller.getWorkspaceRawFile('s1', 'folder.csv', '1', response as any),
    ).rejects.toMatchObject({ status: 400 });
    expect(response.sendFile).not.toHaveBeenCalled();
  });
});
