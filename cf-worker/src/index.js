/**
 * Cloudflare Worker - 阿里云抢占式实例邮件监听
 * 
 * 功能：监听邮件，当标题包含 "Preemptible" 或 "抢占" 时触发指定 webhook
 * 
 * 环境变量：
 * - WEBHOOK_URL: 触发的 webhook 地址
 * - FORWARD_TO: (可选) 转发邮件到的地址
 */

export default {
  /**
   * 邮件处理入口
   * @param {EmailMessage} message - Cloudflare Email 消息对象
   * @param {Env} env - 环境变量
   * @param {ExecutionContext} ctx - 执行上下文
   */
  async email(message, env, ctx) {
    const subject = message.headers.get("subject") || "";
    const from = message.from || "";
    const to = message.to || "";
    const date = message.headers.get("date") || new Date().toISOString();

    console.log(`收到邮件: from=${from}, to=${to}, subject=${subject}`);

    // 检查邮件标题是否包含关键词 (不区分大小写)
    const keywords = /Preemptible|抢占/i;
    const isMatched = keywords.test(subject);

    if (isMatched) {
      console.log("邮件标题匹配抢占式实例关机通知，触发 webhook...");

      if (!env.WEBHOOK_URL) {
        console.error("错误：未配置 WEBHOOK_URL 环境变量");
        return;
      }

      // 构造 webhook 请求
      const payload = {
        event: "preemptible_instance_shutdown_notice",
        subject: subject,
        from: from,
        to: to,
        date: date,
        timestamp: Date.now()
      };

      try {
        // 发送 GET 请求触发 webhook (兼容简单的 GET 触发器)
        const webhookUrl = new URL(env.WEBHOOK_URL);
        webhookUrl.searchParams.set("event", "shutdown_notice");
        webhookUrl.searchParams.set("ts", Date.now().toString());

        const response = await fetch(webhookUrl.toString(), {
          method: "GET",
          headers: {
            "User-Agent": "Cloudflare-Email-Worker/1.0"
          }
        });

        if (response.ok) {
          console.log(`Webhook 触发成功: ${response.status}`);
        } else {
          console.error(`Webhook 触发失败: ${response.status} ${response.statusText}`);
        }
      } catch (error) {
        console.error(`Webhook 请求异常: ${error.message}`);
      }
    } else {
      console.log("邮件标题不匹配，跳过处理");
    }

    // 可选：转发邮件到指定地址
    if (env.FORWARD_TO) {
      try {
        await message.forward(env.FORWARD_TO);
        console.log(`邮件已转发至: ${env.FORWARD_TO}`);
      } catch (error) {
        console.error(`邮件转发失败: ${error.message}`);
      }
    }
  }
};

