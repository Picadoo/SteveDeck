// 可视化脚本步骤与触发器定义（与 @mcbot/protocol SCRIPT_DO_TYPES / SCRIPT_TRIGGER_TYPES 一一对应）

import type { ScriptStep } from "@mcbot/protocol";

export type StepCategory = "basic" | "move" | "item" | "combat" | "gui" | "mod_gui" | "wait" | "var" | "flow";

export const STEP_CATEGORIES: { id: StepCategory; label: string }[] = [
  { id: "basic", label: "基础" },
  { id: "move", label: "移动" },
  { id: "item", label: "物品" },
  { id: "combat", label: "战斗" },
  { id: "gui", label: "GUI" },
  { id: "mod_gui", label: "模组" },
  { id: "wait", label: "等待" },
  { id: "var", label: "变量" },
  { id: "flow", label: "流程" },
];

export type FieldPickerKind = "location" | "script" | "item" | "entity" | "player" | "gui_item";

export interface StepFieldDef {
  k: string;
  label: string;
  type: "text" | "number" | "bool" | "select";
  /** select 的选项 */
  options?: { value: string | number; label: string }[];
  /** 可选字段：新建步骤时不预先写入空/0 占位值 */
  optional?: boolean;
  placeholder?: string;
  /** 自动补全来源 */
  picker?: FieldPickerKind;
}

const BTN_OPTS = [
  { value: 0, label: "左键" },
  { value: 1, label: "右键" },
];

export interface StepContainerDef {
  key: string; // 嵌套 steps 数组所在的字段名（如 steps / then / else）
  label: string;
}

export interface StepTypeDef {
  do: string;
  label: string;
  category: StepCategory;
  fields: StepFieldDef[];
  describe?: (step: ScriptStep) => { label: string; detail: string } | undefined;
  /** 含子步骤的控制块（if/repeat/while） */
  containers?: StepContainerDef[];
  /** 含 x/y/z 坐标拾取快捷按钮（fill current pos） */
  coordPicker?: boolean;
  /** 收进「高级（不常用）」分组：手填坐标、单脉冲跳跃等不切实际/易错的步骤。
   *  引擎 case 仍保留，老脚本照常运行；只是不在常用调色板里推荐。 */
  advanced?: boolean;
}

function isNameList(value: unknown, limit: number): value is string[] {
  return Array.isArray(value) && value.length <= limit &&
    value.every((name) => typeof name === "string" && name.trim() !== "");
}

export const STEP_TYPES: StepTypeDef[] = [
  { do: "chat", label: "发送消息", category: "basic", fields: [{ k: "msg", label: "消息", type: "text" }] },
  { do: "cmd", label: "执行命令", category: "basic", fields: [{ k: "cmd", label: "命令(含 /)", type: "text", placeholder: "/menu" }] },
  {
    do: "whisper",
    label: "私聊玩家",
    category: "basic",
    fields: [
      { k: "player", label: "玩家", type: "text", picker: "player" },
      { k: "msg", label: "消息", type: "text" },
    ],
  },
  { do: "wait", label: "等待(秒)", category: "wait", fields: [{ k: "s", label: "秒", type: "number" }] },
  { do: "log", label: "输出日志", category: "basic", fields: [{ k: "msg", label: "内容", type: "text" }] },
  { do: "note", label: "注释(不执行)", category: "basic", fields: [{ k: "text", label: "备注内容", type: "text" }] },
  {
    do: "goto",
    label: "走到坐标",
    category: "move",
    coordPicker: true,
    fields: [
      { k: "x", label: "X", type: "number" },
      { k: "y", label: "Y", type: "number" },
      { k: "z", label: "Z", type: "number" },
    ],
  },
  { do: "return_home", label: "回家(名为「家」的地点)", category: "move", fields: [] },
  { do: "equip", label: "装备物品", category: "item", fields: [{ k: "item", label: "物品名", type: "text", picker: "item" }] },
  { do: "equip_best_weapon", label: "装备最强武器", category: "item", fields: [] },
  {
    do: "equip_best_tool",
    label: "装备最佳工具",
    category: "item",
    fields: [{ k: "block", label: "目标方块名(空=准星方块)", type: "text", optional: true }],
  },
  {
    do: "drop",
    label: "丢弃物品",
    category: "item",
    fields: [
      { k: "item", label: "物品名", type: "text", picker: "item" },
      { k: "count", label: "数量", type: "number", optional: true, placeholder: "全部" },
    ],
  },
  {
    do: "drop_all",
    label: "清空背包(保留…)",
    category: "item",
    fields: [{ k: "keep", label: "保留关键词(逗号分隔,空=全丢)", type: "text", optional: true }],
  },
  {
    do: "deposit",
    label: "存入箱子(可先去仓库地点)",
    category: "item",
    fields: [
      { k: "item", label: "物品名关键词(空=除装备全部)", type: "text", optional: true, picker: "item" },
      { k: "location", label: "仓库地点名(可空=就近找箱)", type: "text", optional: true, picker: "location" },
    ],
  },
  {
    do: "use_item",
    label: "使用手持物品",
    category: "item",
    fields: [],
    describe({ batch }) {
      if (batch === undefined) return;
      const label = "批量使用物品";
      const invalid = { label, detail: "请在 JSON 模式检查 batch 配置。" };
      if (!batch || typeof batch !== "object" || !("items" in batch)) return invalid;
      const { items } = batch;
      const buttons = "buttons" in batch ? batch.buttons : undefined;
      if (!isNameList(items, 32) || !items.length || (buttons !== undefined && !isNameList(buttons, 4))) return invalid;
      const clicks = buttons?.length ? ` · 按序点击按钮 ${buttons.join(" → ")}` : "";
      return { label, detail: `目标物品 ${items.join("、")}${clicks}（JSON 模式可编辑）` };
    },
  },
  {
    do: "dig",
    label: "挖最近的方块",
    category: "item",
    fields: [
      { k: "block", label: "方块名(如 oak_log)", type: "text" },
      { k: "distance", label: "搜索距离(默16)", type: "number", optional: true, placeholder: "16" },
    ],
  },
  {
    do: "craft",
    label: "合成物品(自动找工作台)",
    category: "item",
    fields: [
      { k: "item", label: "物品名(如 stick)", type: "text", picker: "item" },
      { k: "count", label: "数量(默1)", type: "number", optional: true, placeholder: "1" },
    ],
  },
  {
    do: "attack",
    label: "攻击实体",
    category: "combat",
    fields: [
      { k: "entity", label: "实体名(空=最近非玩家)", type: "text", optional: true, picker: "entity" },
      { k: "count", label: "次数(默1)", type: "number", optional: true, placeholder: "1" },
      { k: "interval", label: "间隔秒(默0.6)", type: "number", optional: true, placeholder: "0.6" },
    ],
  },
  {
    do: "interact",
    label: "右键实体/NPC",
    category: "combat",
    fields: [{ k: "target", label: "实体名/NPC名", type: "text", picker: "entity" }],
  },
  {
    do: "look_at",
    label: "看向最近的人/生物",
    category: "move",
    fields: [{ k: "target", label: "目标(空=玩家/mob/名字)", type: "text", optional: true, picker: "entity" }],
  },
  {
    do: "goto_nearest",
    label: "走向最近的人/生物",
    category: "move",
    fields: [
      { k: "target", label: "目标(空=玩家/mob/名字)", type: "text", optional: true, picker: "entity" },
      { k: "distance", label: "停下距离(默2)", type: "number", optional: true, placeholder: "2" },
    ],
  },
  {
    do: "hold",
    label: "按住键N秒(潜行/前进…)",
    category: "move",
    fields: [
      {
        k: "key",
        label: "控制键",
        type: "select",
        options: [
          { value: "forward", label: "前进" },
          { value: "back", label: "后退" },
          { value: "left", label: "左移" },
          { value: "right", label: "右移" },
          { value: "jump", label: "跳跃" },
          { value: "sneak", label: "潜行" },
          { value: "sprint", label: "疾跑" },
        ],
      },
      { k: "s", label: "秒数", type: "number" },
    ],
  },
  {
    do: "sneak",
    label: "潜行开/关",
    category: "move",
    fields: [{ k: "active", label: "开启(取消勾选=停止)", type: "bool" }],
  },
  // ↓↓↓ 高级（不常用）：手填坐标、单脉冲跳跃、切副手——易错或很少需要，收进折叠分组。
  { do: "jump", label: "跳一下", category: "move", fields: [], advanced: true },
  { do: "swap_hands", label: "切换副手", category: "item", fields: [], advanced: true },
  {
    do: "look",
    label: "看向坐标",
    category: "move",
    coordPicker: true,
    fields: [
      { k: "x", label: "X", type: "number" },
      { k: "y", label: "Y", type: "number" },
      { k: "z", label: "Z", type: "number" },
    ],
    advanced: true,
  },
  {
    do: "place",
    label: "放置方块(按坐标,易错)",
    category: "item",
    coordPicker: true,
    fields: [
      { k: "item", label: "物品名", type: "text", picker: "item" },
      { k: "x", label: "X", type: "number" },
      { k: "y", label: "Y", type: "number" },
      { k: "z", label: "Z", type: "number" },
    ],
    advanced: true,
  },
  {
    do: "wait_spawn",
    label: "等待重生",
    category: "wait",
    fields: [{ k: "timeout", label: "超时(秒,默30)", type: "number", optional: true, placeholder: "30" }],
    advanced: true,
  },
  // ===== GUI / 界面交互（服务器定制菜单：开菜单 → 等界面 → 找物品点击 → 关界面）=====
  {
    do: "wait_gui_item",
    label: "等界面出现物品",
    category: "gui",
    fields: [
      { k: "item", label: "物品名关键词", type: "text", picker: "gui_item" },
      { k: "timeout", label: "超时(秒,默10)", type: "number", optional: true, placeholder: "10" },
      { k: "matchLore", label: "也搜Lore", type: "bool", optional: true },
    ],
  },
  {
    do: "find_and_click_slot",
    label: "界面找物品并点击",
    category: "gui",
    fields: [
      { k: "item", label: "名字/Lore关键词", type: "text", picker: "gui_item" },
      { k: "button", label: "按键", type: "select", options: BTN_OPTS },
      { k: "matchLore", label: "也搜Lore(领取常看lore)", type: "bool" },
      { k: "slotFrom", label: "起始槽位(可空)", type: "number", optional: true, placeholder: "0" },
      { k: "slotTo", label: "结束槽位(可空)", type: "number", optional: true, placeholder: "不限" },
      { k: "save_slot", label: "命中槽存变量(可空)", type: "text", optional: true },
    ],
  },
  {
    // 固定槽位号在不同服务器/翻页菜单里很容易点错——推荐用上面「界面找物品并点击」。保留备用，归入高级。
    do: "click_slot",
    label: "点击界面槽位(按号,易错)",
    category: "gui",
    fields: [
      { k: "slot", label: "槽位号", type: "number" },
      { k: "button", label: "按键", type: "select", options: BTN_OPTS },
    ],
    advanced: true,
  },
  { do: "close_gui", label: "关闭界面", category: "gui", fields: [] },
  {
    do: "mod_key",
    label: "打开模组菜单",
    category: "mod_gui",
    fields: [
      { k: "key", label: "绑定按键（如 T / G）", type: "text", placeholder: "T" },
      {
        k: "provider",
        label: "界面协议",
        type: "select",
        options: [
          { value: "dragoncore", label: "龙核心" },
          { value: "vexview", label: "VexView" },
        ],
      },
    ],
  },
  {
    do: "mod_click",
    label: "点击模组按钮或槽位",
    category: "mod_gui",
    fields: [
      { k: "label", label: "按钮名称（精确匹配）", type: "text", optional: true },
      { k: "slotKey", label: "槽位标识（可选，填后优先使用）", type: "text", optional: true },
      { k: "mouse", label: "点击方式", type: "select", options: BTN_OPTS },
    ],
  },
  { do: "mod_refresh", label: "刷新模组槽位", category: "mod_gui", fields: [] },
  {
    do: "dragoncore_key",
    label: "龙核心：仅发送按键",
    category: "mod_gui",
    advanced: true,
    fields: [{ k: "key", label: "绑定按键", type: "text", placeholder: "T" }],
  },
  {
    do: "dragoncore_wait_gui",
    label: "龙核心：等待新界面",
    category: "mod_gui",
    advanced: true,
    fields: [
      { k: "name", label: "界面配置名（不含 Gui/ 和 .yml）", type: "text" },
      { k: "timeout", label: "超时秒数（0 使用默认4秒）", type: "number", optional: true, placeholder: "4" },
    ],
  },
  // ===== 等待 / 变量 / 地点 =====
  {
    do: "wait_chat",
    label: "等聊天出现",
    category: "wait",
    fields: [
      { k: "pattern", label: "关键词/正则", type: "text" },
      { k: "timeout", label: "超时(秒,默30)", type: "number", optional: true, placeholder: "30" },
      { k: "regex", label: "使用正则匹配", type: "bool", optional: true },
      { k: "save_to", label: "命中文本存变量(可空)", type: "text", optional: true },
    ],
  },
  {
    do: "wait_until",
    label: "等条件成立",
    category: "wait",
    fields: [
      { k: "cond", label: "条件(如 health<10)", type: "text" },
      { k: "timeout", label: "超时(秒,默60)", type: "number", optional: true, placeholder: "60" },
    ],
  },
  {
    do: "set_var",
    label: "设置变量",
    category: "var",
    fields: [
      { k: "name", label: "变量名", type: "text" },
      { k: "value", label: "值($health/$x..)", type: "text" },
    ],
  },
  {
    do: "math_var",
    label: "变量运算(计数器)",
    category: "var",
    fields: [
      { k: "name", label: "变量名", type: "text" },
      {
        k: "op",
        label: "运算",
        type: "select",
        options: [
          { value: "+", label: "+ 加" },
          { value: "-", label: "- 减" },
          { value: "*", label: "× 乘" },
          { value: "/", label: "÷ 除" },
          { value: "%", label: "% 取余" },
        ],
      },
      { k: "value", label: "操作数", type: "number" },
    ],
  },
  {
    do: "goto_location",
    label: "前往保存地点(自动执行前置/到达脚本)",
    category: "move",
    fields: [{ k: "name", label: "地点名", type: "text", picker: "location" }],
  },
  // ===== 控制块（含子步骤） =====
  {
    do: "if",
    label: "如果…则…",
    category: "flow",
    fields: [{ k: "cond", label: "条件", type: "text" }],
    containers: [
      { key: "then", label: "则（满足时执行）" },
      { key: "else", label: "否则" },
    ],
  },
  {
    do: "repeat",
    label: "重复 N 次",
    category: "flow",
    fields: [{ k: "times", label: "次数", type: "number" }],
    containers: [{ key: "steps", label: "循环体" }],
  },
  {
    do: "while",
    label: "当…循环",
    category: "flow",
    fields: [
      { k: "cond", label: "条件", type: "text" },
      { k: "max", label: "最大轮次(默10000)", type: "number", optional: true, placeholder: "10000" },
    ],
    containers: [{ key: "steps", label: "循环体" }],
  },
  { do: "break_if", label: "满足则跳出", category: "flow", fields: [{ k: "cond", label: "条件", type: "text" }] },
  { do: "stop", label: "停止脚本", category: "basic", fields: [] },
  { do: "run_script", label: "调用子脚本", category: "flow", fields: [{ k: "name", label: "脚本名", type: "text", picker: "script" }] },
];

export const STEP_MAP: Record<string, StepTypeDef> = Object.fromEntries(
  STEP_TYPES.map((s) => [s.do, s]),
);

export interface TriggerTypeDef {
  type: string;
  label: string;
  valueLabel?: string;
  valuePlaceholder?: string;
}

export const TRIGGER_TYPES: TriggerTypeDef[] = [
  { type: "manual", label: "手动触发" },
  { type: "interval", label: "定时循环(秒)", valueLabel: "间隔秒数", valuePlaceholder: "60" },
  { type: "schedule", label: "定时(HH:MM)", valueLabel: "时刻", valuePlaceholder: "08:00" },
  { type: "chat_match", label: "聊天匹配", valueLabel: "关键词", valuePlaceholder: "tpa" },
  { type: "health_below", label: "血量低于", valueLabel: "阈值", valuePlaceholder: "10" },
  { type: "food_below", label: "饱食低于", valueLabel: "阈值", valuePlaceholder: "10" },
  { type: "mob_nearby", label: "敌对生物靠近", valueLabel: "距离(格)", valuePlaceholder: "8" },
  { type: "damage", label: "受到伤害时" },
  { type: "respawn", label: "重生时" },
  { type: "player_nearby", label: "玩家靠近" },
  { type: "inventory_full", label: "背包满" },
];
