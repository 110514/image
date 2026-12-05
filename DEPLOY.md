# AI 生图工作台部署说明

## 上传到 GitHub

- 合并到现有导航仓库时，只将 `ai-studio/` 和 `ai-studio-service/` 上传到仓库根目录，与 `assets/` 同级。保留现有导航首页、主站样式和 `CNAME`。包里的根目录 `index.html` 用于独立仓库。
- 使用新的专用仓库时，把解压出来的全部文件和目录上传到仓库根目录，保留目录结构。
- 真实 API Key、登录口令、主密钥与运行数据保存在服务端。工作台使用同域 `/api/v1`，部署时保留默认设置。

## 发布到 image.iouu.cc

可将本仓库的生图前端和 Node 服务部署到 Render 的 Web Service。GitHub Pages 的主域名继续使用 `iouu.cc`。在 Render 连接 GitHub 仓库和分支，Root Directory 留空，Build Command 用 `npm --prefix ai-studio-service test`，Start Command 用 `node ai-studio-service/src/server.js`。配置 Node.js 24、付费实例和挂载在 `/var/data` 的持久盘。

设置 `NODE_ENV=production`、`AI_STUDIO_PUBLIC_ORIGIN=https://image.iouu.cc`、`AI_STUDIO_REDIRECT_HOME=1`、`AI_STUDIO_DATA_DIR=/var/data` 和服务商主机清单。将 `AI_STUDIO_PASSWORD` 和 `AI_STUDIO_MASTER_KEY` 保存在 Render 的环境变量设置中。进程自动读取 Render 提供的 `PORT`。工作台使用同域 `/api/v1`，部署时可保留页面里的默认 API 根路径。

在 Render 将 `image.iouu.cc` 添加为 Custom Domain，再在 Cloudflare 的 DNS 记录中把 `image` 的 `CNAME` 指向 Render 控制台给出的 `*.onrender.com` 主机名，代理状态设为 DNS only。Render 验证并签发证书后，访问 `https://image.iouu.cc/` 会进入工作台。确认访问和登录正常后，将 GitHub Pages 导航首页中「AI 生图」的链接改为 `https://image.iouu.cc/`。

工作台口令至少 12 个字符。用 `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"` 生成主密钥，后续部署保持同一个值。

## 本机启动

需要 Node.js 24 或更新版本。以下 PowerShell 命令在仓库根目录执行。按所选服务商的文档填写主机名，替换示例口令。主密钥只生成一次，重启时请使用同一个值，以便读取已保存的 API Key。

```powershell
$env:AI_STUDIO_PASSWORD = 'replace-with-your-own-long-password'
$env:AI_STUDIO_MASTER_KEY = node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
$env:AI_STUDIO_UPSTREAM_HOSTS = 'api.openai.com'
node .\ai-studio-service\src\server.js
```

打开 <http://127.0.0.1:8787/ai-studio/>，使用配置的口令登录。在「服务商设置」填写 API Base URL 和 API Key，保存后测试连接并选择模型。例如 OpenAI 的 Base URL 是 `https://api.openai.com/v1`。分别验证文本模型与生图模型，再保存默认选择。生图验证会试生成一张，服务商可能计费，页面会先提示确认。生成时可选 1–4 张。预计剩余时间来自近期完成的同模型任务，样本不足时显示当前等待阶段。

也可参考 [环境变量模板](ai-studio-service/.env.example)，将启动变量保存在发布目录以外的私有文件中，并用 `node --env-file=私有配置路径 .\ai-studio-service\src\server.js` 启动。

默认数据目录为用户主目录下的 `.iouu-ai-studio`。可通过 `AI_STUDIO_DATA_DIR` 指定站点发布目录以外的持久目录。若服务商返回来自其他主机的图片 URL，把文档指定的图片主机加入 `AI_STUDIO_IMAGE_HOSTS`。这两个主机列表均使用逗号分隔，值为主机名或 `主机名:端口`。

## 运行测试

在仓库根目录执行 `npm --prefix ai-studio-service test`。
