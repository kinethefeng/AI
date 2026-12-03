/**
 * 从品牌 SVG 源文件生成全套应用图标。
 *
 * 唯一事实源：build-resources/brand/building-blocks-logo.svg
 * 输出：
 *   - build-resources/icon.ico / 根目录 icon.ico（Windows，多尺寸）
 *   - build-resources/icon.icns（macOS，多尺寸）
 *   - build-resources/icon.png（Linux / 通用大图）
 *   - build-resources/menubar-iconTemplate.png / @2x.png（macOS 菜单栏单色模板）
 *   - frontend/public/images/guada_logo.png / logo.png / guada_logo_small.png
 *   - frontend/public/favicon.ico
 *
 * 依赖：backend-ts/node_modules/sharp + Python Pillow
 * 用法：node scripts/generate-brand-icons.js
 */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const SHARP = require(path.join(ROOT, "backend-ts/node_modules/sharp"));
const SRC = path.join(ROOT, "build-resources/brand/building-blocks-logo.svg");
const BRAND = path.join(ROOT, "build-resources/brand");

const PNG_SIZES = [16, 24, 32, 48, 64, 128, 256, 512];
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
const ICNS_SIZES = [16, 32, 64, 128, 256, 512];

const OUT = {
  icoWin: path.join(ROOT, "build-resources/icon.ico"),
  icoRoot: path.join(ROOT, "icon.ico"),
  icns: path.join(ROOT, "build-resources/icon.icns"),
  pngLinux: path.join(ROOT, "build-resources/icon.png"),
  menu16: path.join(ROOT, "build-resources/menubar-iconTemplate.png"),
  menu32: path.join(ROOT, "build-resources/menubar-iconTemplate@2x.png"),
  webLogo: path.join(ROOT, "frontend/public/images/guada_logo.png"),
  webLogo2: path.join(ROOT, "frontend/public/images/logo.png"),
  webLogoSmall: path.join(ROOT, "frontend/public/images/guada_logo_small.png"),
  webFavicon: path.join(ROOT, "frontend/public/favicon.ico"),
  srcWordmark: path.join(ROOT, "frontend/src/assets/guada.png"),
};

async function main() {
  if (!fs.existsSync(SRC)) throw new Error(`Missing source: ${SRC}`);
  fs.mkdirSync(BRAND, { recursive: true });

  // 1. 渲染多尺寸 PNG 到临时目录
  const tmp = path.join(BRAND, ".tmp-icons");
  fs.mkdirSync(tmp, { recursive: true });
  for (const size of PNG_SIZES) {
    await SHARP(SRC).resize(size, size).png().toFile(path.join(tmp, `${size}.png`));
  }
  // 主图：512 PNG（Linux / About）
  await SHARP(SRC).resize(512, 512).png().toFile(OUT.pngLinux);
  // Web Logo：大图 512 / 小图 64
  await SHARP(SRC).resize(512, 512).png().toFile(OUT.webLogo);
  await SHARP(SRC).resize(512, 512).png().toFile(OUT.webLogo2);
  await SHARP(SRC).resize(64, 64).png().toFile(OUT.webLogoSmall);
  // src/assets 字标位（保持文件名兼容，内容为新图标）
  await SHARP(SRC).resize(512, 512).png().toFile(OUT.srcWordmark);

  // 2. 菜单栏单色模板：把 SVG 转为纯黑剪影（macOS 按模板规则自动反色）
  const templateSvg = fs
    .readFileSync(SRC, "utf8")
    .replace(/<defs>[\s\S]*?<\/defs>/, "")
    .replace(/fill="url\(#plate\)"/g, 'fill="#000000"')
    .replace(/stroke="url\(#edge\)"/g, 'stroke="#000000"')
    .replace(/stroke="#[0-9a-fA-F]{6}"/g, 'stroke="#000000"')
    .replace(/fill="#[0-9a-fA-F]{6}"/g, 'fill="#000000"');
  const templatePath = path.join(tmp, "template.svg");
  fs.writeFileSync(templatePath, templateSvg);
  await SHARP(Buffer.from(templateSvg)).resize(16, 16).png().toFile(OUT.menu16);
  await SHARP(Buffer.from(templateSvg)).resize(32, 32).png().toFile(OUT.menu32);

  // 3. 用 Pillow 打包 ICO / ICNS
  const py = `
import os, sys
from PIL import Image
tmp = sys.argv[1]
def ico(out, sizes):
    # Pillow 的 ICO 编码：用最大源图 + sizes 列表自动缩放生成多尺寸
    master = Image.open(os.path.join(tmp, f"{max(sizes)}.png")).convert("RGBA")
    master.save(out, format="ICO", sizes=[(s, s) for s in sizes])
def icns(out, sizes):
    imgs = [Image.open(os.path.join(tmp, f"{s}.png")).convert("RGBA") for s in sizes]
    imgs[0].save(out, format="ICNS", sizes=[(i.width, i.height) for i in imgs], append_images=imgs[1:])
ico(sys.argv[2], ${JSON.stringify(ICO_SIZES)})
ico(sys.argv[3], ${JSON.stringify(ICO_SIZES)})
ico(sys.argv[4], ${JSON.stringify([16, 32, 48])})
icns(sys.argv[5], ${JSON.stringify(ICNS_SIZES)})
`;
  const pyFile = path.join(tmp, "pack.py");
  fs.writeFileSync(pyFile, py);
  execFileSync("python", [pyFile, tmp, OUT.icoWin, OUT.icoRoot, OUT.webFavicon, OUT.icns], {
    stdio: "inherit",
  });

  // 4. 清理临时目录
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log("Brand icons generated from", SRC);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
