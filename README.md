# 谷歌学术助手

<p align="center">
  <img src="icon/icon128.png" alt="谷歌学术助手图标" width="128" height="128">
</p>

<p align="center">
  <b>增强 Google Scholar 的浏览器扩展：期刊分区标注、期刊范围检索、筛选与引用</b>
</p>

当前版本：**1.6.0**　·　支持 Chrome / Edge（Manifest V3）　·　[更新日志](CHANGELOG.md)　·　交流社区：[LINUX DO](https://linux.do)

## ✨ 主要功能

### 插件弹窗：构建检索
- **检索式**：按关键词、精确短语、作者、标题、期刊添加条件，用 AND / OR / NOT 组合；下方用中文显示检索含义，可逐项删除。生成方式符合谷歌学术的实际规则。
- **期刊范围**：
  - 新锐分区：按大类 / 小类及 1–4 区组合出期刊范围，可逐本移除、一键清空，并保存为自定义分类；
  - 自定义分类：自建期刊分类，支持拖动排序、导入 / 导出 JSON。
- **时间与类型**：起止年份、文章类型、每页结果数。
- 一键生成检索链接或直接在谷歌学术中搜索。

### 谷歌学术页面
- **提取论文**：提取当前及后续多页检索结果，标注每篇论文期刊的影响因子、JCR 分区、新锐分区和自定义分区。
- **筛选与排序**：左侧选择期刊，右侧按 IF、JCR 分区、新锐分区、TOP 期刊、自定义分区筛选，两者同时生效；可按期刊名、论文数、IF 排序。
- **论文详情**：批量获取所选论文的期刊、年份、作者、DOI、PMID 与摘要（数据来自 PubMed / Crossref），可复制或导出 TXT / JSON / CSV。
- **引用**：单篇与批量引用均直接使用谷歌学术自带的引用功能：
  - 可复制 GB/T 7714、MLA、APA 等格式；
  - 可导出 BibTeX / EndNote / RefMan(RIS) / RefWorks；
  - 批量时可合并为一个文件导入文献管理软件。
- **自定义分区**：上传包含“期刊”“分区”两列的 xlsx，按自己的分区体系标注与筛选。示例见 [`examples/NatureIndex2026.xlsx`](examples/NatureIndex2026.xlsx)（Nature Index 收录的 178 种期刊）。
- **学者主页增强**：标注作者在每篇论文中的角色（第一 / 通讯 / 共同作者），并计算 m 指数。
- 浅色 / 深色主题。

## 🛠️ 安装

1. 下载本仓库（Code → Download ZIP）并解压，或 `git clone`；
2. 打开扩展管理页面：Chrome 为 `chrome://extensions/`，Edge 为 `edge://extensions/`；
3. 开启“开发者模式”；
4. 点击“加载已解压的扩展程序”，选择本项目文件夹（包含 `manifest.json` 的那一层）。

更新代码后，在扩展管理页点“重新加载”，并**刷新已打开的谷歌学术页面**。

## 📁 目录结构

| 路径 | 说明 |
|---|---|
| `manifest.json` | 扩展清单 |
| `popup.html` / `popup.js` / `popup.css` | 插件弹窗（检索式、期刊范围） |
| `scholar-query.js` | 检索式解析与生成 |
| `content.js` / `content.css` | 注入谷歌学术页面的功能与样式 |
| `gsa-select.js` / `gsa-select.css` | 自定义下拉组件（弹窗与页面共用） |
| `background.js` | 后台脚本：按需加载 xlsx 解析库、下载谷歌学术引用导出文件 |
| `data/` | 期刊分区数据（见下文） |
| `tools/build-journal-data.js` | 由 CSV 生成扩展使用的 JSON 索引 |
| `libs/xlsx.full.min.js` | 第三方库 SheetJS，用于解析上传的 xlsx |
| `examples/NatureIndex2026.xlsx` | 自定义分区示例文件 |
| `icon/` | 图标 |

## 📄 期刊数据

- `data/XR2026-UTF8.csv`：新锐期刊分区表（源数据）
- `data/jcrfq.csv`：JCR 影响因子与分区（源数据）
- `data/journal-index.json`、`data/xr-categories.json`：由源数据生成、扩展实际加载的索引

更新数据时，替换上述 CSV 后运行（需要 Node.js）：

```bash
node tools/build-journal-data.js
```

## 🗂️ 自定义分区示例

`examples/NatureIndex2026.xlsx` 是一份可直接使用的自定义分区文件：第一行为表头“分区”“期刊”，其后每行一本期刊（分区均为 `NI`）。

使用方法：在谷歌学术页面点“设置”，在“自定义分区”中填写分区名称（如 `Nature Index`），选择该文件上传，保存后即可在提取结果中看到 NI 标注并按其筛选。按同样格式即可制作自己的分区表。

## 🔒 权限说明

| 权限 | 用途 |
|---|---|
| `storage` | 保存期刊分类、检索偏好与设置 |
| `scripting` | 上传自定义分区时按需加载 xlsx 解析库 |
| `clipboardWrite` | 复制检索链接、引用与论文详情 |
| `scholar.google.com` | 在谷歌学术页面运行，读取引用窗口 |
| `scholar.googleusercontent.com` | 下载谷歌学术提供的引用导出文件 |
| `eutils.ncbi.nlm.nih.gov`、`api.crossref.org` | 获取论文详情（摘要、DOI 等）与作者角色核对 |

扩展不收集、不上传任何个人数据。

## ⚠️ 声明

- 期刊分区与影响因子数据的版权归原发布方所有：新锐期刊分区表归其发布方，JCR 归 Clarivate。本项目仅供学习与研究使用，请以官方发布的数据为准。
- 本项目与 Google 无关联。“Google Scholar”是 Google LLC 的商标。
- 更新扩展前，建议先在弹窗中导出期刊分类数据作为备份。

## 🧩 第三方组件

- [SheetJS Community Edition](https://sheetjs.com)（`libs/xlsx.full.min.js`），Apache License 2.0

## 📜 许可证

本项目代码采用 [MIT 许可证](LICENSE)，不含上述第三方组件与期刊数据。

## 🔗 友情链接

- [LINUX DO](https://linux.do)：新的理想型社区

## 👨‍💻 作者

goku_xmu
