const Vec3 = require('vec3');
const { ServerEvents } = require('@mcbot/protocol'); // DESK-6：用协议常量 emit，避免与 TS 端事件名漂移
const { enchantNames, customName, iconId } = require('../utils/items');
const { manualKeyHeld } = require('../utils/taskRun');

module.exports = (botInstance) => {
    const bot = botInstance.bot;
    const inventory = bot.inventory;
    const client = bot._client;
    const epoch = botInstance._epoch;
    let closed = false;
    const connected = () => !closed && !client?.ended && botInstance.bot === bot && bot._client === client
        && botInstance._epoch === epoch && !botInstance.destroyed;
    const current = world => connected() && botInstance._worldEpoch === world;

    // 物品动态日志（操作类，不带 chat 标记）
    const emitItem = (msg) =>
        botInstance.io.to(botInstance._room).to('admin').emit('log', {
            user: bot.username,
            ownerId: botInstance.config.ownerId,
            msg,
            time: new Date().toLocaleTimeString(),
        });

    // 对比全槽位总量，记录净增减：捡到/获得装备(+)、存箱/丢弃/用掉(-)
    const trackItemFlow = (entries) => {
        try {
            const totals = Object.create(null);
            for (const { key, count } of entries) {
                if (key) totals[key] = (totals[key] || 0) + count;
            }
            const prev = botInstance._itemTotals;
            // 登录宽限期：很多服务器登录后由插件数据库回填背包（会瞬间「获得」一大堆），
            // 开局 12 秒内只更新基线、不刷日志，避免刷屏；之后才记录真实增减。
            const inGrace = botInstance.spawnedAt && Date.now() - botInstance.spawnedAt < 12000;
            if (prev && !inGrace) {
                for (const k of new Set([...Object.keys(totals), ...Object.keys(prev)])) {
                    const d = (totals[k] || 0) - (prev[k] || 0);
                    if (d > 0) emitItem(`获得 ${k} ×${d}`);
                    else if (d < 0) emitItem(`失去 ${k} ×${-d}`);
                }
            }
            botInstance._itemTotals = totals;
        } catch (_e) {
            /* ignore */
        }
    };

    const dirty = new Set();
    const cache = [];
    const comparisonMs = 10000;
    const verificationMs = 60000;
    let nextVerification = Date.now() + verificationMs;
    let cacheWorld = botInstance._worldEpoch;
    let verifyAll = true;
    const serializeSlot = (item, index, held, nbt) => {
        if (!item) return { slot: index, name: null };
        const display = nbt?.value?.display?.value;
        const rawName = String(display?.Name?.value ?? item.displayName ?? item.name);
        const lore = display?.Lore?.value?.value;
        return {
            slot: index, name: rawName.replace(/§./gi, ''), display: rawName,
            lore: Array.isArray(lore) ? lore.map(String).join('\n') : '',
            count: item.count, texture: iconId(item), enchants: enchantNames(item), held,
        };
    };
    const payload = items => ({
        user: bot.username, ownerId: botInstance.config.ownerId, _bid: botInstance.config.id, items,
    });
    const resetCache = () => {
        cache.length = 0;
        cacheWorld = botInstance._worldEpoch;
        dirty.clear();
        verifyAll = true;
        botInstance._itemTotals = null;
    };
    const syncInventory = (force = false, target) => {
        if (!connected() || !bot.inventory) return;
        if (cacheWorld !== botInstance._worldEpoch) resetCache();
        const slots = bot.inventory.slots;
        const heldSlot = 36 + (bot.quickBarSlot ?? 0);
        if (target) {
            const items = Array.from(slots, (item, index) => serializeSlot(item, index, index === heldSlot, item?.nbt));
            target.emit(ServerEvents.INVENTORY, payload(items));
            return;
        }
        const watching = force || botInstance.hasWatchers();
        let changed = force || cache.length !== slots.length;
        let flowChanged = !botInstance._itemTotals || cache.length !== slots.length;
        cache.length = slots.length;
        for (let index = 0; index < slots.length; index++) {
            const item = slots[index];
            const held = index === heldSlot;
            const prev = cache[index];
            const count = item?.count, type = item?.type, metadata = item?.metadata, name = item?.name;
            if (!force && !verifyAll && !dirty.has(index) && prev && prev.item === item
                && prev.count === count && prev.type === type && prev.metadata === metadata && prev.name === name
                && prev.held === held && (!watching || prev.view)) continue;
            const nbt = item?.nbt;
            const key = item && (customName({ name, displayName: item.displayName, nbt }) || item.displayName || name);
            const view = watching ? serializeSlot(item, index, held, nbt) : null;
            const signature = view && JSON.stringify(view);
            if (prev?.signature !== signature) changed = true;
            if (prev?.count !== count || prev?.key !== key) flowChanged = true;
            cache[index] = { item, count, type, metadata, name, key, held, view, signature };
        }
        dirty.clear();
        verifyAll = false;
        if (flowChanged) trackItemFlow(cache);
        if (watching && changed) {
            botInstance.io.to(botInstance._room).to('admin').emit(ServerEvents.INVENTORY,
                payload(cache.map(entry => entry.view)));
        }
    };

    // 挂载到实例上供外部调用
    botInstance.syncInventory = syncInventory;

    let activeUse = null;
    let correctionTimer = null;
    const cancelUse = () => {
        const action = activeUse;
        if (!action) return;
        activeUse = null;
        action.cancelDelay?.();
        if (action.ownsSneak && botInstance.bot === bot && !manualKeyHeld(botInstance, 'sneak')) {
            try { bot.setControlState('sneak', false); } catch {}
        }
    };
    const beginAction = () => {
        if (!connected()) throw new Error('背包连接已失效');
        cancelUse();
        return botInstance._worldEpoch;
    };
    const networkDelay = minimum => Math.max(minimum, Math.min(1000, Number(bot.player?.ping) || 0));

    // 背包交互：丢弃 / 装备 / 使用（按槽位）
    const armorDest = (name) => {
        if (/helmet/.test(name)) return 'head';
        if (/chestplate|elytra/.test(name)) return 'torso';
        if (/leggings/.test(name)) return 'legs';
        if (/boots/.test(name)) return 'feet';
        return null;
    };
    botInstance.dropSlot = async (slot) => {
        const it = bot.inventory.slots[slot];
        if (!it) throw new Error('该格为空');
        const world = beginAction();
        await bot.tossStack(it);
        if (current(world)) syncInventory();
    };
    // 穿戴：仅护甲到对应护甲槽（非护甲回退到手）
    botInstance.equipSlot = async (slot) => {
        const it = bot.inventory.slots[slot];
        if (!it) throw new Error('该格为空');
        const world = beginAction();
        await bot.equip(it, armorDest(it.name) || 'hand');
        if (current(world)) syncInventory();
    };
    // 手持：永远拿到主手，不自动穿到护甲槽（想拿在手上时用这个）
    botInstance.holdSlot = async (slot) => {
        const it = bot.inventory.slots[slot];
        if (!it) throw new Error('该格为空');
        const world = beginAction();
        await bot.equip(it, 'hand');
        if (current(world)) syncInventory();
    };
    // 副手（1.9+；1.8 服务器没有副手槽，报可读错误而非协议异常）
    botInstance.offhandSlot = async (slot) => {
        const it = bot.inventory.slots[slot];
        if (!it) throw new Error('该格为空');
        const world = beginAction();
        try {
            await bot.equip(it, 'off-hand');
        } catch (e) {
            const msg = String(e?.message || e);
            throw new Error(/off.?hand|destination|invalid/i.test(msg) ? '放副手失败（1.8 等低版本没有副手槽）' : msg);
        }
        if (current(world)) syncInventory();
    };
    // ===== 书：读页面（成书/书与笔）与回写（书与笔） =====
    // 页面内容在物品 NBT：writable_book 是纯文本页，written_book 是 JSON 聊天组件页（需展平）。
    const flattenJson = (node) => {
        if (node == null) return '';
        if (typeof node === 'string') return node;
        if (Array.isArray(node)) return node.map(flattenJson).join('');
        let s = node.text != null ? String(node.text) : '';
        if (Array.isArray(node.extra)) s += node.extra.map(flattenJson).join('');
        return s;
    };
    const nbtVal = (v) => (v && typeof v === 'object' && 'value' in v ? v.value : v);
    botInstance.readBookSlot = (slot) => {
        const it = bot.inventory.slots[slot];
        if (!it) throw new Error('该格为空');
        const name = String(it.name || '');
        if (!/^(written_book|writable_book)$/.test(name)) throw new Error('该物品不是书');
        const writable = name === 'writable_book';
        const root = (it.nbt?.value) || {};
        let raw = nbtVal(root.pages);
        raw = (raw && Array.isArray(raw.value)) ? raw.value : (Array.isArray(raw) ? raw : []);
        const pages = raw.map((p) => {
            const s = String(nbtVal(p) ?? p ?? '');
            if (!writable && (s.startsWith('{') || s.startsWith('"') || s.startsWith('['))) {
                try { return flattenJson(JSON.parse(s)); } catch (_e) { /* 按原文 */ }
            }
            return s;
        });
        return {
            writable,
            title: root.title != null ? String(nbtVal(root.title)) : null,
            author: root.author != null ? String(nbtVal(root.author)) : null,
            pages,
        };
    };
    botInstance.writeBookSlot = async (slot, pages) => {
        const it = bot.inventory.slots[slot];
        if (!it) throw new Error('该格为空');
        if (String(it.name) !== 'writable_book') throw new Error('只有「书与笔」能编辑（成书是只读的）');
        const list = (Array.isArray(pages) ? pages : [])
            .map((p) => String(p ?? ''))
            .slice(0, 50)               // 原版上限
            .map((p) => p.slice(0, 1024)); // 单页字符上限（宽松裁剪防超包）
        if (list.length === 0) throw new Error('至少要有一页内容');
        const world = beginAction();
        await bot.writeBook(slot, list);
        if (current(world)) syncInventory();
    };

    // 移动到指定槽位：mineflayer 槽号体系（5-8 护甲、9-35 背包、36-44 快捷栏、45 副手）
    botInstance.moveSlot = async (from, to) => {
        from = Number(from); to = Number(to);
        if (!Number.isInteger(from) || !Number.isInteger(to)) throw new Error('槽位无效');
        if (from === to) return;
        const inv = bot.inventory;
        if (from < 0 || to < 0 || from >= inv.slots.length || to >= inv.slots.length) throw new Error('槽位超出范围');
        if (!inv.slots[from]) throw new Error('源格为空');
        const world = beginAction();
        try {
            await bot.moveSlotItem(from, to);
        } catch (e) {
            // 服务器拒绝点击事务（1.12.2 Forge / RPG 反作弊常拒绝绑定物品/锁定槽位的移动）。
            // 此时 mineflayer 本地槽位可能已与服务器脱同步（看着像"物品丢了"）——
            // 延迟强制重拉，让服务器的 set_slot 纠正包落地，恢复真实显示，物品并未真丢。
            if (current(world)) {
                clearTimeout(correctionTimer);
                correctionTimer = setTimeout(() => {
                    correctionTimer = null;
                    if (current(world)) syncInventory(true);
                }, networkDelay(600));
            }
            const msg = String(e?.message || e);
            if (/rejected transaction|reject/i.test(msg)) {
                throw new Error('服务器拒绝了该移动（多为绑定物品 / 锁定槽位 / 反作弊限制）');
            }
            throw e;
        }
        if (current(world)) syncInventory();
    };
    // —— 「使用」物品：忠实模拟一次右键 ——
    // 关键认知：很多物品右键「空气」是无效的，必须右键一个【方块】或【实体】才生效。
    // 旧实现只做了 activateItem()（空挥右键），所以这些物品在背包里「用不了」：
    //   · 盔甲架/刷怪蛋/船/矿车/末影水晶/打火石… → 必须右键【方块】（放置/点燃）
    //   · 染料(给羊)/命名牌/鞍/剪刀/拴绳/桶(挤奶)… → 必须右键【生物】
    // 现在按物品类型选目标，发一次忠实的右键（不重复触发，避免自定义物品被用两次）：
    //   有生物目标 → 右键生物；有落点 → 右键脚下/面前地面；都没有 → 右键空气。
    // 不在这两类里的物品（消耗品、监听「右键空气」的自定义 RPG 物品）走空气分支，行为与旧版一致，不回归。
    const ENTITY_USE = (n) => /(^dye$|_dye$|^ink_sac$|bone_meal|^name_tag$|^saddle$|^shears$|^lead$|_bucket$|^bucket$)/.test(n);
    const BLOCK_USE = (n) =>
        /(^spawn_egg$|_spawn_egg$|armor_stand|end_crystal|^boat$|_boat$|^minecart$|_minecart$|item_frame|painting|^banner$|_banner$|^bed$|_bed$|^sign$|_sign$|flower_pot|^skull$|_head$|flint_and_steel|fire_charge|^lead$|_bucket$|^bucket$)/.test(n);

    // 选一个可放置/可右键的落点：面前一格地面 → 正脚下 → 面前两格（取实心方块，在其顶面操作）
    const pickGroundRef = () => {
        if (!bot.entity) return null;
        const p = bot.entity.position;
        const yaw = bot.entity.yaw;
        const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
        const r = (v) => Math.round(v);
        const spots = [
            p.offset(r(fx), -1, r(fz)),
            p.offset(0, -1, 0),
            p.offset(r(fx * 2), -1, r(fz * 2)),
        ];
        for (const s of spots) {
            const b = bot.blockAt(s);
            if (b && b.boundingBox === 'block') return b;
        }
        return null;
    };
    // 正前方最近的可交互生物（排除玩家/掉落物/经验球/弹射物）
    const pickEntityInFront = (reach = 4) => {
        if (!bot.entities || !bot.entity) return null;
        let best = null, bestD = reach;
        for (const ent of Object.values(bot.entities)) {
            if (ent === bot.entity || !ent.position) continue;
            if (ent.type === 'player') continue;
            if (['object', 'item', 'xp_orb', 'orb', 'projectile', 'other'].includes(ent.type)) continue;
            const d = bot.entity.position.distanceTo(ent.position);
            if (d < bestD) { best = ent; bestD = d; }
        }
        return best;
    };
    const stackKey = item => item && JSON.stringify([item.type, item.name, item.displayName, item.metadata, item.nbt],
        (_, value) => typeof value === 'bigint' ? String(value) : value);
    const totalOf = (nm) => bot.inventory.items().filter((i) => i.name === nm).reduce((s, i) => s + (i.count || 0), 0);

    botInstance.useSlot = async (slot, opts = {}) => {
        const it = bot.inventory.slots[slot];
        if (!it) throw new Error('该格为空');

        const world = beginAction();
        const oldQuickBar = bot.quickBarSlot ?? 0;
        const heldWindowSlot = 36 + oldQuickBar;
        const prevKey = stackKey(inventory.slots[heldWindowSlot]);
        const expected = stackKey(it);
        const action = {};
        activeUse = action;
        const valid = () => activeUse === action && current(world) && bot.entity;
        const heldItem = () => 'heldItem' in bot ? bot.heldItem : inventory.slots[36 + (bot.quickBarSlot ?? 0)];
        const ownsHand = (allowEmpty = false) => {
            if (!valid() || (bot.quickBarSlot ?? 0) !== action.quickBar) return false;
            const held = heldItem();
            return held ? stackKey(held) === expected : allowEmpty;
        };
        const delay = ms => new Promise(resolve => {
            const timer = setTimeout(resolve, ms);
            action.cancelDelay = () => { clearTimeout(timer); resolve(); };
        });
        const restoreHand = async () => {
            if (!ownsHand(true) || slot === heldWindowSlot || bot.currentWindow || inventory.selectedItem) return;
            if (action.quickBar !== oldQuickBar) {
                if (stackKey(inventory.slots[heldWindowSlot]) === prevKey) bot.setQuickBarSlot(oldQuickBar);
            } else if (prevKey && stackKey(inventory.slots[slot]) === prevKey) {
                await bot.equip(inventory.slots[slot], 'hand');
            } else if (!prevKey && heldItem() && !inventory.slots[slot]) {
                await bot.moveSlotItem(heldWindowSlot, slot);
            }
        };
        const finish = async (ms, deactivate = false) => {
            try {
                await delay(ms);
                if (deactivate && ownsHand()) {
                    try { bot.deactivateItem(); } catch {}
                    if (valid()) await delay(networkDelay(200));
                }
                await restoreHand();
            } finally {
                if (activeUse === action) {
                    cancelUse();
                    if (current(world)) syncInventory();
                }
            }
        };
        let deferred = false;
        const scheduleFinish = (ms, deactivate) => {
            deferred = true;
            finish(ms, deactivate).catch(() => {});
        };
        try {
            if (opts.sneak && !bot.getControlState?.('sneak')) {
                bot.setControlState('sneak', true);
                action.ownsSneak = true;
            }
            await bot.equip(it, 'hand');
            if (!valid()) return;
            action.quickBar = bot.quickBarSlot ?? 0;
            if (slot >= 36 && slot <= 44 && 36 + action.quickBar !== slot) return;
            action.ownsHand = ownsHand;
            await delay(networkDelay(120));
            if (!ownsHand()) return;
            const name = it.name || '';
            const label = customName(it) || it.displayName || name;
            const ent = ENTITY_USE(name) && pickEntityInFront(4);
            if (ent) {
                const at = ent.position.offset(0, (ent.height || 1) / 2, 0);
                try { await bot.lookAt(at, true); } catch {}
                if (!ownsHand()) return;
                try { bot.swingArm('right'); } catch {}
                try { await bot.activateEntityAt(ent, at); } catch {}
                if (!ownsHand()) return;
                try { await bot.activateEntity(ent); } catch {}
                if (!valid()) return;
                emitItem(`对 ${ent.displayName || ent.name || ent.username || ent.type || '生物'} 使用 ${label}`);
                scheduleFinish(networkDelay(400));
                return;
            }
            const ref = BLOCK_USE(name) && pickGroundRef();
            if (ref) {
                const before = totalOf(name);
                try { await bot.lookAt(ref.position.offset(0.5, 1, 0.5), true); } catch {}
                if (!ownsHand()) return;
                const placed = await Promise.race([
                    bot.placeBlock(ref, new Vec3(0, 1, 0)).then(() => true).catch(() => false),
                    delay(networkDelay(800)).then(() => false),
                ]);
                action.cancelDelay();
                if (!valid()) return;
                await delay(networkDelay(150));
                if (!valid()) return;
                if (placed || totalOf(name) < before) emitItem(`放置/使用 ${label}`);
                else emitItem(`尚未确认放置/使用 ${label}，未重复操作`);
                scheduleFinish(networkDelay(300));
                return;
            }
            bot.activateItem();
            if (valid()) scheduleFinish(400, true);
        } finally {
            if (!deferred && activeUse === action) cancelUse();
        }
    };

    let syncDebounceTimer = null;
    const scheduleSync = () => {
        if (syncDebounceTimer || !connected()) return;
        const world = botInstance._worldEpoch;
        syncDebounceTimer = setTimeout(() => {
            syncDebounceTimer = null;
            if (current(world)) syncInventory();
        }, 400);
    };
    const onSlot = index => {
        if (Number.isInteger(index) && index >= 0 && index < inventory.slots.length) dirty.add(index);
        else verifyAll = true;
        scheduleSync();
    };
    const onHeld = () => {
        if (activeUse?.ownsHand && !activeUse.ownsHand(true)) cancelUse();
        onSlot(36 + (bot.quickBarSlot ?? 0));
    };
    const clearPending = () => {
        cancelUse();
        clearTimeout(correctionTimer);
        clearTimeout(syncDebounceTimer);
        correctionTimer = syncDebounceTimer = null;
    };
    const onSpawn = () => {
        if (!connected()) return;
        clearPending();
        resetCache();
        scheduleSync();
    };
    bot.on('playerCollect', scheduleSync);
    bot.on('heldItemChanged', onHeld);
    bot.on('spawn', onSpawn);
    inventory.on('updateSlot', onSlot);

    botInstance.timers = botInstance.timers || [];
    const inventoryTimer = setInterval(() => {
        if (!connected() || !botInstance.hasWatchers()) return;
        const now = Date.now();
        if (now >= nextVerification) {
            verifyAll = true;
            nextVerification = now + verificationMs;
        }
        syncInventory();
    }, comparisonMs);
    botInstance.timers.push(inventoryTimer);

    // 添加清理钩子（包含事件监听器清理）
    botInstance.cleanupHooks = botInstance.cleanupHooks || [];
    const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(inventoryTimer);
        clearPending();
        bot.removeListener('playerCollect', scheduleSync);
        bot.removeListener('heldItemChanged', onHeld);
        bot.removeListener('spawn', onSpawn);
        bot.removeListener('end', cleanup);
        client?.removeListener?.('end', cleanup);
        inventory.removeListener('updateSlot', onSlot);
        if (botInstance.bot === bot && botInstance.syncInventory === syncInventory) resetCache();
    };
    bot.once('end', cleanup);
    client?.once?.('end', cleanup);
    botInstance.cleanupHooks.push(cleanup);
};
