const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildPythonBricks, verifyPythonBricks, manifestName } = require('./build-python-bricks');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'guada-python-bricks-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'source');
  const destDir = path.join(root, 'dest');
  fs.mkdirSync(path.join(sourceDir, 'data'), { recursive: true });
  fs.mkdirSync(path.join(sourceDir, '__pycache__'), { recursive: true });
  fs.writeFileSync(path.join(sourceDir, 'runner.py'), 'print("runner")\n');
  fs.writeFileSync(path.join(sourceDir, 'brick_registry.py'), 'TOOLS = []\n');
  fs.writeFileSync(path.join(sourceDir, 'requirements.txt'), '# optional\n');
  fs.writeFileSync(path.join(sourceDir, 'data', 'runtime.json'), '{"mutable":true}\n');
  fs.writeFileSync(path.join(sourceDir, '__pycache__', 'runner.pyc'), 'cache');
  return { root, sourceDir, destDir };
}

test('构建生成不可变运行副本和逐文件哈希', (t) => {
  const { sourceDir, destDir } = fixture(t);
  const result = buildPythonBricks({ sourceDir, destDir, version: '2.3.4', generatedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(result.manifest.version, '2.3.4');
  assert.ok(result.manifest.files.some((file) => file.path === 'runner.py'));
  assert.ok(result.manifest.files.every((file) => !file.path.startsWith('data/')));
  assert.equal(fs.existsSync(path.join(destDir, '__pycache__')), false);
  assert.equal(fs.existsSync(path.join(destDir, 'data')), false);
  assert.equal(verifyPythonBricks({ destDir, version: '2.3.4' }).files.length, result.manifest.files.length);
});

test('运行副本被篡改时哈希校验失败', (t) => {
  const { sourceDir, destDir } = fixture(t);
  buildPythonBricks({ sourceDir, destDir, version: '1.0.0' });
  fs.appendFileSync(path.join(destDir, 'runner.py'), '# tampered\n');
  assert.throws(() => verifyPythonBricks({ destDir }), /哈希不一致/);
});

test('缺少运行清单时校验失败', (t) => {
  const { sourceDir, destDir } = fixture(t);
  buildPythonBricks({ sourceDir, destDir, version: '1.0.0' });
  fs.unlinkSync(path.join(destDir, manifestName));
  assert.throws(() => verifyPythonBricks({ destDir }), /缺少 runtime-manifest\.json/);
});

test('数据特征工具只返回 CSV/XLSX 聚合结果，不回传原始行', (t) => {
  const { root } = fixture(t);
  const sourceDir = path.resolve(__dirname, '..', '）guada-python-bricks');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const script = String.raw`
import asyncio
import json
import pathlib
import sys
import zipfile

sys.path.insert(0, sys.argv[1])
import config
import data_profile
import security

workspace = pathlib.Path(sys.argv[2])
config.ALLOW_ANY_PATH = False
config.WRITE_ONLY_IN_WORKSPACE = True
config.ALLOWED_DIRS.clear()
security.WORKSPACES.clear()
security.set_workspace(workspace)
data_profile._read_with_pandas = lambda *args, **kwargs: None

csv_text = """日期,品类,销售额,订单数,备注
2026-10-01,A,100,1,"RAW_ROW_NEEDLE
second line"
2026-10-01,B,200,2,normal
2026-10-02,A,300,3,normal
2026-10-02,B,400,4,normal
"""
(workspace / "sales.csv").write_text(csv_text, encoding="utf-8")

sheet_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>日期</t></is></c><c r="B1" t="inlineStr"><is><t>品类</t></is></c><c r="C1" t="inlineStr"><is><t>销售额</t></is></c><c r="D1" t="inlineStr"><is><t>订单数</t></is></c><c r="E1" t="inlineStr"><is><t>备注</t></is></c></row>
    <row r="2"><c r="A2" t="inlineStr"><is><t>2026-10-01</t></is></c><c r="B2" t="inlineStr"><is><t>A</t></is></c><c r="C2"><v>100</v></c><c r="D2"><v>1</v></c><c r="E2" t="inlineStr"><is><t>RAW_XLSX_ROW_NEEDLE</t></is></c></row>
    <row r="3"><c r="A3" t="inlineStr"><is><t>2026-10-01</t></is></c><c r="B3" t="inlineStr"><is><t>B</t></is></c><c r="C3"><v>200</v></c><c r="D3"><v>2</v></c><c r="E3" t="inlineStr"><is><t>normal</t></is></c></row>
    <row r="4"><c r="A4" t="inlineStr"><is><t>2026-10-02</t></is></c><c r="B4" t="inlineStr"><is><t>A</t></is></c><c r="C4"><v>300</v></c><c r="D4"><v>3</v></c><c r="E4" t="inlineStr"><is><t>normal</t></is></c></row>
    <row r="5"><c r="A5" t="inlineStr"><is><t>2026-10-02</t></is></c><c r="B5" t="inlineStr"><is><t>B</t></is></c><c r="C5"><v>400</v></c><c r="D5"><v>4</v></c><c r="E5" t="inlineStr"><is><t>normal</t></is></c></row>
  </sheetData>
</worksheet>
"""
workbook_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="销售" sheetId="1" r:id="rId1"/></sheets></workbook>
"""
rels_xml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>
"""
with zipfile.ZipFile(workspace / "sales.xlsx", "w", zipfile.ZIP_DEFLATED) as archive:
    archive.writestr("xl/workbook.xml", workbook_xml)
    archive.writestr("xl/_rels/workbook.xml.rels", rels_xml)
    archive.writestr("xl/worksheets/sheet1.xml", sheet_xml)

async def main():
    csv_result = await data_profile.run(
        "sales.csv",
        metrics=["总流水=sum:销售额", "订单数=count:订单数"],
        group_by=["品类"],
        filters=[{"column": "品类", "op": "eq", "value": "A"}],
        top_k=5,
    )
    assert set(csv_result) == {"schemaVersion", "source", "features", "quality", "truncated"}
    assert csv_result["source"]["rows"] == 2
    assert csv_result["source"]["profiledRows"] == 4
    assert csv_result["features"]["总流水"] == 400
    assert csv_result["features"]["订单数"] == 2
    assert csv_result["features"]["Top5品类"] == [{"品类": "A", "总流水": 400, "订单数": 2}]
    csv_json = json.dumps(csv_result, ensure_ascii=False)
    assert "RAW_ROW_NEEDLE" not in csv_json
    assert "second line" not in csv_json
    assert "rows" not in csv_result["features"]

    xlsx_result = await data_profile.run(
        "sales.xlsx",
        sheet="销售",
        metrics=["总流水=sum:销售额", "最高销售额=max:销售额"],
        group_by=["日期"],
        top_k=1,
    )
    assert xlsx_result["source"]["sheet"] == "销售"
    assert xlsx_result["source"]["rows"] == 4
    assert xlsx_result["features"]["总流水"] == 1000
    assert xlsx_result["features"]["最高销售额"] == 400
    assert xlsx_result["features"]["Top1日期"][0]["日期"] == "2026-10-02"
    xlsx_json = json.dumps(xlsx_result, ensure_ascii=False)
    assert "RAW_XLSX_ROW_NEEDLE" not in xlsx_json
    assert "rows" not in xlsx_result["features"]

    truncated = await data_profile.run("sales.csv", metrics=["count:*"], max_rows=2)
    assert truncated["truncated"] is True
    assert truncated["source"]["profiledRows"] == 2
    print("data-profile-ok")

asyncio.run(main())
`;
  const result = spawnSync(process.env.PYTHON || 'python', ['-c', script, sourceDir, workspace], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    timeout: 30_000,
  });
  assert.equal(result.status, 0, `${result.stdout || ''}\n${result.stderr || ''}`);
  assert.match(result.stdout, /data-profile-ok/);
});

test('数据准备积木清洗四种格式并隔离默认云端投影', (t) => {
  const { root } = fixture(t);
  const sourceDir = path.resolve(__dirname, '..', '）guada-python-bricks');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const script = String.raw`
import asyncio
import csv
import hashlib
import json
import pathlib
import sys
import zipfile
from xml.sax.saxutils import escape

sys.path.insert(0, sys.argv[1])
import config
import data_prepare
import data_profile
import security

workspace = pathlib.Path(sys.argv[2])
config.ALLOW_ANY_PATH = False
config.WRITE_ONLY_IN_WORKSPACE = True
config.ALLOWED_DIRS.clear()
security.WORKSPACES.clear()
security.set_workspace(workspace)
data_profile._read_with_pandas = lambda *args, **kwargs: None

def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()

def assert_sample_cap(sample, max_chars=500):
    assert isinstance(sample, list)
    assert all(isinstance(item, str) for item in sample)
    assert all(len(item) <= 50 for item in sample), sample
    assert len(json.dumps(sample, ensure_ascii=False)) <= max_chars, sample

def write_docx(path):
    document = '''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t></w:t></w:r></w:p>
<w:p><w:r><w:t>  Title  </w:t></w:r></w:p>
<w:p><w:r><w:t>Title</w:t></w:r></w:p>
<w:p><w:r><w:t>RAW_DOCX_ROW_NEEDLE</w:t></w:r></w:p>
<w:tbl>
<w:tr><w:tc><w:p><w:r><w:t> 项目 </w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t> 数量 </w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t> A </w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t> 1 </w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t></w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t></w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>1</w:t></w:r></w:p></w:tc></w:tr>
</w:tbl>
</w:body></w:document>'''
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("word/document.xml", document)

async def main():
    csv_rows = [
        ["2026/10/01", " A ", "100", " first "],
        ["", "", "", ""],
        ["2026-10-01", "A", "100", "first"],
    ]
    for index in range(3, 26):
        csv_rows.append([
            "2026-10-02",
            "B",
            str(index * 10),
            "RAW_CSV_ROW_NEEDLE" if index == 25 else "ok",
        ])
    with (workspace / "sales.csv").open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow([" 日期 ", " 品类 ", "销售额", "备注"])
        writer.writerows(csv_rows)

    csv_result = await data_prepare.run(
        "sales.csv",
        cleaning={"drop_duplicate_rows": True},
        sample_rows=2,
    )
    envelope = csv_result["toolResult"]
    meta = envelope["meta"]
    cloud = json.loads(envelope["cloudContent"])
    assert meta["card"] == "data-prepare"
    assert meta["cloudShare"] == "summary"
    assert meta["source"]["rowsBefore"] == 26
    assert meta["source"]["rowsAfter"] == 24
    assert meta["cleaning"]["dropped"]["droppedEmptyRows"] == 1
    assert meta["cleaning"]["dropped"]["droppedDuplicateRows"] == 1
    assert cloud["mode"] == "summary"
    assert len(cloud["sample"]) == 2
    assert_sample_cap(cloud["sample"])
    assert cloud["sampleTruncated"] is True
    assert any(item.endswith("[...已截断]") for item in cloud["sample"])
    assert "RAW_CSV_ROW_NEEDLE" not in envelope["cloudContent"]
    assert cloud["schema"][0]["name"] == "日期"
    assert "2026-10-01" in cloud["sample"][0], cloud["sample"][0]

    artifacts = meta["artifacts"]
    assert len(artifacts) == 2
    for artifact in artifacts:
        physical = workspace / artifact["path"]
        assert physical.exists()
        assert artifact["path"].startswith("data-prepared/")
        assert artifact["bytes"] == physical.stat().st_size
        assert artifact["sha256"] == sha256(physical)
    with (workspace / artifacts[0]["path"]).open("r", encoding="utf-8-sig", newline="") as handle:
        cleaned = list(csv.reader(handle))
    assert cleaned[0] == ["日期", "品类", "销售额", "备注"]
    assert len(cleaned) == 25
    assert cleaned[1] == ["2026-10-01", "A", "100", "first"]

    small_path = workspace / "small.csv"
    small_path.write_text("name,value\nAlice,1\nBob,2\n", encoding="utf-8")
    full = await data_prepare.run("small.csv", share_full=True)
    full_envelope = full["toolResult"]
    full_cloud = json.loads(full_envelope["cloudContent"])
    assert full_envelope["meta"]["cloudShare"] == "full"
    assert full_cloud["mode"] == "full"
    assert len(full_cloud["rows"]) == 2

    (workspace / "large.csv").write_text("value\n" + "x" * 120001 + "\n", encoding="utf-8")
    refused = await data_prepare.run("large.csv", share_full=True, sample_rows=1)
    refused_envelope = refused["toolResult"]
    refused_cloud = json.loads(refused_envelope["cloudContent"])
    assert refused_envelope["meta"]["cloudShare"] == "summary"
    assert refused_cloud["mode"] == "summary"
    assert refused_cloud["sampleTruncated"] is True
    assert_sample_cap(refused_cloud["sample"])
    assert "120,000" in refused_envelope["meta"]["fullShareRefusedReason"]
    refused_artifact = refused_envelope["meta"]["artifacts"][0]
    with (workspace / refused_artifact["path"]).open("r", encoding="utf-8-sig", newline="") as handle:
        refused_rows = list(csv.reader(handle))
    assert refused_rows[1][0] == "x" * 120001

    with (workspace / "many.csv").open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(["value"])
        writer.writerows([[f"row-{index:02d}-" + "x" * 30] for index in range(30)])
    many = await data_prepare.run("many.csv", sample_rows=50)
    many_cloud = json.loads(many["toolResult"]["cloudContent"])
    assert_sample_cap(many_cloud["sample"])
    assert len(many_cloud["sample"]) < 30
    assert many_cloud["sample"][-1] == "[...已截断]"
    assert many_cloud["sampleTruncated"] is True
    many_artifact = many["toolResult"]["meta"]["artifacts"][0]
    with (workspace / many_artifact["path"]).open("r", encoding="utf-8-sig", newline="") as handle:
        many_rows = list(csv.reader(handle))
    assert len(many_rows) == 31
    assert many_rows[-1][0].endswith("x" * 30)

    (workspace / "spaces.csv").write_text(" Name , Value \n  Alice  , 1 \n", encoding="utf-8")
    spaces = await data_prepare.run(
        "spaces.csv",
        cleaning={"trim_strings": False, "normalize_headers": False, "drop_empty_rows": False},
    )
    spaces_artifact = spaces["toolResult"]["meta"]["artifacts"][0]
    with (workspace / spaces_artifact["path"]).open("r", encoding="utf-8-sig", newline="") as handle:
        spaced_rows = list(csv.reader(handle))
    assert spaced_rows == [[" Name ", " Value "], ["  Alice  ", " 1 "]]

    (workspace / "sales.tsv").write_text("name\tvalue\nA\t1\nB\t2\n", encoding="utf-8")
    tsv = await data_prepare.run("sales.tsv")
    tsv_artifact = tsv["toolResult"]["meta"]["artifacts"][0]
    assert tsv_artifact["path"].endswith("_cleaned.tsv")
    assert tsv_artifact["mediaType"] == "text/tab-separated-values"

    xlsx_rows = [
        {"日期": "2026-10-01", "品类": "A", "销售额": 100, "备注": "first"},
    ]
    for index in range(2, 26):
        xlsx_rows.append({
            "日期": "2026-10-02",
            "品类": "B",
            "销售额": index * 10,
            "备注": "RAW_XLSX_ROW_NEEDLE" if index == 25 else "ok",
        })
    data_prepare._write_xlsx(
        str(workspace / "sales.xlsx"),
        ["日期", "品类", "销售额", "备注"],
        xlsx_rows,
        "销售",
    )
    xlsx = await data_prepare.run("sales.xlsx", sheet="销售", sample_rows=2)
    xlsx_envelope = xlsx["toolResult"]
    xlsx_cloud = json.loads(xlsx_envelope["cloudContent"])
    assert xlsx_envelope["meta"]["source"]["rowsAfter"] == 25
    assert "RAW_XLSX_ROW_NEEDLE" not in xlsx_envelope["cloudContent"]
    xlsx_artifact = xlsx_envelope["meta"]["artifacts"][0]
    xlsx_headers, xlsx_cleaned, xlsx_truncated = data_profile._read_xlsx(
        str(workspace / xlsx_artifact["path"]), None, 100
    )
    assert xlsx_headers == ["日期", "品类", "销售额", "备注"]
    assert len(xlsx_cleaned) == 25
    assert xlsx_truncated is False

    write_docx(workspace / "report.docx")
    docx = await data_prepare.run(
        "report.docx",
        cleaning={"drop_duplicate_rows": True},
        sample_rows=1,
    )
    docx_envelope = docx["toolResult"]
    docx_cloud = json.loads(docx_envelope["cloudContent"])
    assert docx_envelope["meta"]["source"]["paragraphsAfter"] == 2
    assert docx_envelope["meta"]["source"]["tablesAfter"] == 1
    assert docx_cloud["document"]["tableCount"] == 1
    assert docx_cloud["document"]["tables"][0]["totalRows"] == 1
    assert "RAW_DOCX_ROW_NEEDLE" not in docx_envelope["cloudContent"]
    docx_artifact = docx_envelope["meta"]["artifacts"][0]
    docx_blocks = data_prepare._read_docx(str(workspace / docx_artifact["path"]))
    assert sum(1 for block in docx_blocks if block["type"] == "paragraph") == 2
    assert docx_blocks[-1]["rows"][0] == ["项目", "数量"]

    long_paragraph = "DOCX_LONG_PARAGRAPH_" + "p" * 400
    long_header = "H" * 120
    long_cell = "DOCX_LONG_CELL_" + "c" * 400
    long_document = f'''<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>{escape(long_paragraph)}</w:t></w:r></w:p>
<w:tbl>
<w:tr><w:tc><w:p><w:r><w:t>{escape(long_header)}</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>{escape(long_cell)}</w:t></w:r></w:p></w:tc></w:tr>
</w:tbl>
</w:body></w:document>'''
    with zipfile.ZipFile(workspace / "long.docx", "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("word/document.xml", long_document)
    long_docx = await data_prepare.run("long.docx", sample_rows=5)
    long_cloud = json.loads(long_docx["toolResult"]["cloudContent"])["document"]
    assert len(long_cloud["textSample"]) <= 250
    assert all(len(item) <= 50 for item in long_cloud["textSample"].splitlines())
    long_table_rows = [row for table in long_cloud["tables"] for row in table["rows"]]
    assert_sample_cap(long_table_rows, 250)
    assert all(len(column) <= 50 for table in long_cloud["tables"] for column in table["columns"])
    assert long_cloud["sampleTruncated"] is True
    assert "[...已截断]" in long_cloud["textSample"] or any(
        "[...已截断]" in row for row in long_table_rows
    )
    long_artifact = long_docx["toolResult"]["meta"]["artifacts"][0]
    long_blocks = data_prepare._read_docx(str(workspace / long_artifact["path"]))
    assert any(block["type"] == "paragraph" and block["text"] == long_paragraph for block in long_blocks)
    assert any(
        block["type"] == "table" and long_header in block["rows"][0] and long_cell in block["rows"][1]
        for block in long_blocks
    )

    keep_empty = await data_prepare.run(
        "report.docx",
        cleaning={"drop_empty_rows": False, "drop_duplicate_rows": True},
    )
    keep_artifact = keep_empty["toolResult"]["meta"]["artifacts"][0]
    kept_blocks = data_prepare._read_docx(str(workspace / keep_artifact["path"]), False)
    assert any(block["type"] == "paragraph" and block["text"] == "" for block in kept_blocks)
    assert any(
        block["type"] == "table" and any(not any(row) for row in block["rows"])
        for block in kept_blocks
    )

    outside = workspace.parent / "outside.csv"
    outside.write_text("name\nblocked\n", encoding="utf-8")
    try:
        await data_prepare.run("../outside.csv")
    except PermissionError:
        pass
    else:
        raise AssertionError("越界读取未被拒绝")

    truncated = await data_prepare.run("sales.csv", max_rows=2)
    assert truncated["toolResult"]["meta"]["source"]["truncated"] is True
    assert truncated["toolResult"]["meta"]["source"]["rowsAfter"] == 1
    print("data-prepare-ok")

asyncio.run(main())
`;
  const result = spawnSync(process.env.PYTHON || 'python', ['-c', script, sourceDir, workspace], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    timeout: 60_000,
  });
  assert.equal(result.status, 0, `${result.stdout || ''}\n${result.stderr || ''}`);
  assert.match(result.stdout, /data-prepare-ok/);
});

test('文件积木把相对路径解析到会话工作区并拒绝越界写入', (t) => {
  const { root } = fixture(t);
  const sourceDir = path.resolve(__dirname, '..', '）guada-python-bricks');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'app.txt'), 'original\n');
  fs.writeFileSync(path.join(workspace, 'logs', 'error.log'), 'ERROR WORKSPACE_NEEDLE\n');
  const script = String.raw`
import asyncio
import os
import pathlib
import sys

sys.path.insert(0, sys.argv[1])
import config
import security
import file_read
import file_write
import file_replace
import search
import file_copy
import file_delete

workspace = pathlib.Path(sys.argv[2])
config.ALLOW_ANY_PATH = False
config.WRITE_ONLY_IN_WORKSPACE = True
config.ALLOWED_DIRS.clear()
security.WORKSPACES.clear()
security.set_workspace(workspace)

async def main():
    assert await file_read.run("src/app.txt") == "original\n"
    await file_write.run("out/result.txt", "alpha")
    assert await file_read.run("out/result.txt") == "alpha"
    await file_replace.run("out/result.txt", "alpha", "beta")
    assert await file_read.run("out/result.txt") == "beta"
    matches = await search.run("logs", "WORKSPACE_NEEDLE")
    assert len(matches) == 1
    assert pathlib.Path(matches[0]["file"]) == workspace / "logs" / "error.log"
    await file_copy.run("out/result.txt", "out/copied.txt")
    assert await file_read.run("out/copied.txt") == "beta"
    await file_delete.run("out/copied.txt")
    assert not (workspace / "out" / "copied.txt").exists()
    try:
        await file_write.run("../escape.txt", "blocked")
    except PermissionError:
        pass
    else:
        raise AssertionError("越界写入未被拒绝")
    assert not (workspace.parent / "escape.txt").exists()
    print("workspace-paths-ok")

asyncio.run(main())
`;
  const result = spawnSync(process.env.PYTHON || 'python', ['-c', script, sourceDir, workspace], {
    encoding: 'utf8',
    env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    timeout: 30_000,
  });
  assert.equal(result.status, 0, `${result.stdout || ''}\n${result.stderr || ''}`);
  assert.match(result.stdout, /workspace-paths-ok/);
});
