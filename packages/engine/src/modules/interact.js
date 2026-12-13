const { createTaskRun, watchWorld, cancelled } = require('../utils/taskRun');
const gotoWithTimeout = require('../utils/gotoWithTimeout');

module.exports = (botInstance) => {
    const bot = botInstance.bot;
    let mcData = null;
    let pending;
    let disposed = false;
    const clear = () => {
        pending?.run.cancel();
        pending = null;
        mcData = null;
    };
    watchWorld(botInstance, clear);
    botInstance.cleanupHooks.push(() => { disposed = true; clear(); });

    const perform = (key, target, action) => {
        if (disposed || botInstance.bot !== bot) throw cancelled();
        if (pending?.run.current() && pending.key === key && pending.target === target) return pending.promise;
        pending?.run.cancel();
        const run = createTaskRun(botInstance, bot);
        const entry = pending = { key, target, run };
        entry.promise = action(run).finally(() => { if (pending === entry) pending = null; });
        return entry.promise;
    };

    const checkEntity = (run, target, range) => {
        run.check();
        if (!bot.entity?.position || bot.entities?.[target.id] !== target || !target.position || target.isValid === false) {
            throw Error('目标实体不存在或已离开');
        }
        if (!(bot.entity.position.distanceTo(target.position) <= range)) throw Error('目标实体距离过远');
    };

    // 取带颜色的名字（兼容 ChatMessage / 字符串）
    const nameMotd = (v) => {
        if (v == null) return '';
        if (typeof v === 'object') {
            try { if (typeof v.toMotd === 'function') return v.toMotd(); } catch (_e) { /* ignore */ }
            try { const s = v.toString(); if (s && s !== '[object Object]') return s; } catch (_e) { /* ignore */ }
            // JSON 聊天组件 {text, extra}
            if (typeof v.text === 'string' || Array.isArray(v.extra)) {
                const flat = (v.text || '') +
                    (Array.isArray(v.extra) ? v.extra.map(e => (typeof e === 'string' ? e : (e?.text) || '')).join('') : '');
                if (flat) return flat;
            }
            return '';
        }
        return String(v);
    };

    // 返回附近实体数组（供交互页内联显示，不再刷日志）
    botInstance.scanNearbyNPCs = () => {
        if (!bot?.entities || !bot.entity) return [];
        if (!mcData) mcData = botInstance.getMcData();

        // 全息文字判定（通用：按结构特征，不按名字）。服务器用「隐身/marker 盔甲架 + 自定义名」做悬浮全息字。
        const FLAG_INVISIBLE = 0x20; // 实体共享 flags(metadata[0]) 的隐身位，全版本通用
        const hasEquip = (e) => Array.isArray(e.equipment) && e.equipment.some((it) => it);
        const flagsByte = (e) => (e.metadata && typeof e.metadata[0] === 'number') ? e.metadata[0] : 0;
        const isHologram = (e, typeName) => {
            const named = !!(e.customName || (e.metadata && e.metadata[2] != null));
            const invisible = (flagsByte(e) & FLAG_INVISIBLE) !== 0;
            if (typeName === 'armor_stand') return invisible || (named && !hasEquip(e)); // 隐身/有名无装备盔甲架=全息/纯展示
            if (typeName === 'area_effect_cloud' && named) return true; // 少数插件用药水云做全息
            return false;
        };

        const out = [];
        for (const entity of Object.values(bot.entities)) {
            if (!entity?.position || entity === bot.entity || entity.isValid === false) continue;
            if (['object', 'item', 'xp_orb', 'orb'].includes(entity.type)) continue;
            const dist = bot.entity.position.distanceTo(entity.position);
            if (dist >= 32) continue;

            let typeName = entity.name || entity.type;
            if (!Number.isNaN(Number(typeName))) typeName = mcData.entities[typeName]?.name || `id_${typeName}`;
            const holo = isHologram(entity, typeName);
            // 自定义名牌：1.12.2 名牌在 metadata[2]（mineflayer 不一定填 customName），其次 customName，最后玩家名。
            // 保留颜色码（nameRaw）供前端彩色渲染，name 为去色纯文本。
            let src = entity.customName;
            if (src == null && entity.metadata) src = entity.metadata[2];
            let nameRaw = (src != null ? nameMotd(src) : (entity.username || "")).trim();
            let name = nameRaw.replace(/§./gi, '').trim();
            // Citizens 内部占位名「CIT-<hex>」不是名字 → 当作无名(前端回退到类型/「NPC」)，绝不显示这串 id
            if (/^cit-[0-9a-f]+$/i.test(name)) { name = ''; nameRaw = ''; }

            // 区分「真实在线玩家」与「NPC（多为伪装成玩家的 Citizens 实体）」。
            // 真玩家的账号名必为合法 MC 用户名 [A-Za-z0-9_]{1,16}；NPC 名常含中文/星号/空格 → 判为 NPC 不判真人。
            // （等级前缀/称号是显示名，不影响 entity.username，故有称号的真玩家仍判真人。）
            const VALID_MC_NAME = /^[A-Za-z0-9_]{1,16}$/;
            const realPlayer = entity.type === 'player' && !!(bot.players?.[entity.username]) && VALID_MC_NAME.test(entity.username || '');

            out.push({
                id: entity.id,
                type: typeName,
                name: name || null,
                nameRaw: nameRaw || null,
                realPlayer,
                isHologram: holo, // 全息文字（隐身/marker 盔甲架等）→ 前端默认折叠隐藏
                distance: Math.round(dist * 10) / 10,
            });
        }
        out.sort((a, b) => a.distance - b.distance);
        return out;
    };

    botInstance.interactWithNPC = async (input) => {
        if (!bot?.entity?.position) throw new Error('机器人不在线');
        const policy = require('../adapters').getServerAdapter(botInstance.config)?.npcPolicy;
        const custom = policy?.metadataName === true;
        const rawInput = String(input ?? '').trim();
        if (!rawInput) throw Error('请指定交互目标');
        const eligible = entity => entity?.position && entity !== bot.entity && entity.isValid !== false
            && !(policy?.excludeRealPlayers && entity.type === 'player' && bot.players?.[entity.username] && /^[A-Za-z0-9_]{1,16}$/.test(entity.username || ''));
        const target = /^\d+$/.test(rawInput)
            ? bot.entities?.[Number(rawInput)]
            : bot.nearestEntity((entity) => {
                if (!eligible(entity)) return false;
                const name = nameMotd(entity.customName ?? (custom ? entity.metadata?.[2] : null) ?? entity.username);
                return name.replace(/§./gi, '').toLowerCase().includes(rawInput.toLowerCase());
            });

        if (!eligible(target)) {
            const msg = `未找到目标: "${rawInput}"`;
            botInstance.uiLog?.(msg);
            throw new Error(msg);
        }

        return perform(`npc:${target.id}`, target, async run => {
            if (policy?.requireEmptyCursor && bot.inventory?.selectedItem) throw Error('鼠标上还有物品，请先放回');
            const dist = bot.entity.position.distanceTo(target.position);
            // 已经在 3.6 格交互范围内（含隔柜台场景）直接转身右键，0 延迟免寻路
            if (dist > 3.6) {
                const { goals } = require('mineflayer-pathfinder');
                botInstance.uiLog?.('正在同步坐标并靠近...');

                const nearGoal = new goals.GoalNear(target.position.x, target.position.y, target.position.z, 2.5);
                // GoalNear 会结束（GoalFollow 是持续跟随、不收敛），靠近到约 2.5 格。
                // 加 15s 超时：NPC 不可达（隔墙/异层）时 goto 会无限重试、永久挂住整个交互流；超时即停。
                try {
                    await gotoWithTimeout(bot, nearGoal, 15000, { botInstance, noDig: true, taskRun: run });
                } catch (error) {
                    if (error.code === 'TASK_CANCELLED') throw error;
                    throw Error('NPC 不可达，已停止');
                }
            }

            const range = custom && dist > 3.6 ? 3.5 : 3.6;
            checkEntity(run, target, range);
            const at = target.position.offset(0, (target.height || 1.8) / 2, 0);
            await run.wait(() => bot.lookAt(at, true), 3000, '转向');
            checkEntity(run, target, range);
            if (!eligible(target)) throw Error('交互目标已变化');
            if (policy?.requireEmptyCursor && bot.inventory?.selectedItem) throw Error('鼠标上还有物品，请先放回');
            bot.swingArm('right');
            await run.wait(() => bot.activateEntity(target), 5000, '实体交互');
            run.check();

            const label = nameMotd(target.customName ?? target.metadata?.[2]).replace(/§./gi, '').trim() || target.username || target.name || target.id;
            botInstance.uiLog?.(`已右键交互: ${label}`);
            return { ok: true, id: target.id, label };
        });
    };

    botInstance.interactWithBlock = async (x, y, z) => {
        if (!bot?.entity?.position) throw new Error('机器人不在线');
        const vec3 = require('vec3');
        const pos = vec3?.Vec3 ? new vec3.Vec3(x, y, z) : vec3(x, y, z);
        const block = bot.blockAt?.(pos);
        if (!block || block.type === 0) throw new Error('目标位置为空气或区块未加载');

        return perform(`block:${x},${y},${z}`, block.type, async run => {
            const center = block.position.offset(0.5, 0.5, 0.5);
            if (bot.entity.position.distanceTo(center) > 4.2) {
                const { goals } = require('mineflayer-pathfinder');
                const nearGoal = new goals.GoalNear(x, y, z, 3);
                try {
                    await gotoWithTimeout(bot, nearGoal, 10000, { botInstance, noDig: true, taskRun: run });
                } catch (error) {
                    if (error.code === 'TASK_CANCELLED') throw error;
                    throw new Error('目标方块不可达，已停止');
                }
            }
            const readBlock = () => {
                run.check();
                if (!(bot.entity?.position?.distanceTo(center) <= 4.8)) throw Error('距离方块过远，未能走近');
                const current = bot.blockAt(pos);
                if (!current || current.type !== block.type || current.name !== block.name) throw Error('目标方块已变化');
                return current;
            };
            readBlock();
            await run.wait(() => bot.lookAt(center, true), 3000, '转向');
            const current = readBlock();
            bot.swingArm('right');
            await run.wait(() => bot.activateBlock(current), 5000, '方块交互');
            run.check();
            const label = current.displayName || current.name || `${x},${y},${z}`;
            botInstance.uiLog?.(`已右键方块: ${label} (${x}, ${y}, ${z})`);
            return { ok: true, name: label };
        });
    };

    botInstance.attackEntityById = async (entityId) => {
        if (!bot?.entity?.position) throw new Error('机器人不在线');
        const target = bot.entities?.[Number(entityId)];
        if (!target?.position || target === bot.entity) throw new Error('目标实体不存在或已离开');
        const dist = bot.entity.position.distanceTo(target.position);
        if (dist > 4.8) {
            throw new Error(`距离太远（${dist.toFixed(1)}m），请先靠近`);
        }
        return perform(`attack:${target.id}`, target, async run => {
            const at = target.position.offset(0, (target.height || 1.8) / 2, 0);
            await run.wait(() => bot.lookAt(at, true), 3000, '转向');
            checkEntity(run, target, 4.8);
            if (target.health <= 0) throw Error('目标实体已死亡');
            await run.wait(() => bot.attack(target), 3000, '攻击');
            run.check();
            return { ok: true };
        });
    };
};
