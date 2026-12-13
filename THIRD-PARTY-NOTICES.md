# Third-party notices

本仓库（crystelf-plugin）自身代码以 MIT 许可发布（见 `LICENSE`）。
以下第三方组件在本仓库中以源码形式引用或改编，特此声明其版权与许可。

---

## ZCode

- **版权**：Copyright 2026 Z.AI Co., Ltd
- **许可**：Apache License, Version 2.0
- **上游仓库**：https://github.com/zai-org/ZCode
- **许可全文**：https://github.com/zai-org/ZCode/blob/main/LICENSE
- **上游 NOTICE**：https://github.com/zai-org/ZCode/blob/main/NOTICE.md

### 引用的部分

以下文件在实现 Agent 工作台「模型选择卡片」的交互与视觉时，参考并改编了上游实现：

| 本仓库文件 | 参考的上游文件 |
|---|---|
| `lib/webConsole/public/agent-workbench.html` | `packages/ui/src/chat-input-toolbar/ComposerModelMenu.tsx` |
| `lib/webConsole/public/agent-workbench.css` | `packages/ui/src/chat-input-toolbar/composer-thought-slider.css` |
| `lib/webConsole/public/agent-workbench.js` | `packages/ui/src/chat-input-toolbar/ComposerModelMenu.tsx`、`ComposerEffortHeading.tsx` |

具体涉及：

- 思考强度滑块的轨道/填充/档位圆点结构与配色方案（含最高档绿→蓝渐变、流动气泡、档位悬停放大）
- 最高档渐变沿 oklch 较短色相路径插值的写法
- 模型列表的搜索框、供应商行、思考强度标题与快捷键键帽的布局
- 气泡动画参数（位置、尺寸、时长、延迟）

### 改动说明

上述内容并非原样复制，已按本仓库的 DOM 结构、CSS 变量体系（`--agent-*`）与主题（浅色/深色）重写，
并与本仓库既有的档位联动逻辑（`#agent-variant` select）对接。类名、变量名与选择器均为本仓库自有命名。

### 随附的运行时产物

`resources/zcode-runtime/` 内含上游构建产物（`runtime/zcode.cjs` 等），其许可与版权同样归 Z.AI Co., Ltd 所有，
构建信息见该目录下的 `manifest.json`，第三方依赖声明见 `resources/zcode-runtime/runtime/THIRD-PARTY-NOTICES.md`。

---

## 其他

- `resources/zcode-runtime/` 的第三方依赖清单已随产物一同保留。
- 本文件不替代上游许可全文；使用、修改或再分发相关代码时，请同时遵守上游 Apache-2.0 条款。
