import { ATLAS_TILES } from "./atlasIndex.generated";

/**
 * 方块渲染形状枚举（与前端 WebGL mesher 严格一致）
 */
export enum BlockShape {
  Air = 0,
  Cube = 1, // 不透明实心立方体
  Translucent = 2, // 半透明立方体（玻璃、冰、史莱姆等）
  Cutout = 3, // 镂空方块（树叶、刷怪笼、铁栏杆等）
  Liquid = 4, // 液体（水、岩浆）
  Cross = 5, // 十字交叉片（花草、火把、树苗、农作物、蜘蛛网）
  Slab = 6, // 半砖/楼梯近似（半高立方体）
  Flat = 7, // 薄层（地毯、雪层、铁轨、压力板、红石线）
}

// tintMask 位掩码：哪些面需要乘以 tint RGB
export const TINT_TOP = 1;
export const TINT_SIDE = 2;
export const TINT_BOTTOM = 4;
export const TINT_ALL = TINT_TOP | TINT_SIDE | TINT_BOTTOM;

export interface BlockVisual {
  top: number;
  side: number;
  bottom: number;
  shape: BlockShape;
  tintMask: number;
  r: number;
  g: number;
  b: number;
}

export interface VersionVisualMap {
  version: string;
  /** stateId -> visualId (0 恒为空气) */
  stateToVisual: Uint16Array;
  /** visualId -> 1 表示不透明实心立方体（可用于遮挡剔除） */
  isOpaque: Uint8Array;
  /** 紧凑调色板字节（每条 10 字节），直接下发给前端 */
  paletteBytes: Uint8Array;
  /** 调色板条目数 */
  paletteCount: number;
  /** 通过 block.name（1.8–1.12 无 stateId 或回退）查找 visualId */
  nameToVisual: Map<string, number>;
}

const SOLID = ATLAS_TILES.__solid ?? 0;
const CHEST = ATLAS_TILES.__chest ?? SOLID;

function tile(name: string, fallback = SOLID): number {
  const v = ATLAS_TILES[name];
  return v !== undefined ? v : fallback;
}

function rgb(hex: number): [number, number, number] {
  return [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255];
}

// 16 种标准颜色（用于 1.13+ 扁平化彩色方块名解析）
const COLORS = [
  "white",
  "orange",
  "magenta",
  "light_blue",
  "yellow",
  "lime",
  "pink",
  "gray",
  "light_gray",
  "cyan",
  "purple",
  "blue",
  "brown",
  "green",
  "red",
  "black",
] as const;

const COLOR_HEX: Record<string, number> = {
  white: 0xf4f4f4,
  orange: 0xe87b22,
  magenta: 0xc249b5,
  light_blue: 0x5aa7da,
  yellow: 0xf0c934,
  lime: 0x72be28,
  pink: 0xeb8faa,
  gray: 0x4c5156,
  light_gray: 0x9c9c96,
  silver: 0x9c9c96,
  cyan: 0x208f99,
  purple: 0x7e34b5,
  blue: 0x354aa8,
  brown: 0x73492a,
  green: 0x526d24,
  red: 0xb02e26,
  black: 0x242428,
};

function colorTo112(c: string): string {
  return c === "light_gray" ? "silver" : c;
}

// 木材类型 → 1.12.2 贴图后缀与新版本色偏
const WOOD_112: Record<string, { suffix: string; tint?: number }> = {
  oak: { suffix: "oak" },
  spruce: { suffix: "spruce" },
  birch: { suffix: "birch" },
  jungle: { suffix: "jungle" },
  acacia: { suffix: "acacia" },
  dark_oak: { suffix: "big_oak" },
  mangrove: { suffix: "acacia", tint: 0xa84840 },
  cherry: { suffix: "birch", tint: 0xf2b8c4 },
  bamboo: { suffix: "birch", tint: 0xd8c660 },
  crimson: { suffix: "spruce", tint: 0x9a3656 },
  warped: { suffix: "birch", tint: 0x369a8a },
  pale_oak: { suffix: "birch", tint: 0xe6e0d8 },
};

function vis(
  top: number,
  side = top,
  bottom = top,
  shape: BlockShape = BlockShape.Cube,
  tintHex = 0xffffff,
  tintMask = tintHex === 0xffffff ? 0 : TINT_ALL,
): BlockVisual {
  const [r, g, b] = rgb(tintHex);
  return { top, side, bottom, shape, tintMask, r, g, b };
}

const AIR_VISUAL: BlockVisual = vis(0, 0, 0, BlockShape.Air);

// 常见精确方块名映射（覆盖 1.8 ~ 1.21.4 高频方块）
function resolveBlockVisual(rawName: string): BlockVisual {
  const name = rawName.toLowerCase();
  if (
    !name ||
    name === "air" ||
    name === "cave_air" ||
    name === "void_air" ||
    name === "barrier" ||
    name === "structure_void" ||
    name === "light"
  ) {
    return AIR_VISUAL;
  }

  // ===== 液体 =====
  if (name === "water" || name === "flowing_water" || name === "bubble_column") {
    return vis(tile("water_still"), tile("water_still"), tile("water_still"), BlockShape.Liquid, 0x3f76e4, TINT_ALL);
  }
  if (name === "lava" || name === "flowing_lava") {
    return vis(tile("lava_still"), tile("lava_still"), tile("lava_still"), BlockShape.Liquid);
  }

  // ===== 自然地形 =====
  if (name === "grass" || name === "grass_block") {
    return vis(tile("grass_top"), tile("grass_side"), tile("dirt"), BlockShape.Cube, 0x7cbd6b, TINT_TOP);
  }
  if (name === "mycelium") {
    return vis(tile("mycelium_top"), tile("mycelium_side"), tile("dirt"));
  }
  if (name === "podzol") {
    return vis(tile("dirt_podzol_top"), tile("dirt_podzol_side"), tile("dirt"));
  }
  if (name === "dirt_path" || name === "grass_path") {
    return vis(tile("grass_path_top"), tile("grass_path_side"), tile("dirt"));
  }
  if (name === "farmland") {
    return vis(tile("farmland_wet"), tile("dirt"), tile("dirt"));
  }
  if (name === "dirt" || name === "coarse_dirt" || name === "rooted_dirt") {
    return vis(tile(name === "coarse_dirt" ? "coarse_dirt" : "dirt"));
  }
  if (name === "mud" || name === "packed_mud") {
    return vis(tile("dirt"), tile("dirt"), tile("dirt"), BlockShape.Cube, 0x625a64);
  }
  if (name === "moss_block") {
    return vis(tile("grass_top"), tile("grass_top"), tile("grass_top"), BlockShape.Cube, 0x648836);
  }
  if (name === "moss_carpet") {
    return vis(tile("grass_top"), tile("grass_top"), tile("grass_top"), BlockShape.Flat, 0x648836);
  }

  // ===== 石头 / 深板岩 / 矿石 =====
  if (name === "stone") return vis(tile("stone"));
  if (name === "smooth_stone") return vis(tile("stone_slab_top"), tile("stone_slab_side"), tile("stone_slab_top"));
  if (name === "granite" || name === "polished_granite") {
    return vis(tile(name === "polished_granite" ? "stone_granite_smooth" : "stone_granite"));
  }
  if (name === "diorite" || name === "polished_diorite") {
    return vis(tile(name === "polished_diorite" ? "stone_diorite_smooth" : "stone_diorite"));
  }
  if (name === "andesite" || name === "polished_andesite") {
    return vis(tile(name === "polished_andesite" ? "stone_andesite_smooth" : "stone_andesite"));
  }
  if (name === "cobblestone") return vis(tile("cobblestone"));
  if (name === "mossy_cobblestone") return vis(tile("cobblestone_mossy"));
  if (name === "stone_bricks" || name === "stonebrick") return vis(tile("stonebrick"));
  if (name === "mossy_stone_bricks") return vis(tile("stonebrick_mossy"));
  if (name === "cracked_stone_bricks") return vis(tile("stonebrick_cracked"));
  if (name === "chiseled_stone_bricks") return vis(tile("stonebrick_carved"));
  if (name === "bedrock") return vis(tile("bedrock"));
  if (name === "obsidian" || name === "crying_obsidian") return vis(tile("obsidian"));
  if (name === "sand") return vis(tile("sand"));
  if (name === "red_sand") return vis(tile("red_sand"));
  if (name === "gravel") return vis(tile("gravel"));
  if (name === "clay") return vis(tile("clay"));
  if (name === "sandstone" || name === "cut_sandstone" || name === "smooth_sandstone" || name === "chiseled_sandstone") {
    return vis(tile("sandstone_top"), tile("sandstone_normal"), tile("sandstone_bottom"));
  }
  if (name === "red_sandstone" || name === "cut_red_sandstone" || name === "smooth_red_sandstone") {
    return vis(tile("red_sandstone_top"), tile("red_sandstone_normal"), tile("red_sandstone_bottom"));
  }
  if (name === "bricks" || name === "brick_block") return vis(tile("brick"));
  if (name === "netherrack") return vis(tile("netherrack"));
  if (name === "nether_bricks" || name === "nether_brick") return vis(tile("nether_brick"));
  if (name === "red_nether_bricks" || name === "red_nether_brick") return vis(tile("red_nether_brick"));
  if (name === "soul_sand" || name === "soul_soil") return vis(tile("soul_sand"));
  if (name === "glowstone") return vis(tile("glowstone"));
  if (name === "magma" || name === "magma_block") return vis(tile("magma"));
  if (name === "end_stone") return vis(tile("end_stone"));
  if (name === "end_stone_bricks" || name === "end_bricks") return vis(tile("end_bricks"));
  if (name === "purpur_block" || name === "purpur_pillar") return vis(tile("purpur_block"));
  if (name === "quartz_block" || name === "smooth_quartz" || name === "quartz_pillar" || name === "chiseled_quartz_block") {
    return vis(tile("quartz_block_top"), tile("quartz_block_side"), tile("quartz_block_bottom"));
  }
  if (name === "prismarine" || name === "prismarine_bricks" || name === "dark_prismarine") {
    return vis(tile(name === "dark_prismarine" ? "prismarine_dark" : name === "prismarine_bricks" ? "prismarine_bricks" : "prismarine_rough"));
  }
  if (name === "sea_lantern") return vis(tile("sea_lantern"));
  if (name === "bone_block") return vis(tile("bone_block_top"), tile("bone_block_side"), tile("bone_block_top"));
  if (name === "hay_block") return vis(tile("hay_block_top"), tile("hay_block_side"), tile("hay_block_top"));
  if (name === "snow_block") return vis(tile("snow"));
  if (name === "snow" || name === "snow_layer") return vis(tile("snow"), tile("snow"), tile("snow"), BlockShape.Flat);
  if (name === "ice" || name === "frosted_ice") {
    return vis(tile("ice"), tile("ice"), tile("ice"), BlockShape.Translucent);
  }
  if (name === "packed_ice" || name === "blue_ice") return vis(tile("ice_packed"));
  if (name === "slime" || name === "slime_block") {
    return vis(tile("slime"), tile("slime"), tile("slime"), BlockShape.Translucent);
  }
  if (name === "honey_block") {
    return vis(tile("slime"), tile("slime"), tile("slime"), BlockShape.Translucent, 0xf2b028);
  }

  // 深板岩 / 凝灰岩 / 玄武岩 / 黑石 / 方解石 / 紫水晶
  if (name.includes("deepslate") && !name.includes("ore")) {
    const base = name.includes("brick") ? "stonebrick" : name.includes("cobble") ? "cobblestone" : "stone";
    const shape = name.endsWith("_slab") || name.endsWith("_stairs") ? BlockShape.Slab : BlockShape.Cube;
    return vis(tile(base), tile(base), tile(base), shape, 0x6c7078);
  }
  if (name.includes("blackstone")) {
    const base = name.includes("brick") ? "stonebrick" : "cobblestone";
    const shape = name.endsWith("_slab") || name.endsWith("_stairs") ? BlockShape.Slab : BlockShape.Cube;
    return vis(tile(base), tile(base), tile(base), shape, 0x423e48);
  }
  if (name.includes("basalt") || name.includes("tuff")) {
    return vis(tile("stone_andesite"), tile("stone_andesite"), tile("stone_andesite"), BlockShape.Cube, 0x767874);
  }
  if (name === "calcite" || name === "dripstone_block") {
    return vis(tile("stone_diorite"), tile("stone_diorite"), tile("stone_diorite"), BlockShape.Cube, name === "calcite" ? 0xf2f0ec : 0x988270);
  }
  if (name.includes("amethyst")) {
    return vis(tile("quartz_block_side"), tile("quartz_block_side"), tile("quartz_block_side"), BlockShape.Cube, 0x9a64d0);
  }

  // 矿石与金属块
  if (name.includes("diamond_ore")) return vis(tile("diamond_ore"));
  if (name.includes("emerald_ore")) return vis(tile("emerald_ore"));
  if (name.includes("gold_ore")) return vis(tile("gold_ore"));
  if (name.includes("iron_ore")) return vis(tile("iron_ore"));
  if (name.includes("coal_ore")) return vis(tile("coal_ore"));
  if (name.includes("lapis_ore")) return vis(tile("lapis_ore"));
  if (name.includes("redstone_ore")) return vis(tile("redstone_ore"));
  if (name.includes("quartz_ore")) return vis(tile("quartz_ore"));
  if (name.includes("copper_ore")) return vis(tile("iron_ore"), tile("iron_ore"), tile("iron_ore"), BlockShape.Cube, 0xd88868);
  if (name === "ancient_debris") return vis(tile("soul_sand"), tile("soul_sand"), tile("soul_sand"), BlockShape.Cube, 0x785648);
  if (name === "diamond_block") return vis(tile("diamond_block"));
  if (name === "emerald_block") return vis(tile("emerald_block"));
  if (name === "gold_block") return vis(tile("gold_block"));
  if (name === "iron_block") return vis(tile("iron_block"));
  if (name === "coal_block") return vis(tile("coal_block"));
  if (name === "lapis_block") return vis(tile("lapis_block"));
  if (name === "redstone_block") return vis(tile("redstone_block"));
  if (name === "netherite_block") return vis(tile("iron_block"), tile("iron_block"), tile("iron_block"), BlockShape.Cube, 0x48444a);
  if (name.includes("copper")) {
    const cTint = name.includes("oxidized") ? 0x52a88a : name.includes("weathered") ? 0x74a47c : name.includes("exposed") ? 0xaa8068 : 0xc87452;
    return vis(tile("iron_block"), tile("iron_block"), tile("iron_block"), BlockShape.Cube, cTint);
  }

  // ===== 功能方块 =====
  if (name === "chest" || name === "trapped_chest" || name === "ender_chest" || name === "barrel") {
    return vis(CHEST, CHEST, CHEST, BlockShape.Cube, name === "ender_chest" ? 0x3a6468 : 0xffffff);
  }
  if (name === "crafting_table") {
    return vis(tile("crafting_table_top"), tile("crafting_table_front"), tile("planks_oak"));
  }
  if (name === "furnace" || name === "lit_furnace" || name === "blast_furnace" || name === "smoker") {
    return vis(tile("furnace_top"), tile(name === "lit_furnace" ? "furnace_front_on" : "furnace_front_off"), tile("furnace_top"));
  }
  if (name === "bookshelf" || name === "chiseled_bookshelf") {
    return vis(tile("planks_oak"), tile("bookshelf"), tile("planks_oak"));
  }
  if (name === "tnt") return vis(tile("tnt_top"), tile("tnt_side"), tile("tnt_bottom"));
  if (name === "pumpkin" || name === "carved_pumpkin" || name === "jack_o_lantern" || name === "lit_pumpkin") {
    return vis(tile("pumpkin_top"), tile(name.includes("lantern") || name === "lit_pumpkin" ? "pumpkin_face_on" : "pumpkin_side"), tile("pumpkin_top"));
  }
  if (name === "melon" || name === "melon_block") {
    return vis(tile("melon_top"), tile("melon_side"), tile("melon_top"));
  }
  if (name === "cactus") return vis(tile("cactus_top"), tile("cactus_side"), tile("cactus_bottom"));
  if (name === "sponge" || name === "wet_sponge") return vis(tile(name === "wet_sponge" ? "sponge_wet" : "sponge"));
  if (name === "beacon") return vis(tile("beacon"), tile("beacon"), tile("beacon"), BlockShape.Translucent);
  if (name === "enchanting_table" || name === "enchantment_table") {
    return vis(tile("enchanting_table_top"), tile("enchanting_table_side"), tile("enchanting_table_bottom"), BlockShape.Slab);
  }
  if (name === "anvil" || name.endsWith("_anvil")) {
    return vis(tile("anvil_top_damaged_0"), tile("anvil_base"), tile("anvil_base"), BlockShape.Slab);
  }
  if (name === "hopper") return vis(tile("hopper_top"), tile("hopper_outside"), tile("hopper_inside"));
  if (name === "dispenser" || name === "dropper") {
    return vis(tile("furnace_top"), tile(name === "dropper" ? "dropper_front_horizontal" : "dispenser_front_horizontal"), tile("furnace_top"));
  }
  if (name === "observer") return vis(tile("observer_top"), tile("observer_front"), tile("observer_top"));
  if (name.includes("piston")) return vis(tile("piston_top_normal"), tile("piston_side"), tile("piston_bottom"));
  if (name === "spawner" || name === "mob_spawner") return vis(tile("mob_spawner"), tile("mob_spawner"), tile("mob_spawner"), BlockShape.Cutout);
  if (name === "jukebox" || name === "note_block" || name === "noteblock") {
    return vis(tile(name === "jukebox" ? "jukebox_top" : "noteblock"), tile("noteblock"), tile("noteblock"));
  }
  if (name === "redstone_lamp" || name === "lit_redstone_lamp") {
    return vis(tile(name === "lit_redstone_lamp" ? "redstone_lamp_on" : "redstone_lamp_off"));
  }
  if (name === "lantern" || name === "soul_lantern") {
    return vis(tile("torch_on"), tile("torch_on"), tile("torch_on"), BlockShape.Cross);
  }
  if (name.includes("bed") && !name.includes("bedrock")) {
    return vis(tile("wool_colored_red"), tile("planks_oak"), tile("planks_oak"), BlockShape.Slab);
  }
  if (name.includes("shulker_box")) {
    const col = COLORS.find((c) => name.startsWith(`${c}_`));
    const t = col ? tile(`shulker_top_${colorTo112(col)}`, tile("shulker_top_purple")) : tile("shulker_top_purple");
    return vis(t);
  }

  // ===== 玻璃 =====
  if (name === "glass" || name === "tinted_glass") {
    return vis(tile("glass"), tile("glass"), tile("glass"), BlockShape.Translucent);
  }
  if (name === "glass_pane" || name === "iron_bars") {
    const t = tile(name === "iron_bars" ? "iron_bars" : "glass");
    return vis(t, t, t, BlockShape.Cutout);
  }
  if (name.includes("stained_glass")) {
    const col = COLORS.find((c) => name.startsWith(`${c}_`));
    const t = col ? tile(`glass_${colorTo112(col)}`, tile("glass")) : tile("glass");
    return vis(t, t, t, BlockShape.Translucent);
  }

  // ===== 树叶 =====
  if (name === "leaves" || name === "leaves2" || name.endsWith("_leaves")) {
    let tintHex = 0x62a844;
    if (name.includes("birch")) tintHex = 0x80a755;
    else if (name.includes("spruce")) tintHex = 0x528852;
    else if (name.includes("cherry")) tintHex = 0xf4a8c0;
    else if (name.includes("azalea")) tintHex = 0x70a040;
    const leafTile = tile("leaves_oak", tile("leaves_birch"));
    return vis(leafTile, leafTile, leafTile, BlockShape.Cutout, tintHex, TINT_ALL);
  }

  // ===== 木材系（原木、木板、楼梯、半砖、栅栏、门、牌子、活板门） =====
  const woodKey = Object.keys(WOOD_112).find((w) => name.includes(w));
  const wood = woodKey ? WOOD_112[woodKey] : null;
  if (name === "log" || name === "log2" || name.endsWith("_log") || name.endsWith("_wood") || name.endsWith("_stem") || name.endsWith("_hyphae")) {
    const suf = wood ? wood.suffix : "oak";
    const tSide = tile(`log_${suf}`, tile("log_oak"));
    const tTop = tile(`log_${suf}_top`, tile("log_oak_top"));
    return vis(tTop, tSide, tTop, BlockShape.Cube, wood?.tint ?? 0xffffff);
  }
  if (name === "planks" || name.endsWith("_planks")) {
    const suf = wood ? wood.suffix : "oak";
    return vis(tile(`planks_${suf}`, tile("planks_oak")), undefined, undefined, BlockShape.Cube, wood?.tint ?? 0xffffff);
  }
  if (name.endsWith("_slab") || name === "stone_slab" || name === "wooden_slab" || name === "stone_slab2") {
    const suf = wood ? wood.suffix : null;
    const t = suf
      ? tile(`planks_${suf}`, tile("planks_oak"))
      : name.includes("cobble")
        ? tile("cobblestone")
        : name.includes("brick")
          ? tile("stonebrick")
          : name.includes("sandstone")
            ? tile("sandstone_top")
            : tile("stone_slab_top");
    return vis(t, t, t, BlockShape.Slab, wood?.tint ?? 0xffffff);
  }
  if (name.endsWith("_stairs")) {
    const suf = wood ? wood.suffix : null;
    const t = suf
      ? tile(`planks_${suf}`, tile("planks_oak"))
      : name.includes("cobble")
        ? tile("cobblestone")
        : name.includes("brick")
          ? tile("stonebrick")
          : name.includes("quartz")
            ? tile("quartz_block_side")
            : tile("stone");
    return vis(t, t, t, BlockShape.Slab, wood?.tint ?? 0xffffff);
  }
  if (name.includes("fence") || name.includes("wall") && !name.includes("sign") && !name.includes("torch") && !name.includes("banner")) {
    const suf = wood ? wood.suffix : null;
    const t = suf ? tile(`planks_${suf}`, tile("planks_oak")) : tile("cobblestone");
    return vis(t, t, t, BlockShape.Slab, wood?.tint ?? 0xffffff);
  }
  if (name.includes("door") && !name.includes("trapdoor")) {
    const t = name.includes("iron") ? tile("door_iron_upper") : tile("door_wood_upper");
    return vis(t, t, t, BlockShape.Cutout, wood?.tint ?? 0xffffff);
  }
  if (name.includes("trapdoor")) {
    const t = name.includes("iron") ? tile("iron_trapdoor") : tile("trapdoor");
    return vis(t, t, t, BlockShape.Flat, wood?.tint ?? 0xffffff);
  }
  if (name.includes("sign") || name.includes("banner")) {
    return vis(tile("planks_oak"), tile("planks_oak"), tile("planks_oak"), BlockShape.Cross);
  }

  // ===== 彩色方块（羊毛 / 地毯 / 混凝土 / 混凝土粉末 / 陶瓦） =====
  const matchedColor = COLORS.find((c) => name.startsWith(`${c}_`));
  if (name === "wool" || name.endsWith("_wool")) {
    const c112 = matchedColor ? colorTo112(matchedColor) : "white";
    return vis(tile(`wool_colored_${c112}`, tile("wool_colored_white")));
  }
  if (name === "carpet" || name.endsWith("_carpet")) {
    const c112 = matchedColor ? colorTo112(matchedColor) : "white";
    const t = tile(`wool_colored_${c112}`, tile("wool_colored_white"));
    return vis(t, t, t, BlockShape.Flat);
  }
  if (name === "concrete" || name.endsWith("_concrete")) {
    const c112 = matchedColor ? colorTo112(matchedColor) : "white";
    return vis(tile(`concrete_${c112}`, tile("concrete_white")));
  }
  if (name === "concrete_powder" || name.endsWith("_concrete_powder")) {
    const c112 = matchedColor ? colorTo112(matchedColor) : "white";
    return vis(tile(`concrete_powder_${c112}`, tile("concrete_powder_white")));
  }
  if (name === "hardened_clay" || name === "terracotta") {
    return vis(tile("hardened_clay"));
  }
  if (name.includes("terracotta") || name.includes("stained_hardened_clay")) {
    const c112 = matchedColor ? colorTo112(matchedColor) : "white";
    return vis(tile(`hardened_clay_stained_${c112}`, tile("hardened_clay")));
  }

  // ===== 植物 / 火把 / 农作物 / 蜘蛛网（十字交叉面） =====
  if (name.includes("torch")) {
    const t = name.includes("redstone") ? tile("redstone_torch_on") : tile("torch_on");
    return vis(t, t, t, BlockShape.Cross);
  }
  if (name === "fire" || name === "soul_fire") {
    return vis(tile("fire_layer_0"), tile("fire_layer_0"), tile("fire_layer_0"), BlockShape.Cross);
  }
  if (name === "web" || name === "cobweb") {
    return vis(tile("web"), tile("web"), tile("web"), BlockShape.Cross);
  }
  if (name === "reeds" || name === "sugar_cane" || name === "bamboo") {
    return vis(tile("reeds"), tile("reeds"), tile("reeds"), BlockShape.Cross, 0x7cbd6b, TINT_ALL);
  }
  if (
    name === "tallgrass" ||
    name === "short_grass" ||
    name === "tall_grass" ||
    name === "fern" ||
    name === "large_fern" ||
    name === "seagrass" ||
    name === "tall_seagrass" ||
    name === "kelp" ||
    name === "kelp_plant"
  ) {
    return vis(tile("tallgrass"), tile("tallgrass"), tile("tallgrass"), BlockShape.Cross, 0x72b658, TINT_ALL);
  }
  if (name === "deadbush" || name === "dead_bush") {
    return vis(tile("deadbush"), tile("deadbush"), tile("deadbush"), BlockShape.Cross);
  }
  if (name === "vine" || name === "glow_lichen") {
    return vis(tile("vine"), tile("vine"), tile("vine"), BlockShape.Cross, 0x62a844, TINT_ALL);
  }
  if (name.includes("sapling") || name.includes("mushroom")) {
    const t = name.includes("mushroom")
      ? tile(name.includes("red") ? "mushroom_red" : "mushroom_brown")
      : tile("sapling_oak");
    return vis(t, t, t, BlockShape.Cross);
  }
  if (
    name === "wheat" ||
    name === "carrots" ||
    name === "potatoes" ||
    name === "beetroots" ||
    name === "nether_wart" ||
    name.includes("flower") ||
    name === "dandelion" ||
    name === "poppy" ||
    name === "blue_orchid" ||
    name === "allium" ||
    name === "azure_bluet" ||
    name === "oxeye_daisy" ||
    name === "cornflower" ||
    name === "lily_of_the_valley" ||
    name === "sunflower" ||
    name === "lilac" ||
    name === "rose_bush" ||
    name === "peony" ||
    name.includes("tulip") ||
    name === "yellow_flower" ||
    name === "red_flower" ||
    name === "double_plant"
  ) {
    const t = name === "wheat"
      ? tile("wheat_stage_5")
      : name === "carrots"
        ? tile("carrots_stage_3")
        : name === "potatoes"
          ? tile("potatoes_stage_3")
          : name === "nether_wart"
            ? tile("nether_wart_stage_2")
            : name.includes("dandelion") || name === "yellow_flower" || name === "sunflower"
              ? tile("flower_dandelion")
              : tile("flower_rose");
    return vis(t, t, t, BlockShape.Cross);
  }

  // ===== 薄层（铁轨 / 梯子 / 压力板 / 红石 / 按钮） =====
  if (name.includes("rail")) {
    const t = name.includes("powered") || name.includes("golden") ? tile("rail_golden_powered") : tile("rail_normal");
    return vis(t, t, t, BlockShape.Flat);
  }
  if (name === "ladder") return vis(tile("ladder"), tile("ladder"), tile("ladder"), BlockShape.Cross);
  if (name.includes("pressure_plate") || name.includes("button") || name.includes("redstone_wire") || name.includes("repeater") || name.includes("comparator") || name === "lily_pad" || name === "waterlily") {
    const t = name.includes("lily")
      ? tile("waterlily")
      : name.includes("redstone") || name.includes("repeater") || name.includes("comparator")
        ? tile("redstone_block")
        : tile("stone");
    return vis(t, t, t, BlockShape.Flat, name.includes("lily") ? 0x5ea648 : 0xffffff);
  }

  // ===== 直接命中 1.12.2 图集文件名 =====
  if (ATLAS_TILES[name] !== undefined) {
    return vis(ATLAS_TILES[name]);
  }
  if (ATLAS_TILES[`${name}_side`] !== undefined) {
    return vis(tile(`${name}_top`, ATLAS_TILES[`${name}_side`]), ATLAS_TILES[`${name}_side`], tile(`${name}_bottom`, ATLAS_TILES[`${name}_side`]));
  }

  // ===== 兜底：若含颜色前缀则按色块渲染，否则用浅灰石头 =====
  if (matchedColor && COLOR_HEX[matchedColor]) {
    return vis(SOLID, SOLID, SOLID, BlockShape.Cube, COLOR_HEX[matchedColor]);
  }
  return vis(tile("stone"), tile("stone"), tile("stone"), BlockShape.Cube, 0xd8d8dc);
}

const versionCache = new Map<string, VersionVisualMap>();
const versionCacheLimit = process.env.MCBOT_LOW_MEMORY === "1" ? 4 : 12;

/**
 * 为指定 MC 版本构建并缓存「stateId -> 紧凑 visualId + 调色板字节」映射表。
 * 相同外观的方块状态自动去重，通常整个版本压到 150~280 个 Visual ID（调色板仅 1.5~2.8 KB）。
 */
export function getVersionVisualMap(version: string): VersionVisualMap {
  const cached = versionCache.get(version);
  if (cached) {
    versionCache.delete(version);
    versionCache.set(version, cached);
    return cached;
  }

  let mcData: any = null;
  try {
    mcData = require("minecraft-data")(version);
  } catch {
    mcData = null;
  }

  const visuals: BlockVisual[] = [AIR_VISUAL]; // 0 恒为空气
  const dedup = new Map<string, number>();
  const nameToVisual = new Map<string, number>();

  const intern = (v: BlockVisual): number => {
    if (v.shape === BlockShape.Air) return 0;
    const key = `${v.top}:${v.side}:${v.bottom}:${v.shape}:${v.tintMask}:${v.r}:${v.g}:${v.b}`;
    let id = dedup.get(key);
    if (id === undefined) {
      id = visuals.length;
      visuals.push(v);
      dedup.set(key, id);
    }
    return id;
  };

  let maxStateId = 0;
  const blocksByStateId = mcData?.blocksByStateId;
  if (blocksByStateId) {
    for (const k of Object.keys(blocksByStateId)) {
      const sid = Number(k);
      if (Number.isInteger(sid) && sid > maxStateId) maxStateId = sid;
    }
  }
  // 1.8 ~ 1.12 兼容：至少预留 type<<4|meta 空间
  const blocksArray = mcData?.blocksArray || [];
  for (const b of blocksArray) {
    const hi = ((b.id ?? 0) << 4) | 15;
    if (hi > maxStateId) maxStateId = hi;
    if (typeof b.maxStateId === "number" && b.maxStateId > maxStateId) maxStateId = b.maxStateId;
  }

  const stateToVisual = new Uint16Array(Math.min(maxStateId + 1, 65536));

  if (blocksByStateId) {
    for (const [k, blk] of Object.entries(blocksByStateId)) {
      const sid = Number(k);
      if (!Number.isInteger(sid) || sid < 0 || sid >= stateToVisual.length) continue;
      const name = String((blk as any)?.name || "");
      let vid = nameToVisual.get(name);
      if (vid === undefined) {
        vid = intern(resolveBlockVisual(name));
        nameToVisual.set(name, vid);
      }
      stateToVisual[sid] = vid;
    }
  } else {
    // 1.8 ~ 1.12 无 blocksByStateId 时按 id<<4|meta 填充
    for (const b of blocksArray) {
      const name = String(b.name || "");
      let vid = nameToVisual.get(name);
      if (vid === undefined) {
        vid = intern(resolveBlockVisual(name));
        nameToVisual.set(name, vid);
      }
      const base = (b.id ?? 0) << 4;
      for (let m = 0; m < 16; m++) {
        if (base + m < stateToVisual.length) stateToVisual[base + m] = vid;
      }
    }
  }

  // 1.12.2 常见按 metadata 区分颜色/木材的方块精修（wool / planks / log / stained_glass / concrete / stone / leaves）
  const applyMetaOverrides = (blockName: string, metaNames: string[]) => {
    const blk = mcData?.blocksByName?.[blockName];
    if (!blk || blk.id == null) return;
    const base = typeof blk.minStateId === "number" && blocksByStateId ? blk.minStateId : blk.id << 4;
    for (let m = 0; m < metaNames.length; m++) {
      const sid = base + m;
      if (sid >= stateToVisual.length) break;
      const vid = intern(resolveBlockVisual(metaNames[m]));
      stateToVisual[sid] = vid;
    }
  };
  if (mcData?.blocksByName?.wool) {
    applyMetaOverrides(
      "wool",
      COLORS.map((c) => `${c}_wool`),
    );
  }
  if (mcData?.blocksByName?.stained_glass) {
    applyMetaOverrides(
      "stained_glass",
      COLORS.map((c) => `${c}_stained_glass`),
    );
  }
  if (mcData?.blocksByName?.stained_hardened_clay) {
    applyMetaOverrides(
      "stained_hardened_clay",
      COLORS.map((c) => `${c}_terracotta`),
    );
  }
  if (mcData?.blocksByName?.concrete) {
    applyMetaOverrides(
      "concrete",
      COLORS.map((c) => `${c}_concrete`),
    );
  }
  if (mcData?.blocksByName?.planks) {
    applyMetaOverrides("planks", [
      "oak_planks",
      "spruce_planks",
      "birch_planks",
      "jungle_planks",
      "acacia_planks",
      "dark_oak_planks",
    ]);
  }
  if (mcData?.blocksByName?.stone && !mcData?.blocksByName?.granite) {
    applyMetaOverrides("stone", [
      "stone",
      "granite",
      "polished_granite",
      "diorite",
      "polished_diorite",
      "andesite",
      "polished_andesite",
    ]);
  }

  const isOpaque = new Uint8Array(visuals.length);
  // 每条 10 字节: top(u16), side(u16), bottom(u16), shape(u8), tintMask(u8), r(u8), g(u8) ... 等一下需要 11 字节！
  // 修正为 12 字节对齐：top(u16LE), side(u16LE), bottom(u16LE), shape(u8), tintMask(u8), r(u8), g(u8), b(u8), pad(u8)
  const ENTRY_BYTES = 12;
  const paletteBytes = new Uint8Array(visuals.length * ENTRY_BYTES);
  const dv = new DataView(paletteBytes.buffer);
  for (let i = 0; i < visuals.length; i++) {
    const v = visuals[i];
    isOpaque[i] = v.shape === BlockShape.Cube ? 1 : 0;
    const off = i * ENTRY_BYTES;
    dv.setUint16(off, v.top, true);
    dv.setUint16(off + 2, v.side, true);
    dv.setUint16(off + 4, v.bottom, true);
    paletteBytes[off + 6] = v.shape;
    paletteBytes[off + 7] = v.tintMask;
    paletteBytes[off + 8] = v.r;
    paletteBytes[off + 9] = v.g;
    paletteBytes[off + 10] = v.b;
    paletteBytes[off + 11] = 0;
  }

  const result: VersionVisualMap = {
    version,
    stateToVisual,
    isOpaque,
    paletteBytes,
    paletteCount: visuals.length,
    nameToVisual,
  };
  if (mcData) {
    if (versionCache.size >= versionCacheLimit) {
      const oldest = versionCache.keys().next().value;
      if (oldest !== undefined) versionCache.delete(oldest);
    }
    versionCache.set(version, result);
  }
  return result;
}

export { resolveBlockVisual };
