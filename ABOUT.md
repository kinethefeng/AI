# 关于 Building Blocks

## 产品定位

Building Blocks 是一个本地优先的 AI 工作站，提供 Web、Electron 桌面端与 Docker 三种形态。本项目是**独立衍生作品**，不是 GuaDa 官方产品，也不代表上游项目立场。

## 上游来源与 MIT 合规声明

Building Blocks 基于 [GuaDa](https://github.com/donggua-zen/guada) 二次开发。上游项目采用 MIT License，其版权与许可声明在本项目中完整保留，未作任何修改：

```
MIT License

Copyright (c) 2025 冬瓜

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

完整原文见仓库根目录 [LICENSE](LICENSE)。

依据 MIT License 第 12–13 行，上述版权与许可声明随本项目的所有副本或实质性部分一并分发。任何基于本项目的再分发，都必须同时保留 `LICENSE` 与 `THIRD_PARTY_NOTICES.md`。

## 上游项目地址（仅作致谢与溯源）

以下链接指向**上游 GuaDa 项目**，不是 Building Blocks 的官方渠道：

- Gitee：<https://gitee.com/zhendongdong/guada_ai>
- GitHub：<https://github.com/donggua-zen/guada>
- GitCode：<https://gitcode.com/donggua_sherlock/GuaDaAI>

上游社区（QQ 群、微信群、公众号）信息保留在 README 的"社区"段落，同样仅作上游致谢，非本产品官方社群。

## 第三方依赖

本项目引用的第三方依赖仍受其各自许可证约束，不因上游 MIT 许可而改变。发布时应从根包、`backend-ts` 与 `frontend` 的已安装依赖生成许可清单并随产物提供；不得移除第三方包内的版权、许可或作者声明。详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 品牌说明

- **Building Blocks**：本产品的名称、界面标题、安装包与快捷方式名称。
- **GuaDa**：上游项目名称，仅在版权声明、致谢与技术兼容标识符中保留。
- 项目中的 `.guada` 数据目录、`GUADA_*` 环境变量、`guada-themes` 等内部标识符为兼容性契约，不代表品牌归属，保留以确保既有用户数据与插件生态可用。
