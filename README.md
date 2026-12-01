# 折页阅读

为三星 Galaxy Z Fold 这类折叠屏设计的离线 EPUB 阅读器（PWA，纯静态网页，无任何依赖、无需构建）。

- **折叠时单页，展开后左右双页**，折痕落在两页之间；折叠/展开时停留在同一段文字
- 一次多选导入大量 EPUB（支持时可导入整个文件夹），书存在本机，离线可读
- 书架：封面、搜索、排序、阅读进度、长按批量删除
- 阅读：点按/滑动/键盘翻页、目录、进度条、字号、行距、页边距、字体、5 种背景（含 OLED 纯黑）
- 书内脚本一律不执行，不加载任何外部资源

## 安装到手机

1. 仓库 Settings → Pages → Source 选 “Deploy from a branch”，选择本分支和 `/ (root)`，保存。
2. 用手机 Chrome 或三星浏览器打开生成的 `https://<用户名>.github.io/books/`。
3. 菜单 → “添加到主屏幕 / 安装应用”。之后像普通 App 一样全屏打开，断网也能用。

## 本地运行

```
python3 -m http.server 8000   # 然后打开 http://localhost:8000
```

## 结构

- `js/zip.js` ZIP 读取（按需解压） · `js/epub.js` EPUB 解析与章节清洗 · `js/reader.js` 分页阅读器
- `js/app.js` 书架与导入 · `js/store.js` IndexedDB 存储 · `sw.js` 离线缓存
