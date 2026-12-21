# dev-log 1.0.33 — 2026-12-21

## 背景

issue #5（wait-more）：「每次重启后第一次打开会卡几秒，后面就没事了。以前为了减少系统占用改过。」

## 根因

`lib/client.js` 的 `cascadeModelColWidth()`（自 v1.0.16 引入）对每个来源的每个模型都：

1. `document.createElement("div")` 建一个隐藏探针，写入模型名；
2. 追加到 `document.body`；
3. `probe.getBoundingClientRect().width` 实测文本宽度。

`getBoundingClientRect()` 在浏览器里会**强制同步布局**（forced reflow）。用户目录里 agent2api 单家就 200+ 模型，合计 300+ → 首次打开要连续做 300+ 次 reflow，于是卡数秒。

结果被缓存进模块级 `MODEL_COL_W`：

```js
var MODEL_COL_W = 0;
function cascadeModelColWidth() { if (MODEL_COL_W) return MODEL_COL_W; ... }
```

所以**只有每次重启 / 冷启动后第一次打开卡，之后命中缓存就正常** —— 与 issue 描述完全吻合。

`cascadeEffortColumnWidth()` 是同一套「逐标签建探针 + getBoundingClientRect」写法（档位少，影响小），一并处理。

**为什么初版不卡**：`v1.0.0`（commit a271381）`grep -c cascadeModelColWidth` 为 0 —— 模型列当时是固定宽、不实测。该函数 v1.0.16 才引入，把成本搬到了首次打开。

## 修复（四刀）

1. **换度量方式**：新增 `mfMeasureTextWidth(texts, fontSize, fontWeight)`，用 `Canvas.measureText()` 批量量宽 —— 纯字体度量、不触发布局。Canvas 不可用时回退 `mfEstimateTextWidth()`（CJK≈字号、其余≈0.55×字号，零回流）。`cascadeModelColWidth()` / `cascadeEffortColumnWidth()` 改用它。列宽公式**与旧版数值完全一致**，观感不变。
2. **宽度缓存**：`mfColWidthCacheKey(kind)` 生成「字体族 + 面板内宽 + 模型数 + 最长名字符数」指纹，写入 localStorage，重启后首次命中即免算。
3. **首帧更干净**：`openCascade` 里 `loadProbeResults()`（宿主拉取 + prune + 回写）改为 `setTimeout(..., 0)`，延后到首帧渲染之后。
4. **清理与兜底**：删除 openCascade 内重复的第二处 `refreshCascadeCaps()`；分组为空（catalog 未就绪）时不再静默 `return`（点了像卡死），改为显示「正在加载模型列表…」+ 主动 `catalog.load()` + 最多 15×150ms 重试。

## 验证

- `node --check lib/client.js` 通过；client.js / package.json / CHANGELOG.md 均无 BOM。
- 从 `lib/client.js` 抽取新函数，在 node `vm` 桩环境对 **300 个模型**实测：
  - 旧写法 `getBoundingClientRect` 调用 **300 次** → 新写法 **0 次**；
  - 列宽结果 **465px，与旧版完全相等**（`widthEqual: true`）；
  - 同会话第二次调用、以及模拟「重启」(清空内存+localStorage) 首次调用，回流均为 **0**，宽度稳定 465。

## 影响面

仅 `lib/client.js`（列宽计算路径 + openCascade 首帧）。宿主端 `lib/index.js` 无改动。列宽观感不变，模型/来源/强度三列渲染、测活、开关逻辑均未改。
