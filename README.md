# 顺风耳 · 飞书智能语音消息助手（MVP）

> 一句话：把飞书里"智能体 + 真人 + 单聊 + 群聊"的所有消息按**红绿灯语义**重新调度——
> 🔴 红灯立即处理（打断播报 + 桌面确认卡片）、🟡 黄灯待沟通（句间插播）、🟢 绿灯可稍后（走马灯轮播）、⚫ 熄灯静默入库；
> 桌面右下角还有一个**会眨眼、会说话、举着红绿灯的助手形象**（可换自定义 PNG/GIF）。
> 全程跑在你自己的电脑上，通过官方 **`@larksuite/cli`（lark-cli）** 接入飞书，不新建任何服务端。

---

## 0. 30 秒看到效果（无需飞书权限，离线回放）

```bash
cd shunfenger
npm install                          # 首次运行：安装 edge-tts 神经网络语音依赖
node src/main.mjs --source mock --speed 1
```

会用 `mock/demo.ndjson` 里的 15 条仿真消息（含 CI 机器人、日报智能体、领导单聊、告警群批量掉线）
按真实节奏回放，你会**看到**桌面右下角的助手形象举灯变色、走马灯滚动，**听到**：走马灯轮播 → 黄灯插播 → **红灯把正在播的话直接掐断并弹出确认卡片**（点"已处理/稍后"会写台账记响应耗时）。

不想出声只看分类：加 `--no-tts`。不要桌面形象：加 `--no-mascot`。快速过一遍：加 `--speed 8`。
只看形象动画：`node tools/mascot-preview.mjs`（加 `--hold` 停在红灯卡片体验点击闭环）。

---

## 0.5 菜单栏图标（主交互，无弹窗）

启动后菜单栏（Mac 右上角 / Windows 右下角）出现小圆点图标，颜色随最高紧急级别变化。点图标弹出仿飞书未读列表的下拉：按红/黄/绿/熄分区、按会话聚合，每行一个 🔊 按钮（合并播报这个会话的未读），红灯会话多一个"✓确认"。红灯黄灯到达直接语音念，绿灯熄灯只攒着，点了才播。Electron 实现，双平台一致；Electron 不可用时自动退回浏览器面板（http://127.0.0.1:7788），或加 `--no-tray` 强制浏览器模式。
启动时自动以本人身份扫描最近 24 小时消息预填列表（需 `lark-cli auth login`，`--no-backlog` 关闭；飞书未开放真实未读数，口径为最近消息）。

## 1. 接入真实飞书

### 1.1 装 CLI（官方包，注意不是 npm 上那个 2017 年的同名废弃包）

```powershell
npx @larksuite/cli@latest install     # 或全局：npm i -g @larksuite/cli
lark-cli -v                           # 期望 v1.0.100+
lark-cli doctor                       # 自检：配置 / 授权 / 连通性
```

### 1.2 建应用 + 授权

1. 飞书开放平台建一个**企业自建应用**，拿到 App ID / App Secret。
2. 绑定到 CLI：
   ```powershell
   lark-cli config init                    # 交互式填 app-id / app-secret / brand(feishu)
   # 或（本机已有 Agent 上下文时）：
   lark-cli config bind --identity bot-only     # 更安全，仅机器人身份
   lark-cli config bind --identity user-default # 需要读你个人单聊时用
   ```
3. 机器人身份授权（事件流必需）+ 用户身份授权（轮询补盲必需）：
   ```powershell
   lark-cli auth status
   lark-cli auth login        # Device Flow，浏览器扫码，以"你的身份"操作
   lark-cli whoami
   ```
4. **把机器人拉进你要监听的群**（这是实时通道的硬前提：机器人只能收到「它所在群」和「发给它的单聊」的消息）。

### 1.3 申请权限（在开放平台后台勾选，等管理员审批）

| 用途 | 权限 scope | 说明 |
|---|---|---|
| 实时收单聊消息 | `im:message.p2p_msg:readonly` | 发给机器人的单聊 |
| 实时收群内 @机器人 | `im:message.group_at_msg:readonly` | |
| 实时收群内**全部**消息 | `im:message.group_msg.include_bot:read` | **含其他智能体的消息**，这是"智能体/真人"分维的关键 |
| 用户身份读会话列表 | `im:chat:readonly` | 轮询补盲用 |
| 用户身份读消息 | `im:message:readonly` | 轮询补盲用 |
| 写台账到多维表格 | `base:record:retrieve`（读写） | 可选 |

> `im:message.group_msg`（不带 include_bot 的那个）属**敏感权限**，审批链更长。
> 3 天工期内的稳妥做法：**只用 include_bot:read + 把机器人拉进 3~5 个重灾群**，演示效果完全够。

### 1.4 跑起来

```powershell
node src/main.mjs --source event     # 只走实时事件流（bot 身份，延迟秒级）
node src/main.mjs --source poll      # 只走用户身份轮询（覆盖个人单聊，延迟 ~45s）
node src/main.mjs --source all       # 双通道合并去重（推荐日常使用）
node src/main.mjs --source all --duration 30m
```

---

## 2. 架构（四层，全是本地进程，消息不出本机）

```
┌─ 通道A 实时 ────────────────────────────────────────────────┐
│ lark-cli event consume im.message.receive_v1  → NDJSON 流   │  bot 身份，秒级
│ （CLI 自带 event bus 守护进程，无需自己写 WebSocket 服务）    │
└──────────────────────────┬──────────────────────────────────┘
                           │  归一化 NormalizedMessage（按 message_id 去重）
┌─ 通道B 补盲 ──────────────┴──────────────────────────────────┐
│ lark-cli im +chat-list --as user --types=p2p,group           │  user 身份，45s 轮询
│              --exclude-muted --sort=active_time              │
│ lark-cli im +chat-messages-list --chat-id X --start <ISO>    │
│ lark-cli im +messages-read-status   ← 判断"我是不是已经读过"  │
└──────────────────────────┬──────────────────────────────────┘
                           ▼
              ┌─ 分类器 classify.mjs ─┐   规则引擎（零延迟、可解释）
              │ 6 个维度打分 → P0~P3 │   + 会话级 floor/cap 兜底
              └──────────┬───────────┘   + 可选 LLM 语义增强
                         ▼
              ┌─ 播报调度 announcer.mjs ────────────────┐
              │ P0 → speaker.interrupt() 掐断当前 TTS   │
              │ P1 → 句间插入队首                       │
              │ P2 → 缓冲区，每 10s 合并成一段走马灯轮播 │
              │ P3 → 不发声，仅台账                     │
              └──────────┬──────────────────────────────┘
                         ▼
        ┌────────────────┼─────────────────┐
        ▼                ▼                 ▼
  tts.mjs (SAPI)   notify.mjs (气泡)   ledger.mjs
  离线中文语音      Windows 桌面通知     data/ledger.ndjson
  Huihui/Kangkang                        + lark-cli base
                                           +record-batch-create
                                           → 多维表格消息台账
```

**用到的 lark-cli 能力（全部本机实测存在）**

| 命令 | 作用 |
|---|---|
| `event consume im.message.receive_v1` | 实时消息流，输出 NDJSON，支持 `--max-events/--timeout/--jq` |
| `event schema im.message.receive_v1` | 事件字段：`chat_type`(p2p/group)、**`sender_type`(user/bot)**、`mentions[]`、`content`(已渲染成可读文本) |
| `im +chat-list --types=p2p,group --exclude-muted` | 用户身份枚举会话，自动尊重你自己的免打扰设置 |
| `im +chat-messages-list --start <ISO> --order asc` | 增量补盲拉取 |
| `im +messages-read-status --message-ids om_..` | 已读/未读判定 |
| `im +messages-mget` | 批量补发送人姓名（CLI 自动格式化） |
| `im +chat-members-list` | 群成员分 `users[]` / `bots[]` 两桶 → 识别群里有几个智能体 |
| `im +messages-search` | "今天有谁提过 XX"回溯 |
| `im +flag-create` | 把 AI 判定为重要的消息自动加书签 |
| `im +messages-send` / `+messages-reply` | 语音助手回写、发每日摘要卡片 |
| `base +record-batch-create` | 消息台账写进多维表格 |

---

## 3. 红绿灯语义与桌面助手形象（v2 已实现，演示最出彩的部分）

### 3.1 四色语义（配置里写 RED/YELLOW/GREEN/OFF 或 P0~P3 都认）

| 灯 | 语义 | 语音行为 | 桌面行为 | 台账动作 |
|---|---|---|---|---|
| 🔴 RED | 需要**立即处理回复** | 打断当前播报（真 barge-in） | 形象举红灯急促闪烁 + 弹确认卡片（已处理/稍后） | 记点击动作 + **响应耗时(秒)** |
| 🟡 YELLOW | 需要**进一步沟通** | 句间插播，不打断 | 举黄灯 + 进待办列表（双击形象清空） | 记"待沟通" |
| 🟢 GREEN | 可稍后看的**非重要信息** | 合并成 digest 走马灯轮播 | 举绿灯 + 字幕条滚动 | 记"走马灯" |
| ⚫ OFF | 噪音/智能体轰炸 | 不播（免打扰） | 熄灯 | 静默入库可回溯 |

### 3.2 桌面形象（`desktop/mascot.ps1`，WinForms+GDI+，零第三方依赖）

- **内置机器人**：会眨眼、说话时嘴动、头顶灯珠呼吸/急促闪烁、胸口灯牌显示中文灯名；
- **自定义形象**：`config.mascot.avatar.path` 放 PNG/**GIF 动图**都行，或右键形象→取消自定义；
- **舱体模式 pod:true**（整窗不透明，任何桌面合成器都稳）/ `--no-pod` 镂空模式（透明键裁轮廓）；
- **走马灯字幕条**：听不清时看得到，超长文本自动滚动；emoji 自动过滤（GDI+ 无 emoji 字形防豆腐块）；
- **红灯确认卡片**：`已处理 / 稍后` 两键，点击回传 Node 写台账（响应耗时闭环）；
- 可拖动、位置记忆、右键菜单（切字幕/换形象/隐藏/退出）、常驻置顶；
- **DPI 感知**：进程级 PerMonitorV2，125%/150% 缩放下位置尺寸自动换算（否则窗口会被系统位图虚拟化推出屏幕外，表现为"窗口不绘制"——踩过并已修）；
- 通信协议：stdin/stdout JSON 行（light/marquee/speaking/pending/card/config/hide/show/quit），Node 侧 `src/mascot.mjs` 桥接，形象进程挂了自动降级为纯语音，不影响主流程。

| 🟢 绿灯+走马灯 | 🟡 黄灯+待办插播 | 🔴 红灯+确认卡片 |
|---|---|---|
| ![green](desktop/shot-green-marquee.png) | ![yellow](desktop/shot-yellow.png) | ![red](desktop/shot-red-card.png) |

---

## 4. 配置（`config.json`)

| 段 | 作用 | 举例 |
|---|---|---|
| `me.openIds/names` | "我"是谁，用于判定 @我 | `["ou_xxx"]` |
| `keywords.red/yellow/noise` | 红绿灯关键词 | `立刻/批量掉线` → 红灯；`帮忙看下/今天` → 黄灯；`收到/666/[表情]` → 噪音 |
| `sender.*` | 各维度权重 | `p2pBonus 18`、`mentionMeBonus 26`、`botPenalty -12`、`vipBonus 15` |
| `thresholds` | 分数 → 红绿灯 | `RED:102 / YELLOW:42 / GREEN:8`（已按真实消息流校准） |
| `chats` | **按会话精细策略** | `{"oc_告警群":{"floor":"P1","weight":12}}`、`{"oc_摸鱼群":{"cap":"P3"}}`、`{"oc_智能体群":{"muteBots":true}}` |
| `groups` | 按群名模糊匹配 | `{"match":"告警","floor":"P1"}` |
| `digest` | 走马灯节奏 | `intervalMs 10000`、`maxItems 5` |
| `tts` | 语音引擎/音色/语速/话术模板 | `Microsoft Huihui Desktop`，rate 2 |
| `ledger.baseToken/tableId` | 台账落哪张多维表格 | 留空则只落本地 |
| `mascot.*` | 桌面形象开关/形象/舱体模式/位置/走马灯时长/黄灯待办 TTL/卡片超时 | `pod:true`、`marqueeMs:9000`、`avatar.path:""`（空=内置机器人） |

**打分示例（跑 `--source mock --no-tts` 可看到每条的完整判定链）**

| 消息 | 打分 | 结果 |
|---|---|---|
| 智能体推送群里 CI 机器人报构建成功 | −12 智能体 −40 该群智能体降噪 −6 未@我 +8 信息量 = **−50** | ⚫ 熄灯静默 |
| 摸鱼群"下午茶拼单 哈哈哈" | +10 真人 −55 噪音词 −6 未@我 = **−51** | ⚫ 熄灯（且该群 cap=熄灯） |
| 项目群同事聊联调环境 | +10 +22(黄灯词) +8 = **40** | 🟢 绿灯走马灯 |
| 领导单聊 @我"投产报告今天下班前给我" | +18 单聊 +10 +26 @我 +15 VIP +22 +8 = **99** | 🟡 黄灯插播 |
| 告警值班群"批量掉线 300 台，立刻排查" | +10 +80(红灯词) +12 会话权重 +8 = **110** | 🔴 **红灯打断播报+确认卡片** |
| 客户群告警智能体"车辆离线告警" | −12 +80 +10 +8 = **86** | 🟡 黄灯（智能体自动降一档） |

---

## 5. 目录

```
shunfenger/
├── README.md              本文件
├── config.json            全部策略配置（改这个就够，不用动代码）
├── mock/demo.ndjson       15 条仿真消息，离线演示 & 回归测试用
├── data/                  运行产物：ledger.ndjson 台账、run-mock.log
├── desktop/
│   ├── mascot.ps1         桌面助手形象（红绿灯+机器人+走马灯+确认卡片，WinForms+GDI+）
│   └── shot-*.png         实机截图（绿/黄/红三态）
├── tools/mascot-preview.mjs  形象独立演示（GREEN→说话→YELLOW→RED卡片→OFF）
└── src/
    ├── main.mjs           编排入口 + 控制台 UI + 统计
    ├── ingest.mjs         三个来源：event / poll / mock，统一归一化
    ├── lark.mjs           lark-cli 封装（一次性命令 + 长驻事件流）
    ├── classify.mjs       多维分类器（规则引擎 + 话术渲染）
    ├── announcer.mjs      优先级调度：走马灯 / 插播 / 紧急打断
    ├── tts.mjs            Windows SAPI 语音（离线），interrupt() 即打断
    ├── notify.mjs         Windows 桌面气泡通知
    ├── mascot.mjs         桌面形象桥接（spawn mascot.ps1，JSON 行协议，失败自动降级）
    └── ledger.mjs         消息台账：本地 NDJSON + 多维表格
```

---

## 6. 命令行

```
--source mock|event|poll|cloud|all   消息来源（默认 mock；cloud=纯云端指令执行端）
--config <path>                配置文件（默认 config.json）
--mock <path>                  mock 回放文件（默认 mock/demo.ndjson）
--speed <n>                    mock 回放倍速
--duration <30s|5m>            到点自动退出并打印统计（录像/演示必备）
--no-tts                       静音，只看分类与调度
--no-mascot                    不拉起桌面形象（纯控制台/语音）
--quiet                        不打印判定链
```

---

## 7. 已知边界（诚实说明，别在答辩时被问倒）

1. **机器人只能看见"它所在群 + 发给它的单聊"**。人和人之间的单聊，事件流看不到 → 靠通道B（用户身份轮询）补，延迟从秒级降到 ~45s。
2. `im.message.receive_v1` 的 AUTH 类型只有 **bot**，没有 user，所以"用户身份的实时推送"这条路在飞书侧目前不存在，轮询是唯一解。
3. `im:message.group_msg` 是**敏感权限**，需企业管理员审批；只申请 `include_bot:read` 版本更容易过。
4. **TTS 用 Windows SAPI**（Huihui / Kangkang / Yaoyao，本机实测可用、纯离线）。edge-tts 音质更好但需要外网，公司代理受限时会失败——所以默认走 SAPI。播报文本与桌面字幕/卡片会自动过滤 emoji（SAPI 念不出、GDI+ 没字形）。
5. 每句话起一个 PowerShell 子进程，冷启动约 200~300ms。走马灯"合并成一段再播"的设计正好把这个开销摊薄。二期可换常驻 worker 进程 + `SpeakAsyncCancelAll()` 做真·零延迟 barge-in。
6. **跨平台**：Windows 与 macOS 均支持。语音默认 edge-tts 神经网络音色（晓晓），断网自动切系统离线语音（Windows SAPI / macOS say）；播放用系统自带组件（afplay/MediaPlayer），无需额外装播放器。桌面悬浮形象仅 Windows（WinForms），macOS 用系统通知横幅替代。
7. **合规**：消息内容只在本机处理；写进台账/多维表格的是**摘要（截断 60 字）**；演示视频一律用 `mock` 数据或自建测试群，不出现真实客户名、车牌、VIN、手机号。

---

## 8. 二期路线（决赛 PPT 里当"演进规划"讲）

| 阶段 | 增量 | 用到的飞书能力 |
|---|---|---|
| 二期 | 常驻托盘 + 形象皮肤市场（部门吉祥物 GIF） | `im +flag-create` 一键收藏 |
| 二期 | LLM 语义分级替代关键词（豆包 / 火山方舟 OpenAI 兼容端点） | `config.llm.*` 已预留开关 |
| 三期 | 每天 18:00 自动发"今日消息复盘卡片"到我自己的单聊 | `im +messages-send` 交互卡片 |
| 三期 | 语音回话："帮我回张工，收到，10 分钟后看" | ASR + `im +messages-reply` |
| 三期 | 与"报文医生"联动：告警群消息直接触发协议诊断 | 案例一的诊断能力 |
| 四期 | 团队版：把个人规则沉淀成部门共享规则表 | 多维表格 + `base +record-search` |
