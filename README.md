# 阿里云抢占式实例自动重启服务

当阿里云（国内版）抢占式实例被系统回收时，自动检测并尝试重新启动实例。

本项目支持两种触发方式：定时检测 和 接收关机通知邮件。后者可以选择性启用。

并未测试在阿里云国际站中能否正常工作。

## 架构概述

```
┌─────────────────┐    邮件通知    ┌──────────────────┐
│   阿里云 ECS    │ ───────────▶ │   你的邮箱        │
│  (抢占式实例)    │               │ (配置了 CF 路由)  │
└─────────────────┘               └────────┬─────────┘
        ▲                                   │
        │                                   ▼
        │ 调用启动 API          ┌──────────────────┐
        │                       │ Cloudflare Worker │
        │                       │   (邮件路由)      │
        │                       └────────┬─────────┘
        │                                │ 触发 Webhook
        │                                ▼
┌───────┴─────────┐             ┌──────────────────┐
│   阿里云 API    │ ◀────────── │   重启服务       │
│                 │             │   (Node.js)      │
└─────────────────┘             └──────────────────┘
                                        │
                                        ▼ 通知
                                ┌──────────────────┐
                                │  Telegram/其他   │
                                └──────────────────┘
```

## 项目结构

```
├── cf-worker/          # Cloudflare Worker 邮件路由
│   ├── src/index.js    # Worker 脚本
│   ├── wrangler.toml   # Wrangler 配置
│   └── package.json
│
├── server/             # 自动重启服务
│   ├── index.js        # 主程序
│   ├── config.example.json  # 配置示例
│   └── package.json
│
└── README.md
```

## 快速开始


首先进入 阿里云-RAM访问控制-用户 （ https://ram.console.aliyun.com/users ） 创建一个子用户用于API的创建；记得勾选ECS相关权限；

然后在另一服务器上clone本项目，把 server 和 cf-worker 文件夹内的配置文件的 -example 后缀去掉，并编辑其中预先填0需要完善的部分；

其中 /aliyun-preempt-restarter-12345678 中的数字任意，是为了增加API接口的安全性； webhook 部分以telegram为例，可自由切换至其他通知平台；此外如果您不打算使用HTTP明文的webhook，则还需要把 server.host改为127.0.0.1，并额外反向代理到本程序的33011端口，再把可公开访问的webhook url覆盖到cf-worker的配置文件中。（最好手动验证，访问这个url能收到success字样）

最后把cf-worker部署到您的Cloudflare账户，在您接收阿里云通知的邮箱增加一个转发规则，满足条件的邮件（比如来自阿里云）转发至您某个MX记录托管在CF上的域名的某个邮箱，再在该域的电子邮件路由设置中，把该邮箱的行为设定为转发到Worker，选择刚刚部署的worker；这样就完成了消息通路的贯通。（阿里云发邮件-您邮箱的转发规则-CF接收到邮件交给worker处理-worker验证邮件标题存在中英文抢占字样-连接到另一服务器上的webhook-server接收到提示，开始倒计时5分钟后立刻尝试重新启动）


以下是 vibe 出来的详细部署流程。

### 1. 部署 Cloudflare Worker (邮件路由)

#### 前置要求
- Cloudflare 账号
- 已托管在 Cloudflare 的域名
- 开启了 Email Routing 功能

#### 部署步骤

```bash
cd cf-worker

# 安装依赖
npm install

# 配置环境变量 (推荐使用 secret)
npx wrangler secret put WEBHOOK_URL
# 输入: https://your-server.com:8080/aliyun-preempt-restarter-YOUR_RANDOM_STRING

# 可选：配置邮件转发
npx wrangler secret put FORWARD_TO
# 输入: your-email@example.com

# 部署
npm run deploy
```

#### 配置邮件路由
1. 登录 Cloudflare Dashboard
2. 选择你的域名 → Email → Email Routing
3. 添加路由规则，将目标邮箱的邮件发送到此 Worker

### 2. 部署自动重启服务

#### 前置要求
- Node.js 18+
- 阿里云 AccessKey (需要 ECS 管理权限)

#### 部署步骤

```bash
cd server

# 安装依赖
npm install

# 复制并修改配置文件
cp config.example.json config.json
# 编辑 config.json，填入实际配置

# 运行
npm start
```

#### 使用 PM2 守护进程 (推荐)

```bash
# 安装 PM2
npm install -g pm2

# 启动服务
pm2 start index.js --name aliyun-restarter

# 开机自启
pm2 startup
pm2 save
```

#### 使用 systemd (Linux)

创建 `/etc/systemd/system/aliyun-restarter.service`:

```ini
[Unit]
Description=Aliyun Preemptible Instance Restarter
After=network.target

[Service]
Type=simple
User=nobody
WorkingDirectory=/path/to/server
ExecStart=/usr/bin/node index.js
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable aliyun-restarter
sudo systemctl start aliyun-restarter
```

## 配置说明

### config.json

```json
{
  "server": {
    "host": "127.0.0.1",      // 监听地址 (127.0.0.1 或 0.0.0.0)
    "port": 8080,              // 监听端口
    "path": "/aliyun-preempt-restarter-RANDOM123"  // 触发路径 (请修改为随机字符串)
  },

  "aliyun": {
    "accessKeyId": "xxx",           // 阿里云 AccessKey ID
    "accessKeySecret": "xxx",       // 阿里云 AccessKey Secret
    "regionId": "cn-hangzhou",      // 地域 ID
    "instanceIds": ["i-xxx"]        // 要监控的实例 ID 数组
  },

  "timing": {
    "shutdownNoticeDelaySec": 240,  // 收到邮件后等待时间 (秒)，阿里云5分钟后关机
    "retryIntervalSec": 20,         // 重试启动间隔 (秒)
    "postStartCheckDelaySec": 40,   // 启动后等待检查时间 (秒)
    "statusCheckIntervalMin": 10    // 定时检查间隔 (分钟)
  },

  "webhook": {
    "enabled": true,
    "urlTemplate": "https://api.telegram.org/bot{TOKEN}/sendMessage?chat_id={CHAT_ID}&text={MESSAGE}",
    "urlParams": {
      "TOKEN": "your-bot-token",
      "CHAT_ID": "your-chat-id"
    },
    "templates": {
      "onShutdownNotice": "⚠️ 收到关机预告...",
      "onRestartSuccess": "✅ 重启成功...",
      "onOfflineDetected": "🔴 检测到离线...",
      "onInstanceDeleted": "❌ 实例已删除..."
    }
  }
}
```

### 获取阿里云 AccessKey

1. 登录 [阿里云控制台](https://ram.console.aliyun.com/)
2. 创建 RAM 用户，授予 `AliyunECSFullAccess` 权限
3. 为该用户创建 AccessKey

### 配置 Telegram 通知

1. 与 [@BotFather](https://t.me/BotFather) 对话创建 Bot，获取 Token
2. 与 [@userinfobot](https://t.me/userinfobot) 对话获取你的 Chat ID
3. 填入配置文件

### 其他 Webhook 示例

**企业微信机器人:**
```json
{
  "urlTemplate": "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key={KEY}",
  "urlParams": {
    "KEY": "your-webhook-key"
  }
}
```
注意：企业微信需要 POST 请求，需修改代码中的 `httpGet` 为 POST。

## API 端点

| 路径 | 方法 | 说明 |
|------|------|------|
| `/{path}` | GET | 触发重启流程 (由 CF Worker 调用) |
| `/health` | GET | 健康检查，返回服务状态 |

## 工作流程

### 邮件触发流程

1. 阿里云发送抢占式实例关机预告邮件
2. Cloudflare Worker 检测到邮件标题包含 "Preemptible" 或 "抢占"
3. Worker 调用配置的 webhook URL
4. 重启服务收到请求，发送关机预告通知
5. 等待配置的延迟时间 (默认 4 分钟)
6. 循环尝试启动实例，直到成功或超过最大重试次数
7. 启动成功后发送通知

### 定时检查流程

1. 每隔配置的时间 (默认 10 分钟) 检查所有实例状态
2. 如果实例状态不是 "Running"，发送离线通知
3. 尝试启动实例
4. 启动成功后发送通知

### 实例删除处理

- 如果 API 返回实例不存在，标记该实例为已删除
- 后续不再尝试重启该实例
- 发送实例删除通知

## 注意事项

1. **安全性**: 触发路径包含随机字符串，防止被恶意调用
2. **网络**: 如果服务器在内网，需要使用反向代理或 Cloudflare Tunnel 暴露端口
3. **权限**: AccessKey 只需要 ECS 的 `StartInstance` 和 `DescribeInstances` 权限
4. **抢占式实例**: 如果资源紧张，可能无法立即启动，服务会持续重试

## 故障排除

**Q: Worker 没有收到邮件**
- 检查 Cloudflare Email Routing 是否正确配置
- 检查邮件是否被发送到了正确的地址

**Q: 服务没有收到触发请求**
- 检查 WEBHOOK_URL 是否正确配置
- 检查服务器防火墙是否开放端口
- 查看服务日志

**Q: 实例启动失败**
- 检查 AccessKey 权限
- 检查实例是否被锁定
- 检查地域资源是否充足

