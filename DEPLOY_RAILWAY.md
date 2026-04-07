# 皇家炸金花联机房 - Railway 部署步骤

这套项目适合部署到 Railway 这类持续运行的 Node 服务平台。

重要说明：

- 当前房间状态保存在内存里，服务重启或重新部署后，正在进行中的房间会消失。
- 目前只能跑单实例。不要开启多副本，否则不同玩家可能会被分到不同实例。
- 这套服务已经支持 `0.0.0.0` 和 `PORT`，可以直接部署。

## 1. 初始化 Git

在项目目录执行：

```bash
git init
git add .
git commit -m "Initial deployable version"
```

## 2. 创建 GitHub 仓库

去 GitHub 新建一个空仓库，例如：

- `zhajinhua-casino`

然后执行：

```bash
git remote add origin https://github.com/YOUR_NAME/zhajinhua-casino.git
git branch -M main
git push -u origin main
```

把 `YOUR_NAME` 换成你的 GitHub 用户名。

## 3. 在 Railway 创建项目

1. 打开 `https://railway.com/new`
2. 选择 `Deploy from GitHub repo`
3. 授权 Railway 访问你的 GitHub
4. 选择刚刚推上去的仓库
5. 等待 Railway 自动构建和部署

## 4. 生成公网域名

部署完成后：

1. 点进你的 Service
2. 打开 `Settings`
3. 找到 `Networking`
4. 在 `Public Networking` 里点击 `Generate Domain`

Railway 会给你一个 `*.up.railway.app` 的公网地址。

## 5. 验证是否部署成功

先访问：

```text
https://你的域名/api/health
```

如果看到：

```json
{"ok":true}
```

说明服务已经正常在线。

## 6. 以后怎么更新

每次本地改完后执行：

```bash
git add .
git commit -m "Update game"
git push
```

如果 Railway 连接的是 GitHub，它会自动重新部署。

## 7. 推荐测试方式

- 房主用一个浏览器标签页建房
- 朋友用另一台设备加入
- 如果你要在同一台电脑模拟朋友，建议用无痕窗口或另一个浏览器

## 8. 当前版本的限制

- 房间数据不持久化
- 服务重启后房间会丢失
- 不能横向扩容

如果下一步要正式长期运营，建议继续做：

1. 把房间状态迁到 Redis 或数据库
2. 把实时同步从 SSE 升级到 WebSocket
3. 增加断线重连和重进房恢复
