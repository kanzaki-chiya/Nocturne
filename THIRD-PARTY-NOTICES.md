# 第三方许可说明

Nocturne 自身按仓库根目录 [LICENSE](LICENSE) 中的 GPL-3.0-only 发布。下表记录直接使用的第三方 npm 包及其包元数据声明的许可证；各包的许可证文本、版权信息和进一步的依赖信息随安装包提供。下表不改变这些第三方软件各自的许可条款。

| 运行时依赖 | 版本 | 许可证 |
|---|---:|---|
| `@ai-sdk/anthropic` | 4.0.58 | Apache-2.0 |
| `@ai-sdk/openai-compatible` | 3.0.49 | Apache-2.0 |
| `@jsquash/jpeg` | 1.6.0 | Apache-2.0 |
| `@jsquash/png` | 3.1.1 | Apache-2.0 |
| `@jsquash/resize` | 2.1.1 | Apache-2.0 |
| `@jsquash/webp` | 1.5.0 | Apache-2.0 |
| `ai` | 7.0.102 | Apache-2.0 |
| `ajv` | 8.20.0 | MIT |
| `quickjs-emscripten-core` | 0.32.0 | MIT |
| `@jitl/quickjs-singlefile-mjs-release-sync` | 0.32.0 | MIT |
| `zod` | 4.6.5 | MIT |
| `@modelcontextprotocol/sdk` | 1.30.0 | MIT |
| `@agentclientprotocol/sdk` | 1.7.0 | Apache-2.0 |
| `@openartifactsai/cli` | 0.34.1 | Apache-2.0 |
| `@openartifactsai/harness-kit` | 0.34.1 | Apache-2.0 |
| `@openartifactsai/protocol` | 0.34.1 | Apache-2.0 |
| `@csstools/css-tokenizer` | 4.0.2 | MIT |
| `es-module-lexer` | 2.3.2 | MIT |
| `parse5` | 8.0.1 | MIT |
| `ink` | 7.1.1 | MIT |
| `marked` | 18.0.7 | MIT |
| `katex` | 0.19.1 | MIT |
| `pdf-lib` | 1.17.1 | MIT |
| `node-html-markdown` | 2.0.0 | MIT |
| `smol-toml` | 1.9.1 | BSD-3-Clause |
| `react` | 19.3.0 | MIT |
| `react-dom` | 19.3.0 | MIT |
| `scheduler`（手机网页间接依赖） | 0.28.0 | MIT |
| `string-width` | 8.2.2 | MIT |
| `ws` | 8.22.0 | MIT |
| `@tauri-apps/api` | 2.12.0 | Apache-2.0 OR MIT |
| `@tauri-apps/plugin-dialog` | 2.8.0 | MIT OR Apache-2.0 |
| `@tauri-apps/plugin-opener` | 2.6.0 | MIT OR Apache-2.0 |
| `@codemirror/view` | 6.43.14 | MIT |
| `@codemirror/state` | 6.7.6 | MIT |
| `@codemirror/language` | 6.13.1 | MIT |
| `@codemirror/search` | 6.7.2 | MIT |
| `@codemirror/language-data` | 6.5.2 | MIT |
| `@lezer/highlight` | 1.2.5 | MIT |
| `@xterm/xterm` | 6.0.0 | MIT |
| `@xterm/addon-fit` | 0.11.0 | MIT |
| `@xterm/addon-unicode11` | 0.9.0 | MIT |
| `@fontsource-variable/inter` | 5.3.0 | OFL-1.1 |
| `@fontsource-variable/jetbrains-mono` | 5.3.0 | OFL-1.1 |

安卓原生扫码使用 [ZXing Android Embedded](https://github.com/journeyapps/zxing-android-embedded/tree/v4.3.0) 4.3.0 与 ZXing Core 3.4.1，均为 Apache-2.0。库的版权与许可证保留在各自发行包中；实现使用公开 API，不复制库源码。该路径不依赖 Google Play 服务，AAR / JAR 不含原生 `.so`。

桌面端第 2 步复用 `marked` **18.0.7**（MIT；2026-07-21 发布，采用时已满 7 天）解析 Markdown token，由 React 元素渲染；不使用其 HTML 输出，不渲染原始 HTML。

会话正文的数学公式用 `katex` **0.19.1**（MIT；2026-10-23 发布，采用时已满 7 天，ADR-0126）排版：脚本、样式与字体（`KaTeX_*` 各字重）经 Vite 打包为本地资产，首次遇到公式时按需动态加载，不引用 CDN；使用 `render` 直接构建 DOM，不使用 `renderToString` 的 HTML 输出。

桌面端右侧面板的只读文件查看用 CodeMirror 6（上表 `@codemirror/*` 与 `@lezer/highlight`，均为 MIT），按需动态加载。`@codemirror/language-data` 6.5.2 及它引入的 `@codemirror/lang-*`、`@codemirror/legacy-modes`、对应 `@lezer/*` 解析器均为 MIT，与 GPL-3.0-only 兼容；语言包通过目录的 `load()` 按需加载。它们间接带入的 `@codemirror/autocomplete`、`@codemirror/lint`、`@lezer/common`、`@lezer/lr`、各语言的 `@lezer/*` 解析器、`style-mod`、`w3c-keyname`、`crelt`、`@marijn/find-cluster-break` 也都是 MIT。

桌面端右侧面板的终端用 xterm.js（上表 `@xterm/xterm`、`@xterm/addon-fit` 与 `@xterm/addon-unicode11`，均为 MIT，无运行时依赖），随终端标签首次打开动态加载，不进手机网页。

四个内置文档插件（`plugins/{docx,xlsx,pptx,pdf}/server.mjs`）静态内联 `@modelcontextprotocol/sdk` 1.30.0（MIT，含其传递依赖 `zod` 4.6.5 MIT、`ajv` 8.20.0 MIT、`ajv-formats` 3.0.1 MIT、`fast-deep-equal` 3.1.3 MIT、`fast-uri` 3.1.8 BSD-3-Clause、`json-schema-traverse` 1.0.0 MIT）、`marked` 18.0.7（MIT，用于 `docx` 将 Markdown 转为 HTML）与 `pdf-lib` 1.17.1（MIT，用于 `pdf` 合并与拆分及文档页数读取；其传递依赖为 `@pdf-lib/standard-fonts` 1.0.0 MIT、`@pdf-lib/upng` 1.0.1 MIT、`pako` 1.0.11 MIT AND Zlib、`tslib` 1.14.1 0BSD），均与 GPL-3.0-only 兼容。

四个内置文档插件共用的文档查看器页面（`plugins/{docx,xlsx,pptx,pdf}/viewer.html`）与辅助资源目录（`viewer-assets/`）静态内联或随插件打包自 `pdfjs-dist` **6.5.438**（Apache-2.0，2026-11-01 发布，无运行时依赖）：

- **查看器核心与 Worker**：内联 `pdfjs-dist/build/pdf.min.mjs` 与 `pdfjs-dist/build/pdf.worker.min.mjs`（Apache-2.0）。
- **预定义 CMap（`viewer-assets/cmaps/*.bcmap`，168 个文件）**：来自 Adobe CMap 资源（`pdfjs-dist/cmaps/LICENSE`，BSD-3-Clause）。
- **标准字体（`viewer-assets/standard_fonts/Foxit*.pfb`，10 个文件）**：来自 PDFium Authors（`pdfjs-dist/standard_fonts/LICENSE_FOXIT`，BSD-3-Clause）。注：`pdfjs-dist` 随包附带的 `LiberationSans-*.ttf` 4 个文件使用 `GNU General Public License v2 with font exception`（`LICENSE_LIBERATION`），不在 ADR-0100 允许范围（MIT / Apache-2.0 / BSD）内且与 GPL-3.0-only 存在许可冲突，已显式排除、不打包；`iccs/CGATS001Compat-v2-micro.icc`（CC0 1.0）亦未打包。
- **WebAssembly 图像解码器（`viewer-assets/wasm/`）**：`jbig2.wasm`（PDFium Authors BSD-3-Clause + Mozilla Apache-2.0，`LICENSE_JBIG2`、`LICENSE_PDFJS_JBIG2`）与 `openjpeg.wasm`（OpenJPEG Team BSD-2-Clause + Mozilla BSD-3-Clause，`LICENSE_OPENJPEG`、`LICENSE_PDFJS_OPENJPEG`）。

以上打包内容均为 Apache-2.0 / BSD 许可，与 GPL-3.0-only 兼容。

| 开发与测试依赖 | 版本 | 许可证 |
|---|---:|---|
| `@types/node` | 24.13.5 | MIT |
| `@types/ws` | 8.18.2 | MIT |
| `@types/react` | 19.3.0 | MIT |
| `@types/react-dom` | 19.3.0 | MIT |
| `@testing-library/dom` | 10.4.2 | MIT |
| `@testing-library/react` | 16.3.3 | MIT |
| `dependency-cruiser` | 18.3.1 | MIT |
| `eslint` | 10.10.0 | MIT |
| `eslint-config-prettier` | 10.1.8 | MIT |
| `ink-testing-library` | 4.0.0 | MIT |
| `jsdom` | 30.1.1 | MIT |
| `prettier` | 3.9.6 | MIT |
| `tsdown` | 0.23.0 | MIT |
| `typescript` | 5.9.3 | Apache-2.0 |
| `typescript-eslint` | 8.70.0 | MIT |
| `vite` | 8.3.0 | MIT |
| `vitest` | 5.0.1 | MIT |
| `@vitejs/plugin-react` | 6.1.1 | MIT |
| `@tauri-apps/cli` | 2.12.0 | Apache-2.0 OR MIT |

桌面端 `apps/desktop/src-tauri` 的直接 Rust crate（`cargo build`/`cargo test` 使用，打包进桌面安装包）：

| 桌面端 Rust 依赖 | 版本 | 许可证 |
|---|---:|---|
| `tauri` | 2.12.0 | Apache-2.0 OR MIT |
| `tauri-build` | 2.7.0 | Apache-2.0 OR MIT |
| `tauri-plugin-dialog` | 2.8.0 | Apache-2.0 OR MIT |
| `tauri-plugin-opener` | 2.6.0 | Apache-2.0 OR MIT |
| `serde` | 1.0.229 | MIT OR Apache-2.0 |
| `windows-sys` | 0.61.2 | MIT OR Apache-2.0 |
| `portable-pty` | 0.9.0 | MIT |
| `webview2-com` | 0.39.1 | MIT |
| `rfd` | 0.16.0 | MIT |
| `chrono` | 0.4.45 | MIT OR Apache-2.0 |
| `png` | 0.18.1 | MIT OR Apache-2.0 |
| `base64` | 0.22.1 | MIT OR Apache-2.0 |

`portable-pty`（面板终端，Windows 上走 ConPTY）间接带入的 crate：`filedescriptor` 0.8.3（MIT）、`serial2` 0.2.38（BSD-2-Clause OR Apache-2.0）、`shared_library` 0.1.9（Apache-2.0/MIT）、`shell-words` 1.1.1（MIT/Apache-2.0）、`winreg` 0.10.1（MIT）、`nix` 0.28.0（MIT）、`downcast-rs` 1.2.1（MIT/Apache-2.0）、`lazy_static` 1.5.1（MIT OR Apache-2.0）、`cfg_aliases` 0.1.1（MIT）。

`webview2-com`（面板内置浏览器调用 Tauri 没有包装的 WebView2 接口）与 `rfd`（下载的「另存为」对话框）原本已经是 `wry` 和 `tauri-plugin-dialog` 的间接依赖，这次改为直接依赖，版本与它们一致，没有带入新的 crate。`png` 与 `base64`（「文件」标签「打开」菜单把系统应用图标编码成 PNG data URL）同样原本就是 Tauri 依赖树里的间接依赖，改为直接依赖、版本不变。`tauri` 开启了 `unstable` 特性，不改变许可证。

这些是通过各包 `package.json` 核对的直接依赖；间接依赖与完整许可文本可从 `pnpm-lock.yaml` 和安装后的 `node_modules` 查阅。仓库未从参考项目复制第三方源文件，故没有需要附加的来源 NOTICE。

## Open Artifact 运行时与 SDK

桌面包与 `nctrn` npm 包使用 `@openartifactsai/cli`、`@openartifactsai/harness-kit` 与 `@openartifactsai/protocol`，均为 `0.34.1`（Apache-2.0，Copyright 2026 openartifactsai，原名 `baoyu-design`）。`open-artifact-runtime/` 原样随附 CLI，与后台通过独立进程通信。根目录保留 `LICENSE` 和 `NOTICE`，`LICENSES/` 保留 harness-kit 与 protocol 各自的 `LICENSE` 和 `NOTICE`。

Motion 使用 Google 的 YAMNet 参数（Copyright The TensorFlow Authors，Apache-2.0）。上游保留 Music 输出，将归一化并入滤波器，按输出通道量化卷积权重。陆地轮廓来自公有领域的 Natural Earth 1:110m 5.1.2。来源和修改声明见运行时 `NOTICE`。

编辑器字体的 SIL OFL 文本随字体保留。`vendor/type-server/pdf-cmaps/LICENSE` 保留 PDF 字符映射表许可，`vendor/type-server/editors/slides/font-decoder-licenses.txt` 保留 woff2-encoder（Kyedo）、WOFF2 和 Brotli 的版权与许可文本。

### Page 依赖检查的解析器

`nctrn` 内联下列解析器。`parse5` 通过 BSD-2-Clause 的 `entities` 8.1.0 解码 HTML 字符实体。

```text
@csstools/css-tokenizer: Copyright 2022 Romain Menke, Antonio Laguna <antonio@laguna.es>
es-module-lexer: Copyright (C) 2018-2022 Guy Bedford
parse5: Copyright (c) 2013-2019 Ivan Nikulin (ifaaan@gmail.com, https://github.com/inikulin)

MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

```text
entities:
Copyright (c) Felix Böhm
All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.

Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.

THIS IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS,
EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

## Code Mode 运行环境（QuickJS）

Code Mode（ADR-0137）的 worker `code-worker.mjs` 静态内联 `quickjs-emscripten-core` 0.32.0、它的依赖 `@jitl/quickjs-ffi-types` 0.32.0 与 `@jitl/quickjs-singlefile-mjs-release-sync` 0.32.0（内含编译为 WebAssembly 的 QuickJS 引擎），均为 MIT，与 GPL-3.0-only 兼容。桌面包与 `nctrn` npm 包随附该文件，不随附 `node_modules`，故在此保留许可文本：

```text
quickjs-emscripten:
The MIT License

quickjs-emscripten copyright (c) 2019-2024 Jake Teton-Landis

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


quickjs:
QuickJS Javascript Engine

Copyright (c) 2017-2021 Fabrice Bellard
Copyright (c) 2017-2021 Charlie Gordon

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## 电脑操控驱动

Windows 桌面包随附 Cua AI, Inc. 官方签名的 cua-driver `0.40.2` 发布包（MIT，Copyright (c) 2025 Cua AI, Inc.），作为独立 stdio 子进程运行，不链接进 Core。版本、官方发布包地址、压缩包和全部文件的 SHA-256 统一记录在 [computer-release.json](packages/mcp/src/computer-release.json)。下载与打包会校验压缩包、逐文件哈希及可执行文件的 Authenticode 签名，源码仓库不收录二进制。

官方包自带 `LICENSE` 与 `THIRD_PARTY_NOTICES.md`，原样随同全部发布文件安装到 `computer/` 资源目录；其中记录驱动内 Rust、原生及其他第三方组件的声明。驱动与这些组件的许可证、版权和进一步声明以这两个随附文件为准。本项目没有重新编译或修改驱动。

## 中继包内的手机网页

按 Vite 产物 chunk.modules 核对，手机网页实际内联 `react` 19.3.0、`react-dom` 19.3.0、`scheduler` 0.28.0、`marked` 18.0.7、`zod` 4.6.5，均已列入上表；另内联 `mingcute_icon` 2.9.72 的部分线性图标路径数据（Apache-2.0，见下方「界面图标」），以及 `@fontsource-variable/inter`、`@fontsource-variable/jetbrains-mono` 的 `latin` 子集字体文件（SIL OFL 1.1，见下方「界面字体」）；不包含 Tauri 或 qrcode-generator。中继服务内联本仓库的 remote，`ws` 8.22.0 保留为安装依赖并附带其原始许可。以下保留手机网页第三方代码的版权和许可文本。

### React、React DOM、Scheduler、Zod（MIT）

React、React DOM、Scheduler: Copyright (c) Meta Platforms, Inc. and affiliates.

Zod: Copyright (c) 2025 Colin McDonnell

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

### Marked（MIT；附上游 Markdown 声明）

Copyright (c) 2018+, MarkedJS (https://github.com/markedjs/)
Copyright (c) 2011-2018, Christopher Jeffrey (https://github.com/chjj/)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

Markdown: Copyright © 2004, John Gruber — http://daringfireball.net/ — All rights reserved.

Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:

* Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.
* Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.
* Neither the name “Markdown” nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.

This software is provided by the copyright holders and contributors “as is” and any express or implied warranties, including, but not limited to, the implied warranties of merchantability and fitness for a particular purpose are disclaimed. In no event shall the copyright owner or contributors be liable for any direct, indirect, incidental, special, exemplary, or consequential damages (including, but not limited to, procurement of substitute goods or services; loss of use, data, or profits; or business interruption) however caused and on any theory of liability, whether in contract, strict liability, or tort (including negligence or otherwise) arising in any way out of the use of this software, even if advised of the possibility of such damage.

## 项目主页字体

主页自托管 Noto Serif SC 的标题字形子集（Noto Serif CJK 2.003，SC Black）。来源：[notofonts/noto-cjk / Serif2.003](https://github.com/notofonts/noto-cjk/tree/Serif2.003)，固定提交 `9b0f1436e455d902de067a2501422e5dc71ad16b`。© 2017-2024 Adobe (http://www.adobe.com/).，字体按 **SIL Open Font License 1.1** 分发；完整许可随站点保存在 [site/assets/fonts/OFL.txt](site/assets/fonts/OFL.txt)。子集由 `scripts/subset-site-font.mjs` 生成，原始字体不进仓库，字体许可不受项目 GPL 条款替代。

开发依赖 `subset-font` 2.9.0 按 BSD-3-Clause 许可分发，仅用于手动生成字体，不参与站点运行或正常构建。

## 界面字体（Inter Variable、JetBrains Mono Variable，SIL OFL 1.1）

桌面端与手机网页随包引入 `@fontsource-variable/inter` **5.3.0** 与 `@fontsource-variable/jetbrains-mono` **5.3.0** 的 `latin` 子集 woff2 字体文件（均按 **SIL Open Font License 1.1** 分发；字体许可不受项目 GPL 条款替代）：

- Inter：Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter)
- JetBrains Mono：Copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono)

完整 SIL Open Font License 1.1 文本如下：

```text
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to remain
under this license does not apply to any document created using the
Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, OR CONSEQUENTIAL DAMAGES,
WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM OTHER
DEALINGS IN THE FONT SOFTWARE.
```

## 内置数据

`packages/core/src/config/models-dev-snapshot.ts` 的模型字段快照来源于 [models.dev](https://github.com/sst/models.dev) 的 `models.json`，上游仓库的 `LICENSE` 声明 MIT License。用 `scripts/update-models-dev-snapshot.mjs` 获取并筛选上游模型数据后生成此文件；运行期默认使用内置快照，只有显式刷新才访问上游。

## 界面图标（MingCute Icon，Apache-2.0）

`apps/desktop/src/ui/Icon.tsx` 内联收录 [MingCute Icon](https://github.com/Richard9394/MingCute)（npm 包 `mingcute_icon` **2.9.72**，作者 Richard9394，https://www.mingcute.com）中实际用到的 `_line.svg` 图标路径数据，桌面端与手机网页共用，不把整个图标包打进安装包。原包按 **Apache-2.0** 许可分发，以下保留原包 `LICENSE` 全文：

```text
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but
      not limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or Object
      form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated within the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the attribution notices contained
          within such NOTICE file, excluding those notices that do not
          pertain to any part of the Derivative Works, in at least one
          of the following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices normally appear. The contents
          of the NOTICE file are for informational purposes only and
          do not modify the License. You may add Your own attribution
          notices within Derivative Works that You distribute, alongside
          or as an addendum to the NOTICE text from the Work, provided
          that such additional attribution notices cannot be construed
          as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, and distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor regarding such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the NOTICE file.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contributions) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of using or redistributing the Work and assume any
      risks associated with Your exercise of permissions under this License.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may choose to offer,
      and charge a fee for, acceptance of support, warranty, indemnity,
      or other liability obligations and/or rights consistent with this
      License. However, in accepting such obligations, You may act only
      on Your own behalf and on Your sole responsibility, not on behalf
      of any other Contributor, and only if You agree to indemnify,
      defend, and hold each Contributor harmless for any liability
      incurred by, or claims asserted against, such Contributor by reason
      of your accepting any such warranty or additional liability.

   END OF TERMS AND CONDITIONS

   APPENDIX: How to apply the Apache License to your work.

      To apply the Apache License to your work, attach the following
      boilerplate notice, with the fields enclosed by brackets "[]"
      replaced with your own identifying information. (Don't include
      the brackets!)  The text should be enclosed in the appropriate
      comment syntax for the file format. We also recommend that a
      file or class name and description of purpose be included on the
      same "printed page" as the boilerplate notice for easier
      identification within third-party archives.

   Copyright [yyyy] [name of copyright owner]

   Licensed under the Apache License, Version 2.0 (the "License");
   you may not use this file except in compliance with the License.
   You may obtain a copy of the License at

       http://www.apache.org/licenses/LICENSE-2.0

   Unless required by applicable law or agreed to in writing, software
   distributed under the License is distributed on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
   See the License for the specific language governing permissions and
   limitations under the License.
```

## 随附的图标资源

桌面端 `apps/desktop/src/brand-icons/` 随附来自 npm 包 `@lobehub/icons-static-svg` **1.101.0** 的部分服务商与模型品牌 SVG 图标（去掉外层固定宽高、`style` 与 `<title>`），原包按 **MIT** 许可分发，许可证全文随附于 [apps/desktop/src/brand-icons/LICENSE](apps/desktop/src/brand-icons/LICENSE)。外部 Agent 设置页使用的 `codex.svg`（Codex）与 `pi.svg`（Pi）同样取自该包 1.101.0 版本，处理与许可相同。

`omp.svg`（Oh My Pi）取自官方仓库 [can1357/oh-my-pi](https://github.com/can1357/oh-my-pi) `main` 分支的 `assets/icon.svg`，该项目按 **MIT** 许可分发（许可证全文在同一仓库 `LICENSE`）；π 字形的浅色填充改为 `currentColor` 以适配明暗主题，橙色插件接口保持原样。

`wechat.svg`、`wechat-color.svg`（WeChat）与 `qq.svg`、`qq-color.svg`（QQ）路径取自 [Simple Icons](https://github.com/simple-icons/simple-icons)（**CC0-1.0** 公有领域献出），去掉 `<title>` 与 `role`，单色版改用 `currentColor`，彩色版填入对应品牌色。

图标中的商标归各自所有者，仅用于标识对应的服务商、模型、工具与聊天平台。

## 参考的预设地址数据

内置服务商预设（`packages/core/src/provider/presets.ts`）的服务商名称、地域/套餐端点与目录映射参考了开源项目 [magpie](https://github.com/yetone/magpie)（commit `60b10c69a7f6` 的 `internal/provider/presets.go` 与 `internal/provider/opencode_endpoints.go`），该项目按 **MIT** 许可分发。

