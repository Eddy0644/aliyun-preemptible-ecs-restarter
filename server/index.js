/**
 * 阿里云抢占式实例自动重启服务
 * 
 * 功能：
 * 1. 监听 HTTP GET 请求，收到邮件触发后自动重启实例
 * 2. 定时检查实例状态，发现离线则尝试重启
 * 3. 通过 webhook 发送通知 (支持 Telegram 等)
 */

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

// 加载配置文件
const configPath = path.join(__dirname, 'config.json');
if (!fs.existsSync(configPath)) {
  console.error('❌ 配置文件 config.json 不存在，请复制 config.example.json 并修改');
  process.exit(1);
}

const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

// 阿里云 SDK
let ecsClient = null;

/**
 * 初始化阿里云 ECS 客户端
 */
async function initAliyunClient() {
  const OpenApi = require('@alicloud/openapi-client');
  const Ecs = require('@alicloud/ecs20140526');

  const apiConfig = new OpenApi.Config({
    accessKeyId: config.aliyun.accessKeyId,
    accessKeySecret: config.aliyun.accessKeySecret,
  });
  apiConfig.endpoint = `ecs.${config.aliyun.regionId}.aliyuncs.com`;

  ecsClient = new Ecs.default(apiConfig);
  console.log(`✅ 阿里云 ECS 客户端初始化完成 (Region: ${config.aliyun.regionId})`);
}

/**
 * 被删除的实例 ID 集合 (不再重试)
 */
const deletedInstances = new Set();

/**
 * 正在重启中的实例 (防止重复触发)
 */
const restartingInstances = new Set();

/**
 * 获取实例状态
 * @param {string} instanceId 
 * @returns {Promise<{status: string|null, exists: boolean}>}
 */
async function getInstanceStatus(instanceId) {
  try {
    const Ecs = require('@alicloud/ecs20140526');
    const request = new Ecs.DescribeInstancesRequest({
      regionId: config.aliyun.regionId,
      instanceIds: JSON.stringify([instanceId])
    });

    const response = await ecsClient.describeInstances(request);
    const instances = response.body?.instances?.instance || [];

    if (instances.length === 0) {
      return { status: null, exists: false };
    }

    return { status: instances[0].status, exists: true };
  } catch (error) {
    console.error(`获取实例 ${instanceId} 状态失败:`, error.message);
    // 如果是实例不存在的错误
    if (error.message?.includes('InvalidInstanceId.NotFound')) {
      return { status: null, exists: false };
    }
    throw error;
  }
}

/**
 * 启动实例
 * @param {string} instanceId 
 */
async function startInstance(instanceId) {
  const Ecs = require('@alicloud/ecs20140526');
  const request = new Ecs.StartInstanceRequest({
    instanceId: instanceId
  });

  await ecsClient.startInstance(request);
  console.log(`📤 已发送启动实例请求: ${instanceId}`);
}

/**
 * 延时函数
 * @param {number} ms 
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 获取当前时间字符串
 */
function getNow() {
  return new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
}

/**
 * 发送 webhook 通知
 * @param {string} templateName - 模板名称
 * @param {object} params - 参数
 */
async function sendWebhook(templateName, params = {}) {
  if (!config.webhook?.enabled) return;

  const template = config.webhook.templates?.[templateName];
  if (!template) {
    console.log(`⚠️ Webhook 模板 ${templateName} 不存在`);
    return;
  }

  // 替换消息模板中的参数
  let message = template;
  params.time = getNow();
  for (const [key, value] of Object.entries(params)) {
    message = message.replace(new RegExp(`\\{${key}\\}`, 'g'), value);
  }

  // 构建 URL
  let url = config.webhook.urlTemplate;
  // 替换 URL 中的固定参数
  for (const [key, value] of Object.entries(config.webhook.urlParams || {})) {
    url = url.replace(new RegExp(`\\{${key}\\}`, 'g'), value);
  }
  // 替换消息
  url = url.replace('{MESSAGE}', encodeURIComponent(message));

  try {
    await httpGet(url);
    console.log(`📨 Webhook 通知已发送: ${templateName}`);
  } catch (error) {
    console.error(`❌ Webhook 发送失败: ${error.message}`);
  }
}

/**
 * HTTP GET 请求
 * @param {string} url 
 */
function httpGet(url) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    const req = client.get(url, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(data);
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${data}`));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(10000, () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });
  });
}

/**
 * 尝试重启单个实例
 * @param {string} instanceId 
 * @param {boolean} fromEmailTrigger - 是否来自邮件触发
 */
async function tryRestartInstance(instanceId, fromEmailTrigger = false) {
  // 检查是否已被标记为删除
  if (deletedInstances.has(instanceId)) {
    console.log(`⏭️ 实例 ${instanceId} 已被删除，跳过`);
    return;
  }

  // 检查是否正在重启中
  if (restartingInstances.has(instanceId)) {
    console.log(`⏭️ 实例 ${instanceId} 正在重启中，跳过重复触发`);
    return;
  }

  restartingInstances.add(instanceId);
  console.log(`🔄 开始重启流程: ${instanceId} (来源: ${fromEmailTrigger ? '邮件触发' : '定时检测'})`);

  try {
    let retryCount = 0;
    const maxRetries = 30; // 最多重试30次，约10分钟

    while (retryCount < maxRetries) {
      // 检查实例状态
      const { status, exists } = await getInstanceStatus(instanceId);

      if (!exists) {
        console.log(`❌ 实例 ${instanceId} 不存在或已被删除`);
        deletedInstances.add(instanceId);
        await sendWebhook('onInstanceDeleted', { instanceId });
        return;
      }

      if (status === 'Running') {
        console.log(`✅ 实例 ${instanceId} 已在运行中`);
        if (retryCount > 0) {
          // 说明是我们重启成功的
          await sendWebhook('onRestartSuccess', { instanceId });
        }
        return;
      }

      console.log(`📊 实例 ${instanceId} 当前状态: ${status}`);

      // 只有在 Stopped 状态才能启动
      if (status === 'Stopped') {
        try {
          await startInstance(instanceId);
        } catch (error) {
          console.error(`启动实例失败: ${error.message}`);
        }

        // 启动后等待检查
        console.log(`⏳ 等待 ${config.timing.postStartCheckDelaySec}s 后检查状态...`);
        await sleep(config.timing.postStartCheckDelaySec * 1000);

        // 检查状态
        const checkResult = await getInstanceStatus(instanceId);
        if (checkResult.status === 'Running') {
          console.log(`✅ 实例 ${instanceId} 启动成功！`);
          await sendWebhook('onRestartSuccess', { instanceId });
          return;
        }
      } else {
        // Starting, Stopping 等中间状态，等待一段时间
        console.log(`⏳ 实例处于 ${status} 状态，等待...`);
      }

      retryCount++;
      console.log(`⏳ 等待 ${config.timing.retryIntervalSec}s 后重试 (${retryCount}/${maxRetries})...`);
      await sleep(config.timing.retryIntervalSec * 1000);
    }

    console.log(`⚠️ 实例 ${instanceId} 重启超过最大重试次数`);
  } finally {
    restartingInstances.delete(instanceId);
  }
}

/**
 * 处理邮件触发的重启请求
 */
async function handleEmailTrigger() {
  console.log('\n📧 收到邮件触发，开始处理...');
  console.log(`⏳ 等待 ${config.timing.shutdownNoticeDelaySec}s 后开始重启流程...`);

  // 发送收到预告的通知
  await sendWebhook('onShutdownNotice', {
    instanceIds: config.aliyun.instanceIds.join(', ')
  });

  // 等待指定时间（阿里云邮件通知后5分钟才关闭实例）
  await sleep(config.timing.shutdownNoticeDelaySec * 1000);

  // 对所有实例尝试重启
  const promises = config.aliyun.instanceIds.map(id => 
    tryRestartInstance(id, true).catch(err => 
      console.error(`处理实例 ${id} 时出错:`, err.message)
    )
  );

  await Promise.all(promises);
  console.log('📧 邮件触发处理完成\n');
}

/**
 * 定时状态检查
 */
async function periodicStatusCheck() {
  console.log('\n🔍 执行定时状态检查...');

  for (const instanceId of config.aliyun.instanceIds) {
    if (deletedInstances.has(instanceId)) {
      continue;
    }

    try {
      const { status, exists } = await getInstanceStatus(instanceId);

      if (!exists) {
        console.log(`❌ 实例 ${instanceId} 已被删除`);
        deletedInstances.add(instanceId);
        await sendWebhook('onInstanceDeleted', { instanceId });
        continue;
      }

      if (status === 'Running') {
        console.log(`✅ 实例 ${instanceId} 运行正常`);
      } else {
        console.log(`⚠️ 实例 ${instanceId} 状态异常: ${status}`);
        await sendWebhook('onOfflineDetected', { instanceId });
        // 异步启动重启流程，不阻塞检查其他实例
        tryRestartInstance(instanceId, false).catch(err => 
          console.error(`重启实例 ${instanceId} 失败:`, err.message)
        );
      }
    } catch (error) {
      console.error(`检查实例 ${instanceId} 状态失败:`, error.message);
    }
  }

  console.log('🔍 定时检查完成\n');
}

/**
 * 启动 HTTP 服务器
 */
function startHttpServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);

    // 只响应配置的路径
    if (req.method === 'GET' && url.pathname === config.server.path) {
      console.log(`📥 收到触发请求: ${req.socket.remoteAddress} -> ${url.pathname}`);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK - Restart triggered');

      // 异步处理，不阻塞响应
      handleEmailTrigger().catch(err => 
        console.error('处理邮件触发时出错:', err)
      );
    } else if (req.method === 'GET' && url.pathname === '/health') {
      // 健康检查端点
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        instances: config.aliyun.instanceIds.length,
        deletedInstances: Array.from(deletedInstances),
        restartingInstances: Array.from(restartingInstances)
      }));
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    }
  });

  server.listen(config.server.port, config.server.host, () => {
    console.log(`🚀 HTTP 服务器已启动: http://${config.server.host}:${config.server.port}`);
    console.log(`📍 触发路径: ${config.server.path}`);
    console.log(`💊 健康检查: /health`);
  });
}

/**
 * 主函数
 */
async function main() {
  console.log('='.repeat(50));
  console.log('阿里云抢占式实例自动重启服务');
  console.log('='.repeat(50));
  console.log(`📅 启动时间: ${getNow()}`);
  console.log(`📋 监控实例数: ${config.aliyun.instanceIds.length}`);
  console.log(`⏱️  关机预告延迟: ${config.timing.shutdownNoticeDelaySec}s`);
  console.log(`⏱️  重试间隔: ${config.timing.retryIntervalSec}s`);
  console.log(`⏱️  启动后检查延迟: ${config.timing.postStartCheckDelaySec}s`);
  console.log(`⏱️  定时检查间隔: ${config.timing.statusCheckIntervalMin}min`);
  console.log('='.repeat(50));

  // 初始化阿里云客户端
  await initAliyunClient();

  // 启动 HTTP 服务器
  startHttpServer();

  // 启动时先检查一次状态
  await periodicStatusCheck();

  // 设置定时检查
  const checkIntervalMs = config.timing.statusCheckIntervalMin * 60 * 1000;
  setInterval(() => {
    periodicStatusCheck().catch(err => 
      console.error('定时检查出错:', err)
    );
  }, checkIntervalMs);

  console.log(`\n⏰ 定时检查已启动，间隔 ${config.timing.statusCheckIntervalMin} 分钟`);
}

// 启动
main().catch(err => {
  console.error('启动失败:', err);
  process.exit(1);
});

