# 喵音盒 · Cat Music Box（前端静态站）

纯前端版本，托管在 GitHub Pages：<https://yang-212.github.io/cat-music-box/>

原生 HTML/CSS/JS，无框架、无构建步骤，推上去即可访问。

## 目录结构

```
index.html          入口页（GitHub Pages 版，含默认后端地址注入）
css/style.css
js/api.js           音源请求层（公共源直连 + 可选后端）
js/account.js       账号 / 收藏 / 设置同步
js/app.js           界面与播放逻辑
assets/*            图片素材
.nojekyll           跳过 Jekyll 处理，保证静态文件原样输出
```

## 后端说明（重要）

GitHub Pages 只能托管静态文件，**不能运行 Python**。本项目的 FastAPI 后端
（FastAPI + musicdl，聚合 57 个音源）与账号/设置同步接口需要另一处运行环境。

当前做法：`index.html` 顶部注入

```js
window.CAT_DEFAULT_BACKEND = 'https://yanglclc-cat-music-box.ms.show';
```

所有 `/api/*` 请求（搜索、解析、播放、下载、登录、设置同步）在用户未于设置页
填写「后端地址」时，默认发往该 ModelScope 创空间实例。后端已开启
`allow_origins=["*"]`，跨域可直接使用，已实测搜索 / 播放 / 歌词正常。

想换后端：页面右上角设置 →「后端地址」填自己的地址即可覆盖，配置会随账号同步。
若用纯公共音源模式，可以把「后端地址」留空、模式切到对应选项，此时不依赖后端。

## 更新方式

源工程位于 `D:\App\Tencent\WorkBuddyFile\2026-12-08-10-59-58\catmusic`。
改完源文件后执行项目根的同步脚本 `deploy-gh-pages.ps1`：它会把
`index.html`、`css/`、`js/`、`assets/` 复制进来、重新注入后端地址、提交并推送。

## 已知限制

1. 无后端时，musicdl 聚合源与账号云同步不可用，只能走 `js/api.js` 里直连的公共音源。
2. `js/api.js` 中硬编码了第三方音乐源 token（JOOX），本仓库为公开仓库，该 token 可见。
3. 浏览器自动播放策略：首次播放必须由用户手势触发，后台标签页点击播放会被拦截，属正常现象。
