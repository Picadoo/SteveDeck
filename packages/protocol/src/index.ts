/**
 * @mcbot/protocol
 * 客户端（Tauri 桌面/安卓）与引擎（Node）之间的通信契约。
 * 单一事实源：事件名、命令、负载与状态结构都定义在此，两端共同 import。
 */

// v2: 新增 dig/place/craft/interact/note/stop 动作、food_below/mob_nearby/damage 触发器、
//     goto_location 到达链、AI 生成 warnings 字段。约定：动作/触发器/接口形状变化必须升此号，
//     UI 据此对比 engine:info 提示「引擎旧于客户端」。
export const PROTOCOL_VERSION = 2;

// ==================== 基础类型 ====================

export type BotId = string;

/** 机器人正版/离线登录方式 */
export type McAuth = "offline" | "microsoft";

/** 可开关的功能模块标识（与引擎 MODULE_TOGGLE 处理器的 case 集合一一对应；
 *  scheduler 不在此列——它走 MODULE_ACTION 的 scheduler:add/remove/list，没有开关语义） */
export type ModuleName =
  | "combat"
  | "fishing"
  | "automine"
  | "auto_farm"
  | "mob_hunter"
  | "trash_cleaner"
  | "follow"
  | "auto_use"
  | "auto_chat"
  | "player_watch";

/** 创建机器人时的输入 */
export interface BotConfigInput {
  /** 机器人登录 MC 用的用户名（同时作为展示标识） */
  username: string;
  host: string;
  port?: number;
  version?: string;
  auth?: McAuth;
  /** 登录服需要的 /login 密码（可选） */
  loginPassword?: string;
  /**
   * 登录指令模板（离线登录服用，可选）。默认 "/login {password}"。
   * {password}/{username} 会被替换；模板里没写 {password} 时密码自动追加在末尾。
   * 适配 /l、/login、AuthMe 变体等各种离线服登录指令。
   */
  loginCommand?: string;
  /** 服务器备注/别名，界面优先显示它而非 IP（IP 容易忘） */
  note?: string;
  settings?: BotSettings;
}

/** 持久化的机器人配置（含运行设置）。loginPassword 仅在「存储」层保留——写入登录用，绝不回传前端。 */
export interface BotConfig extends Required<Pick<BotConfigInput, "username" | "host">> {
  id: BotId;
  port: number;
  version: string;
  auth: McAuth;
  loginPassword?: string;
  loginCommand?: string;
  note?: string;
  settings: BotSettings;
}

/**
 * BOT_CONFIG 命令的回传响应（读回前端用，编辑表单回填）。
 * API-10：刻意 Omit 掉明文 loginPassword（开源后明文回传属泄露），改用布尔 hasLoginPassword 表示「是否已设密码」，
 * 前端据此决定占位提示；真正的密码只存在于引擎存储层（BotConfig），不出网。
 */
export type BotConfigResponse = Pick<
  BotConfig,
  "username" | "host" | "port" | "version" | "auth" | "loginCommand" | "note" | "settings"
> & {
  /** 是否已保存登录密码（不回传明文）。前端用它决定密码框占位文案与是否提交新密码。 */
  hasLoginPassword?: boolean;
};

/** 机器人运行设置（各模块开关与参数、定时任务、地点等） */
export interface BotSettings {
  /** 是否随引擎启动；默认开启，可设 false 保持手动启动。 */
  autoStart?: boolean;
  /** 是否自动重连（默认 true）。关闭后断线不再自动重连。 */
  autoReconnect?: boolean;
  /** 基础重连间隔(秒)，默认 5；之后 ×1.5 指数退避到上限 ×10。 */
  reconnectDelay?: number;
  /** 最大重连次数，0 或未设 = 无限（7×24 挂机默认无限；ban/白名单等不可恢复断开仍自动停）。 */
  maxReconnectAttempts?: number;
  /** Forge/FML 模组服：现已在连接时自动识别（ping 探测 + 被踢自动切换），此字段仅作旧配置/API 强制开启兼容保留。 */
  forge?: boolean;
  /** Forge 模组列表（modid+version）；通常自动探测，手填作为兜底。 */
  forgeMods?: { modid: string; version: string }[];
  /** 直接坐标包移动：模组服里 mineflayer 物理算不动走不了路时开启，改为直接发位置包（像 MCC）。 */
  rawMove?: boolean;
  viewDistance?: "far" | "normal" | "short" | "tiny" | number;
  /**
   * 轻量假人模式（氛围组/批量挂机）：只保留连接、自动注册/登录、防挂机踢，
   * 不挂载功能模块、不加载寻路插件——单只内存/CPU 压到最低，方便批量。
   */
  lite?: boolean;
  /** 防挂机踢（微动保活）：普通模式按需开启，lite 假人默认开启（设 false 可关闭）。 */
  antiAfk?: boolean;
  /** 群组服（BungeeCord/Velocity）被切回大厅或子服重启后自动执行的指令（如 /server survival）。 */
  rejoinCommand?: string;
  /**
   * 首次进服注册指令模板（AuthMe 类登录服）：{password}/{username} 占位替换。
   * 发送一次后引擎置 registered=true，之后每次进服走 loginCommand。
   */
  registerCommand?: string;
  /** 已发送过注册指令（引擎自动维护，不要手填） */
  registered?: boolean;
  /** 寻路是否允许破坏方块。默认 false（多数服务器地图受保护，挖不动会卡路径）。 */
  allowDig?: boolean;
  /** 复活后自动执行的指令（如 /back、/spawn），用于多世界 RPG 服回到原处。 */
  respawnCommand?: string;
  /** 死亡后自动寻路走回死亡点（在 respawnCommand 之后执行）。模组服寻路可能因 varint 失效。默认 false。 */
  returnOnDeath?: boolean;
  combat?: boolean;
  combatConfig?: CombatConfig;
  fishing?: boolean;
  fishingMode?: string;
  /** 手动暂停钓鱼时，重连不恢复服务器定制自动钓鱼。 */
  fishingAutoStartPaused?: boolean;
  particleObserve?: boolean;
  autoMine?: { active: boolean; config?: Record<string, unknown> };
  autoFarm?: Record<string, unknown>;
  mobHunter?: { active: boolean; config?: Record<string, unknown> };
  follow?: { active: boolean; config?: Record<string, unknown> };
  trash_cleaner?: { active: boolean; items?: string[] };
  autoChat?: { active: boolean; config?: Record<string, unknown> };
  playerWatch?: { active: boolean; config?: Record<string, unknown> };
  schedules?: Schedule[];
  savedLocations?: SavedLocation[];
  activeScript?: string | null;
  /** 通用消息监听规则（每服务器可定制的聊天正则统计） */
  monitorRules?: MonitorRule[];
  /** 显式启用的规则包 id 列表 */
  rulePackIds?: string[];
  /** 对该机器人禁用的规则包 id 列表（即使 matchHost 命中也不自动生效） */
  disabledRulePackIds?: string[];
  /** 自动使用：条件→使用物品（玩家自配规则，auto-eat 为默认规则） */
  autoUse?: { active: boolean; rules?: AutoUseRule[] };
  [key: string]: unknown;
}

export interface CombatConfig {
  enabled: boolean;
  range: number;
  maxTargets: number;
  antiKb: boolean;
  attackPlayers: boolean;
  attackMobs: boolean;
}

export interface Schedule {
  time: string; // "HH:MM"
  command: string;
}

/** 通用消息监听：一条正则统计规则 */
export interface MonitorRule {
  id: string;
  label: string;
  enabled: boolean;
  /** 正则（对去色码后的纯文本匹配），含捕获组 */
  pattern: string;
  /** 取第几个捕获组作为「分类键」（如物品名）；设了就按键分组统计（各键各自累计） */
  keyGroup?: number;
  /** 取第几个捕获组作为值（默认 1） */
  valueGroup?: number;
  /** 是否把捕获值解析为数字（支持 万/亿/兆/万亿 + 逗号） */
  numberMode: boolean;
  /** 聚合方式：sum 累加 / count 计次 / last 取最新 / max 峰值 / rate 速率 */
  agg: "sum" | "count" | "last" | "max" | "rate";
  /** 是否持久化累计统计到引擎数据目录（跨重启保留） */
  persist?: boolean;
  /** 运行时来源标记：非空说明来自已激活的规则包（不会存进机器人手动规则列表） */
  sourcePackId?: string;
}

/** 自动使用：一条「条件 → 使用物品」规则 */
export interface AutoUseRule {
  id: string;
  enabled: boolean;
  trigger:
    | { type: "food_below"; value: number }
    | { type: "health_below"; value: number }
    | { type: "effect_missing"; effect: string; minRemainSec?: number }
    | { type: "interval"; everySec: number }
    | { type: "mob_near"; range?: number; keyword?: string };
  match: { by: "name" | "category" | "displayName" | "slot"; value: string | number };
  method: "air" | "sneak_air" | "block" | "entity";
  cooldownSec?: number;
}

/** 按分类键细分的一项统计 */
export interface MonitorKeyStat {
  count: number;
  total: number;
  last: number | string | null;
  max: number | null;
}

/** 某条监听规则的实时统计 */
export interface MonitorStat {
  count: number;
  total: number;
  last: number | string | null;
  max: number | null;
  perMin: number;
  /** 按分类键(keyGroup)细分（如各物品名各自的数量）；无 keyGroup 时不含 */
  byKey?: Record<string, MonitorKeyStat>;
  /** 通用规则包的多桶分类与估值摘要（无规则包分类/定价时不含） */
  packBuckets?: RulePackBucketSummary | null;
  /** 服务器扩展按收竿/菜单上下文分类；旧入账留在 history，不参与近期速率。 */
  fishingIncome?: {
    startedAt: number;
    totals: Record<"fishing" | "purchase" | "opening" | "other", { total: number; byName: Record<string, number> }>;
    history: { total: number; byName: Record<string, number> };
    recentItems: number;
    windowMinutes: number;
    recentPerMin: number;
    serverEscapes: number;
  };
  fishingValuation?: {
    policyLabel?: string;
    consumables?: { checkedAt?: number; status: string; items?: { name: string; count: number }[]; error?: string | null } | null;
    warehouseValue: number;
    basketValue: number;
    totalValue: number;
    newCatchValue: number;
    checkedAt: number;
    canEstimate: boolean;
    items: { name: string; warehouseCount: number; basketCount: number; unit: number | null; value: number | null }[];
    unpricedNames: string[];
    status: string;
    error: string | null;
  } | null;
  /** 服务器扩展提供价格及重点物品，通用协议不定义具体鱼种。 */
  fishingYield?: {
    startedAt: number;
    elapsedMinutes: number;
    priceCheckedAt: number | null;
    totalValue: number;
    ordinaryValue: number;
    priorityValue: number;
    valuePerMinute: number;
    valuePerHour: number;
    recentValue: number;
    recentValuePerHour: number;
    recentWindowMinutes: number;
    recentPending: boolean;
    priority: FishingYieldItem[];
    items: FishingYieldItem[];
    unpricedNames: string[];
  } | null;
}

export interface FishingYieldItem {
  name: string;
  count: number;
  unit: number | null;
  value: number | null;
  countPerHour: number;
  valuePerHour: number | null;
  priority: boolean;
}

// ==================== 服务器规则包 / 玩法包（免构建 JSON 热导入） ====================

export interface RulePackBucketItem {
  count: number;
  unit?: number | null;
  value?: number | null;
}

export interface RulePackBucketStat {
  key: string;
  label: string;
  total: number;
  value?: number | null;
  byName: Record<string, RulePackBucketItem>;
}

export interface RulePackBucketSummary {
  unit?: string;
  totalValue?: number;
  recentItems: number;
  windowMinutes: number;
  recentPerMin: number;
  recentValuePerHour?: number | null;
  escapes?: number;
  buckets: RulePackBucketStat[];
}

export interface RulePackClassifyBucketRule {
  key: string;
  label: string;
  when?: {
    itemRegex?: string;
    windowTitleRegex?: string;
    lineRegex?: string;
    fishingActive?: boolean;
    recentBiteSec?: number;
  };
}

export interface RulePackClassifyRule {
  ruleId: string;
  defaultBucket?: string;
  defaultLabel?: string;
  escapeRegex?: string;
  buckets: RulePackClassifyBucketRule[];
}

export interface RulePackPricing {
  unit?: string;
  ruleId?: string;
  bucketKey?: string;
  prices?: Record<string, number>;
  regexPrices?: { pattern: string; price: number }[];
}

export interface RulePackLogView {
  id: string;
  label: string;
  keepErrors?: boolean;
  include?: string[];
  exclude?: string[];
  rewrite?: { match: string; to: string }[];
  dedupe?: boolean;
}

export type RulePackReactionTrigger =
  | { type: "chat_regex"; pattern: string }
  | { type: "rule_hit"; ruleId: string; everyCount?: number; bucketKey?: string }
  | { type: "idle_zero"; ruleId: string; minutes: number };

export type RulePackReactionAction =
  | { type: "cmd"; command: string }
  | { type: "run_script"; script: string }
  | { type: "toggle_module"; module: ModuleName; active: boolean }
  | { type: "notify"; message: string };

export interface RulePackReaction {
  id: string;
  label: string;
  enabled: boolean;
  cooldownSec?: number;
  trigger: RulePackReactionTrigger;
  action: RulePackReactionAction;
}

export interface RulePackQuickAction {
  id: string;
  label: string;
  kind: "cmd" | "script" | "mod_key";
  command?: string;
  script?: string;
  provider?: "dragoncore" | "vexview";
  key?: string;
}

export interface RulePackModMenu {
  enabled?: boolean;
  protocol?: string;
  vexVersion?: string;
  keys?: string[];
  forcedKeyProviders?: Record<string, "dragoncore" | "vexview">;
  submenu?: { alias: string; key: string; label?: string; texture?: string };
  menuTitles?: Record<string, string>;
  textureLabels?: Record<string, string>;
}

export interface RulePack {
  schemaVersion?: number;
  id: string;
  name: string;
  description?: string;
  author?: string;
  matchHost?: string[];
  monitorRules?: MonitorRule[];
  classify?: RulePackClassifyRule[];
  pricing?: RulePackPricing;
  logViews?: RulePackLogView[];
  reactions?: RulePackReaction[];
  scripts?: BotScript[];
  quickActions?: RulePackQuickAction[];
  modMenu?: RulePackModMenu;
}

export interface RulePackSummary {
  id: string;
  name: string;
  description?: string;
  author?: string;
  matchHost: string[];
  source: "ui" | "file";
  counts: {
    monitorRules: number;
    classify: number;
    prices: number;
    logViews: number;
    reactions: number;
    scripts: number;
    quickActions: number;
    hasModMenu: boolean;
  };
}

export interface SavedLocation {
  id: string;
  name: string;
  x: number;
  y: number;
  z: number;
  /** 保存时所在维度（overworld/the_nether/the_end）。跨维度且无到达方式时前往会快速失败而非寻路超时。
   *  注意：Bukkit 多世界插件的自定义世界在客户端侧多显示为 overworld，无法据此区分——靠 command/steps 兜底。 */
  dimension?: string;
  /** 可选·前往前先执行的指令（多世界切图，如 /warp 主城） */
  command?: string;
  /** 可选·到达脚本（开菜单→点地点等 GUI/多世界传送，回放动作序列；优先于 command/坐标） */
  steps?: ScriptStep[];
  createdAt: number;
}

/** 状态摘要里的地点瘦身版：列表展示用。完整 steps 不随每次状态广播携带（重复流量），编辑/录制经 ack 获取。 */
export interface SavedLocationSummary {
  id: string;
  name: string;
  x: number;
  y: number;
  z: number;
  /** 保存时所在维度 */
  dimension?: string;
  command?: string;
  /** 到达脚本步数（仅计数；>0 即「已录制到达脚本」） */
  stepCount?: number;
}

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

// ==================== 状态与日志 ====================

export interface ModuleFlags {
  combat?: boolean;
  fishing?: boolean;
  automine?: boolean;
  autofarm?: boolean;
  mobhunter?: boolean;
  follow?: boolean;
  trashcleaner?: boolean;
  autochat?: boolean;
  playerwatch?: boolean;
  script?: string | null;
}

export interface InventoryItem {
  slot: number;
  /** 去色码的纯文本名（用于逻辑/搜索） */
  name: string | null;
  /** 原始展示名（保留 §/&颜色码，前端用 McText 渲染） */
  display?: string | null;
  lore?: string;
  count?: number;
  /** 原始物品 id（如 diamond_sword），用于贴图与「能否装备」判断 */
  texture?: string;
  /** 附魔摘要（如 ["锋利 V", "耐久 III"]），RPG 服常见 */
  enchants?: string[];
  /** 是否当前主手持有（选中的快捷栏槽位 36+quickBarSlot）；前端据此在快捷栏前单独显示「手持」 */
  held?: boolean;
}

/** 窗口/GUI 中的单个槽位 */
export interface WindowSlot {
  slot: number;
  /** 纯文本名（去 § 颜色码，用于搜索/回退） */
  name: string;
  /** 原始名（含 § 颜色码，供前端彩色渲染） */
  display?: string;
  /** 物品 id（贴图来源） */
  id: string;
  count: number;
  /** Lore（含 § 颜色码，多行 \n） */
  lore?: string;
  enchants?: string[];
}

/** 服务器打开的窗口/GUI（箱子、菜单等） */
export interface WindowState {
  id: number;
  type: string;
  title: string;
  slotCount: number;
  /** 容器部分的槽位数；其后为玩家背包 */
  inventoryStart: number | null;
  slots: (WindowSlot | null)[];
  /** 光标上正拿着的物品（拿起/拖动中）；空手为 null。前端据此显示「手里拿着 X，点目标格放下」 */
  cursor?: WindowSlot | null;
  /** 是否由脚本 / 自定义 JS / 后台自动任务打开或操作（前端据此不强行弹遮罩打断切号） */
  automated?: boolean;
  /** 打开/操作该界面的自动任务来源说明（如「脚本：开箱」「JS：xxx」） */
  automatedBy?: string | null;
}

/** 列表/看板用的精简状态 */
export interface BotSummary {
  /** 可选服务器扩展能力；由引擎已注册的独立适配包提供。 */
  serverAdapter?: { id: string; menu?: boolean; defaultLogFilter?: string };
  /** 当前对该机器人生效的规则包摘要列表 */
  activeRulePacks?: { id: string; name: string }[];
  id: BotId;
  username: string;
  host: string;
  /** 游戏版本（如 1.12.2），前端用于拼贴图地址 */
  version?: string;
  /** 服务器备注/别名（界面优先显示） */
  note?: string | null;
  /** 本次在线时长（秒）；离线为 null */
  uptime?: number | null;
  /** 今日累计在线时长（秒，按东八区 00:00 翻日；持久化跨重连/重启） */
  todayOnlineSec?: number;
  online: boolean;
  health: number | null;
  /** 最大生命（RPG 服可能 >20）。用于把生命显示为百分比 */
  maxHealth?: number | null;
  food: number | null;
  level: number | null;
  /** 机器人到服务器的网络延迟（毫秒）；取不到为 null */
  ping?: number | null;
  pos: Vec3Like | null;
  modules: ModuleFlags;
  reconnecting: boolean;
  fatalReason: string | null;
  /** 轻量假人（lite 模式）：界面打「假」标识、隐藏不适用的功能入口 */
  lite?: boolean;
  /** 瘦身版地点列表（不含 steps 全文）；完整地点经 ack 单独获取 */
  savedLocations?: SavedLocationSummary[];
}

/** 详情用的完整状态。savedLocations 继承 BotSummary 的瘦身版——
 * BOT_STATUS 线上载荷由 buildSummary 生成，从不携带完整 steps（覆写成 SavedLocation[] 是类型谎言）。 */
export interface BotStatus extends BotSummary {
  combatConfig?: CombatConfig;
  schedules?: Schedule[];
}

/** 可点击/可悬浮聊天的一个片段（服务器聊天 JSON 里的 clickEvent/hoverEvent）。 */
export interface ChatSegment {
  text: string;
  color?: string;
  bold?: boolean;
  italic?: boolean;
  underlined?: boolean;
  strikethrough?: boolean;
  /** 点击动作：run_command(执行命令)/suggest_command(填入)/open_url(开链接)/copy_to_clipboard(复制) */
  click?: { action: string; value: string };
  /** 悬浮提示文本（show_text 的文字 / show_item 的物品名） */
  hover?: string;
}

export interface LogLine {
  /** 引擎侧分配的单调日志编号（可选）：断线重连历史回放与增量去重用 */
  eid?: number;
  time: string;
  text: string;
  level?: "info" | "warn" | "error" | "chat" | "actionbar";
  /** 结构化事件标记：death=死亡、kick=被踢。UI 桌面通知按它识别（引擎改日志文案不再弄哑通知）。 */
  kind?: "death" | "kick";
  /** 服务器聊天的可点击/可悬浮片段；有则前端渲染成可点按钮/悬浮提示 */
  segments?: ChatSegment[];
  /** 前端本地渲染序号（appendLog 时赋值，引擎不发送）：滑动窗口下稳定且唯一的 React key */
  seq?: number;
  /** 前端本地缓存的洗码纯文本（appendLog 时赋值，引擎不发送）：日志过滤每输入一字符要扫全部行，
   *  不缓存的话 500 行 × 每行重跑正则洗 § 色码是控制台最热的重复计算 */
  plain?: string;
}

export interface ConnectionInfo {
  engineVersion: string;
  protocolVersion: number;
  /** 可达地址候选（含内网/回环） */
  addresses: string[];
  port: number;
  /** mcbot://host:port?token=... */
  connectionString: string;
  /** 二维码 dataURL（image/png base64），供移动端扫码 */
  qrcodeDataUrl?: string;
  /** 网页直开地址（引擎带网页客户端时才有）：相机扫码 → 浏览器打开 → #mcbot= 自动连接 */
  webUrl?: string;
}

// ==================== 服务端 → 客户端 事件 ====================

export const ServerEvents = {
  /** 连接成功后下发的引擎信息 */
  ENGINE_INFO: "engine:info",
  /** 全量机器人快照 */
  BOTS_SNAPSHOT: "bots:snapshot",
  /** 后台持续记录的每个机器人近期日志历史（连接/重连时回放） */
  BOT_LOGS_HISTORY: "bots:logs",
  /** 单机器人状态（增量） */
  BOT_STATUS: "bot:status",
  /** 机器人被删除 */
  BOT_DELETED: "bot:deleted",
  /** 日志流 */
  BOT_LOG: "bot:log",
  /** 背包数据（复用引擎事件名） */
  INVENTORY: "player_inv_data",
  /** 服务器打开了窗口/GUI（箱子/菜单） */
  WINDOW_OPEN: "window_open",
  /** 窗口/GUI 已关闭 */
  WINDOW_CLOSE: "window_close",
  /** 窗口/GUI 原地刷新（点击/翻页后服务端更新了槽位，未重开窗口） */
  WINDOW_UPDATE: "window_update",
  /** 机器人错误（致命断开等） */
  BOT_ERROR: "bot:error",
  /** 脚本运行状态（running/stopped/rejected） */
  SCRIPT_STATUS: "script_status",
  /** 脚本执行进度（当前步路径/动作/循环计数） */
  SCRIPT_PROGRESS: "script_progress",
  /** 脚本执行报错（步路径/动作/消息） */
  SCRIPT_ERROR: "script_error",
  /** 脚本变量快照 */
  SCRIPT_VARS: "script_vars",
  /** 通用消息监听统计 */
  MONITOR_STATS: "monitor_stats",
} as const;

export interface ServerToClientPayloads {
  [ServerEvents.ENGINE_INFO]: { version: string; protocolVersion: number };
  [ServerEvents.BOTS_SNAPSHOT]: { bots: BotSummary[] };
  [ServerEvents.BOT_LOGS_HISTORY]: { logs: Record<BotId, LogLine[]> };
  [ServerEvents.BOT_STATUS]: { bot: BotStatus };
  [ServerEvents.BOT_DELETED]: { id: BotId };
  [ServerEvents.BOT_LOG]: { id: BotId; line: LogLine };
  // _bid：引擎广播层为透传事件注入的 bot ID 路由字段。user（用户名）在「同名 bot 挂不同
  // 服务器」时会撞名，客户端应优先按 _bid 区分——只按 user 分发会把两个 bot 的数据串台。
  [ServerEvents.INVENTORY]: { user: string; items: InventoryItem[]; _bid?: BotId };
  [ServerEvents.WINDOW_OPEN]: { user: string; window: WindowState; _bid?: BotId };
  [ServerEvents.WINDOW_CLOSE]: { user: string; _bid?: BotId };
  [ServerEvents.WINDOW_UPDATE]: { user: string; window: WindowState; _bid?: BotId };
  [ServerEvents.BOT_ERROR]: { id: BotId; error: string; eid?: number };
  [ServerEvents.SCRIPT_STATUS]: { user: string; name: string; status: "running" | "stopped" | "rejected"; detail?: string; _bid?: BotId };
  [ServerEvents.SCRIPT_PROGRESS]: { user: string; path: (string | number)[]; action: string; loopIter?: number; _bid?: BotId };
  [ServerEvents.SCRIPT_ERROR]: { user: string; path: string | (string | number)[]; action: string; message: string; _bid?: BotId };
  [ServerEvents.SCRIPT_VARS]: { user: string; vars: Record<string, unknown>; _bid?: BotId };
  [ServerEvents.MONITOR_STATS]: { user: string; stats: Record<string, unknown>; _bid?: BotId };
}

// ==================== 客户端 → 服务端 命令 ====================

/** 配置导入导出包（备份/迁移/分享）。schemaVersion 便于以后平滑迁移；bots 含明文 loginPassword（完整备份），属敏感文件。 */
export interface DataBundle {
  schemaVersion: number;
  exportedAt: string;
  bots: BotConfig[];
  scripts: Record<string, unknown>;
  customScripts: Record<string, unknown>;
  rulePacks?: RulePack[];
}

export const ClientCommands = {
  BOT_ADD: "bot:add",
  BOT_DELETE: "bot:delete",
  BOT_RECONNECT: "bot:reconnect",
  BOT_STOP: "bot:stop",
  BOT_CHAT: "bot:chat",
  BOT_GOTO: "bot:goto",
  BOT_UPDATE: "bot:update",
  BOT_CONFIG: "bot:config",
  MODULE_TOGGLE: "module:toggle",
  MODULE_CONFIG: "module:config",
  MODULE_ACTION: "module:action",
  SCRIPT_SAVE: "script:save",
  SCRIPT_DELETE: "script:delete",
  SCRIPT_LIST: "script:list",
  SCRIPT_DETAIL: "script:detail",
  SCRIPT_START: "script:start",
  SCRIPT_STOP: "script:stop",
  AI_OBSERVE: "ai:observe",
  LOCATION_SAVE: "location:save",
  LOCATION_DELETE: "location:delete",
  LOCATION_GOTO: "location:goto",
  DATA_EXPORT: "data:export",
  DATA_IMPORT: "data:import",
} as const;

export interface ClientToServerPayloads {
  [ClientCommands.BOT_ADD]: BotConfigInput;
  [ClientCommands.BOT_DELETE]: { id: BotId };
  [ClientCommands.BOT_RECONNECT]: { id: BotId };
  [ClientCommands.BOT_STOP]: { id: BotId };
  [ClientCommands.BOT_CHAT]: { id: BotId; message: string };
  [ClientCommands.BOT_GOTO]: { id: BotId; x: number; y: number; z: number };
  [ClientCommands.BOT_UPDATE]: { id: BotId; patch: Partial<BotConfigInput> };
  [ClientCommands.BOT_CONFIG]: { id: BotId };
  // config：开启模块时随带的配置（引擎与 UI 实际都在收发，此前协议漏声明——严格按协议
  // 实现的客户端会带不了配置）
  [ClientCommands.MODULE_TOGGLE]: { id: BotId; module: ModuleName; active: boolean; config?: Record<string, unknown> };
  [ClientCommands.MODULE_CONFIG]: { id: BotId; module: ModuleName; config: Record<string, unknown> };
  [ClientCommands.MODULE_ACTION]: { id: BotId; module: string; action: string; args?: Record<string, unknown> };
  [ClientCommands.SCRIPT_SAVE]: { script: BotScript };
  [ClientCommands.SCRIPT_DELETE]: { name: string };
  [ClientCommands.SCRIPT_LIST]: Record<string, never>;
  [ClientCommands.SCRIPT_DETAIL]: { name: string };
  [ClientCommands.SCRIPT_START]: { id: BotId; name: string };
  [ClientCommands.SCRIPT_STOP]: { id: BotId };
  [ClientCommands.AI_OBSERVE]: { id: BotId };
  [ClientCommands.LOCATION_SAVE]: { id: BotId; name: string };
  [ClientCommands.LOCATION_DELETE]: { id: BotId; locationId: string };
  [ClientCommands.LOCATION_GOTO]: { id: BotId; locationId: string };
  [ClientCommands.DATA_EXPORT]: Record<string, never>;
  [ClientCommands.DATA_IMPORT]: { bundle: DataBundle };
}

/** 命令统一 ack 回执 */
export interface CommandAck<T = unknown> {
  ok: boolean;
  error?: string;
  data?: T;
}

// ==================== 脚本（可视化脚本引擎） ====================

/** 仅描述被动接收的数据；enabled 不表示界面已成功打开。 */
export interface DragonCoreInspection {
  protocol: string;
  version: string;
  connected: boolean;
  profile: string | null;
  enabled: boolean;
  revision: number;
  currentGui: string | null;
  lastGui: { name: string; action: string; at: number; revision: number } | null;
  keys: string[];
  configuredKeys: string[];
  configs: { name: string; bytes: number; at: number }[];
  slotKeys: string[];
  errors: number;
  historicalErrors?: number;
  lastError?: string;
}

export interface ScriptStep {
  do: string;
  [key: string]: unknown;
}

export interface ScriptTrigger {
  type:
    | "manual"
    | "schedule"
    | "chat_match"
    | "health_below"
    | "food_below"
    | "mob_nearby"
    | "damage"
    | "respawn"
    | "player_nearby"
    | "inventory_full"
    | "interval";
  value?: string | number;
}

export interface BotScript {
  name: string;
  loop?: boolean;
  loopDelay?: number;
  trigger?: ScriptTrigger;
  /** 适用服务器(host)；空=通用，所有服务器都显示 */
  server?: string;
  /** 分类/文件夹（如「地点传送」「领取奖励」）；空=未分类 */
  category?: string;
  steps: ScriptStep[];
}

export interface ScriptSummary {
  name: string;
  trigger: ScriptTrigger;
  loop: boolean;
  stepCount: number;
  running: boolean;
  /** 适用服务器(host)；空=通用 */
  server?: string;
  /** 分类/文件夹；空=未分类 */
  category?: string;
}

/** 引擎脚本引擎支持的全部 do 类型（白名单）。
 *  AI 生成结果按此校验，UI 积木调色板是它的子集——新增动作两端都从这里对账。 */
export const SCRIPT_DO_TYPES = [
  // 基础
  "chat", "cmd", "whisper", "wait", "log", "note", "stop",
  // 移动 / 视角
  "goto", "goto_location", "goto_nearest", "return_home", "look", "look_at",
  "hold", "sneak", "jump",
  // 物品 / 方块
  "equip", "equip_best_weapon", "equip_best_tool", "drop", "drop_all", "deposit",
  "use_item", "swap_hands", "craft", "dig", "place",
  // 战斗 / 交互
  "attack", "interact",
  // GUI 菜单
  "wait_gui_item", "find_and_click_slot", "click_slot", "close_gui",
  "mod_key", "mod_click", "mod_refresh", "dragoncore_key", "dragoncore_wait_gui",
  // 等待
  "wait_chat", "wait_until", "wait_spawn",
  // 变量
  "set_var", "math_var",
  // 控制流
  "if", "repeat", "while", "break_if", "run_script",
] as const;

/** 给 AI 的脚本规范文本（引擎直连生成与 UI「复制提示词」共用，单一事实源）。 */
export const SCRIPT_SPEC = `脚本格式：
{ "name":"...", "loop":false, "trigger":{"type":"manual"}, "steps":[ {"do":"chat","msg":"hi"}, {"do":"wait","s":2} ] }
可用 do（只能用以下列出的，禁止编造）：
基础：chat(msg) cmd(cmd) whisper(player,msg) wait(s) log(msg) note(text，注释不执行) stop
移动：goto(x,y,z) goto_location(name=已保存地点，自动执行该地点配置的前置指令/到达脚本，跨世界用它) goto_nearest(target=player/mob/名字,distance) return_home(回名为「家」的保存地点，没有则用追怪返回点) look(x,y,z) look_at(target) hold(key=forward/back/left/right/jump/sneak/sprint,s) sneak(active) jump
物品：equip(item) equip_best_weapon equip_best_tool(block) drop(item,count) drop_all(keep=保留关键词) deposit(item,location?=先去该保存地点再就近存箱) use_item swap_hands craft(item,count，自动找工作台) dig(block,distance，挖最近的该方块) place(item,x,y,z，在坐标放置方块)
战斗/交互：attack(entity,count,interval) interact(target，右键实体/NPC)
GUI菜单：wait_gui_item(item,timeout) find_and_click_slot(item,button=0左1右,matchLore) click_slot(slot,button) close_gui
模组菜单：mod_key(key,provider=dragoncore/vexview，打开并读取菜单) mod_click(label=精确按钮名，或slotKey=已读取槽位标识,mouse=0左1右) mod_refresh(更新槽位快照) dragoncore_key(key，仅发送已绑定按键) dragoncore_wait_gui(name=界面配置名,timeout=秒，等待上一步按键后的新开界面回包)。仅在已配置龙核心适配的服务器使用；发送和点击不等于兑换/装备成功，不自动重试物品操作。
等待：wait_chat(pattern,timeout,save_to=存变量名) wait_until(cond,timeout) wait_spawn
变量：set_var(name,value，特殊值 $health/$food/$x/$y/$z/=数学式) math_var(name,op=+,-,*,/,%,value)
控制：if(cond,then=[步骤],else=[步骤]) repeat(times,steps=[步骤]) while(cond,steps=[步骤]) break_if(cond) run_script(name)
可用 trigger.type：manual interval(value=秒) schedule(value=HH:MM) chat_match(value=关键词) health_below(value=数) food_below(value=数) mob_nearby(value=距离格数) damage(受到伤害) respawn player_nearby inventory_full
条件(cond)语法：health<10 food<8 inventory_full inventory_has 物品名 inventory_count 物品名>32 players_nearby no_players_nearby holding 物品名 gui_open gui_closed gui_has 关键词 alive dead var 名字>5；支持 && || ! 和括号`;

// ==================== AI 感知 ====================

/** 单件装备/手持物的精简描述 */
export interface EquipItem {
  /** 展示名（优先自定义名，已去除颜色码） */
  name: string;
  /** 物品 id，如 diamond_sword */
  id: string;
  count: number;
  /** 附魔摘要，如 ["锋利 V"] */
  enchants?: string[];
}

/** 装备槽位（含双手） */
export interface Equipment {
  mainHand: EquipItem | null;
  offHand: EquipItem | null;
  head: EquipItem | null;
  chest: EquipItem | null;
  legs: EquipItem | null;
  feet: EquipItem | null;
}

export interface Observation {
  bot: { id: BotId; username: string; host: string; online: boolean };
  self: {
    pos: Vec3Like;
    health: number;
    /** 最大生命（RPG 服可能 >20） */
    maxHealth?: number;
    /** 生命百分比 */
    healthPct?: number | null;
    food: number;
    /** 隐藏饱和度缓冲 */
    foodSaturation?: number;
    /** 氧气（仅缺氧时有值，满值为 null） */
    oxygen?: number | null;
    xpLevel: number;
    /** 当前等级进度 % */
    xpProgress?: number;
    /** 网络延迟（毫秒） */
    ping?: number | null;
    heldItem: string | null;
    equipment?: Equipment;
    /** 当前状态效果（药水 buff/debuff） */
    effects?: { name: string; level: number; seconds: number | null; bad: boolean }[];
    /** 视线水平朝向（方位+坐标轴） */
    facing?: string;
    yaw: number;
    pitch: number;
    /** 是否落地 / 在水中 / 正在移动 */
    onGround?: boolean;
    inWater?: boolean;
    moving?: boolean;
    /** 乘坐的载具（如有） */
    vehicle?: string | null;
    dimension: string | null;
    gameMode: string | null;
    /** 周身方块快照：脚下/脚部/头部 + 光照 + 群系（AI 导航/生存决策用） */
    blocks?: {
      below: string;
      atFeet: string;
      atHead: string;
      lightLevel: number | null;
      biome: string | null;
    } | null;
    /** 装备耐久剩余百分比（无耐久概念的物品为 null） */
    equipmentDurability?: {
      mainHand: number | null;
      offHand: number | null;
      head: number | null;
      chest: number | null;
      legs: number | null;
      feet: number | null;
    };
  } | null;
  inventory: {
    /** 窗口槽位号（equip(slot)/丢弃等操作需要） */
    slot?: number;
    name: string;
    count: number;
    displayName?: string;
    enchants?: string[];
    /** 耐久剩余百分比（无耐久为 null） */
    durabilityPct?: number | null;
  }[];
  /** 主背包槽位统计（36 格；AI 判断「该去清包了吗」） */
  inventorySlots?: { total: number; empty: number; used: number };
  /** realPlayer: 真实玩家（在线列表里有）；否则多为玩家型 NPC（Citizens 等）。health/maxHealth 服务器下发才有 */
  nearbyPlayers: {
    name: string;
    display?: string;
    realPlayer?: boolean;
    health?: number | null;
    maxHealth?: number | null;
    distance: number;
    pos: Vec3Like;
  }[];
  /** name 优先为自定义名牌；id 为原始实体类型(zombie/villager/cow…，用于分类)；custom 标记是否有名牌；hostile/category 来自 minecraft-data 分类；health/maxHealth 服务器下发才有 */
  nearbyEntities: {
    type: string;
    /** 原始实体 id（如 villager/zombie/cow），即便有自定义名牌也保留，供「玩家/NPC/怪物/村民/动物」分类 */
    id?: string;
    name: string;
    custom?: boolean;
    category?: string | null;
    hostile?: boolean;
    health?: number | null;
    maxHealth?: number | null;
    distance: number;
    pos: Vec3Like;
  }[];
  /** 附近全息字（RPG 服带名字的隐形盔甲架——名牌/广告牌文字，不算生物） */
  holograms?: { text: string; distance: number; pos: Vec3Like }[];
  /** 附近告示牌文字（路牌/规则牌/传送说明） */
  signs?: { text: string; distance: number; pos: Vec3Like }[];
  /** 威胁概览：附近敌对生物 */
  threats?: { hostileCount: number; nearest: { name: string; distance: number } | null };
  /** 环境（时间/天气） */
  environment?: { timeOfDay: string; isDay: boolean; raining: boolean; thundering: boolean };
  /** 一句话情景摘要（供 AI 快速读取） */
  summary?: string;
  /** 服务器聊天 */
  recentChat: string[];
  /** 机器人操作日志（动作/模块/脚本） */
  recentOps: string[];
  modules: Record<string, unknown>;
  savedLocations: SavedLocation[] | SavedLocationSummary[];
  scoreboard?: unknown;
  /** 服务器渲染到客户端可见处的文本（PAPI 常输出于此） */
  serverText?: {
    world: string | null;
    tablistHeader: string | null;
    tablistFooter: string | null;
    bossBars: { title: string | null; progress: number | null }[];
    actionBar?: string | null;
  };
  /** 玩家 Tab 展示名（含 PAPI 前后缀） */
  playersDisplay?: { name: string; display: string }[];
}

/** 把完整感知快照压成 AI 提示词友好的紧凑版：
 *  背包按名合并、实体/玩家只留名字+距离、全息/告示牌只留文字、砍掉朝向/耐久/延迟等
 *  对「写脚本」没用的字段。完整版给前端展示，紧凑版进 prompt——省 token 也省模型注意力。 */
export function compactObservation(obs: Observation): Record<string, unknown> {
  const s = obs.self;
  // 背包按「显示名(物品id)」合并数量，丢槽位/耐久细节
  const inv = new Map<string, number>();
  for (const it of obs.inventory || []) {
    const label =
      it.displayName && it.displayName !== it.name ? `${it.displayName}(${it.name})` : it.name;
    const key = it.enchants?.length ? `${label}[${it.enchants.join(",")}]` : label;
    inv.set(key, (inv.get(key) || 0) + it.count);
  }
  const equipment = s?.equipment
    ? Object.fromEntries(
        Object.entries(s.equipment)
          .filter(([, v]) => v)
          .map(([k, v]) => [k, (v as EquipItem).name]),
      )
    : undefined;
  const out: Record<string, unknown> = {
    bot: { username: obs.bot.username, online: obs.bot.online },
    summary: obs.summary,
    self: s
      ? {
          pos: s.pos,
          health: s.health,
          maxHealth: s.maxHealth,
          food: s.food,
          heldItem: s.heldItem,
          equipment: equipment && Object.keys(equipment).length ? equipment : undefined,
          effects: s.effects?.length
            ? s.effects.map((e) => `${e.name}${e.level > 1 ? e.level : ""}`)
            : undefined,
          dimension: s.dimension,
          gameMode: s.gameMode,
          blockBelow: s.blocks?.below,
        }
      : null,
    inventory: [...inv.entries()].map(([n, c]) => `${n} x${c}`),
    inventorySlots: obs.inventorySlots,
    nearbyPlayers: (obs.nearbyPlayers || [])
      .slice(0, 8)
      .map((p) => ({ name: p.name, distance: p.distance })),
    nearbyEntities: (obs.nearbyEntities || []).slice(0, 10).map((e) => ({
      name: e.name,
      id: e.id && e.id !== e.name ? e.id : undefined,
      hostile: e.hostile || undefined,
      distance: e.distance,
    })),
    holograms: (obs.holograms || []).slice(0, 8).map((h) => h.text),
    signs: (obs.signs || []).slice(0, 6).map((g) => g.text),
    threats: obs.threats?.hostileCount ? obs.threats : undefined,
    environment: obs.environment
      ? `${obs.environment.timeOfDay}${obs.environment.raining ? "·雨" : ""}`
      : undefined,
    recentChat: (obs.recentChat || []).slice(-10),
    savedLocations: (obs.savedLocations || []).map((l: any) =>
      typeof l?.x === "number"
        ? `${l.name}(${l.x},${l.y},${l.z}${l.dimension ? `,${l.dimension}` : ""})`
        : l?.name,
    ),
    scoreboard: obs.scoreboard,
    bossBars: obs.serverText?.bossBars?.length
      ? obs.serverText.bossBars.map((b) => b.title).filter(Boolean)
      : undefined,
    actionBar: obs.serverText?.actionBar || undefined,
    runningScript: (obs.modules as any)?.runningScript ?? undefined,
  };
  // 剔除空值/空数组，让 prompt 里不出现一排 [] 噪音
  for (const k of Object.keys(out)) {
    const v = out[k];
    if (v === undefined || v === null || (Array.isArray(v) && v.length === 0)) delete out[k];
  }
  return out;
}

// ==================== 上下线会话记录 ====================

export type BotSessionEndReason = "disconnect" | "kick" | "stop" | "timeout" | "restart" | "error";

export interface BotSessionRecord {
  id: string;
  onlineAt: number;
  offlineAt: number | null;
  durationSec: number | null;
  reason?: BotSessionEndReason | null;
  detail?: string | null;
  host?: string;
}

export interface BotSessionHistory {
  botId: string;
  online: boolean;
  currentOnlineAt: number | null;
  todayOnlineSec: number;
  sessions: BotSessionRecord[];
}

// ==================== Socket.IO 握手鉴权 ====================

export interface HandshakeAuth {
  token: string;
}

/** 默认引擎监听端口 */
export const DEFAULT_ENGINE_PORT = 8723;
