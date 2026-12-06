module.exports = (botInstance) => {
    const bot = botInstance.bot;
    let mcData = null;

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
            if (entity === bot.entity) continue;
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
        const byExactId = /^\d+$/.test(rawInput) ? bot.entities?.[Number(rawInput)] : null;
        const target = (byExactId && byExactId !== bot.entity)
            ? byExactId
            : bot.nearestEntity((entity) => {
                if (entity === bot.entity) return false;
                if (policy?.excludeRealPlayers && entity.type === 'player' && bot.players?.[entity.username] && /^[A-Za-z0-9_]{1,16}$/.test(entity.username || '')) return false;
                const name = (policy?.metadataName ? nameMotd(entity.customName ?? entity.metadata?.[2] ?? entity.username) : entity.customName || entity.username || "").replace(/§./gi, '').toLowerCase();
                return name.includes(rawInput.toLowerCase()) || entity.id.toString() === rawInput;
            });

        if (!target) {
            const msg = `未找到目标: "${rawInput}"`;
            botInstance.io.to(botInstance._room).to('admin').emit('log', {
                user: bot.username,
                ownerId: botInstance.config.ownerId,
                msg
            });
            throw new Error(msg);
        }

        try {
            if (policy?.requireEmptyCursor && bot.inventory?.selectedItem) throw Error('鼠标上还有物品，请先放回');
            const dist = bot.entity.position.distanceTo(target.position);
            // 已经在 3.6 格交互范围内（含隔柜台场景）直接转身右键，0 延迟免寻路
            if (dist > 3.6) {
                const { goals } = require('mineflayer-pathfinder');
                botInstance.io.to(botInstance._room).to('admin').emit('log', {
                    user: bot.username,
                    ownerId: botInstance.config.ownerId,
                    msg: `正在同步坐标并靠近...`
                });

                // GoalNear 会结束（GoalFollow 是持续跟随、不收敛），靠近到约 2.5 格。
                // 加 15s 超时：NPC 不可达（隔墙/异层）时 goto 会无限重试、永久挂住整个交互流；超时即停。
                if (custom) {
                    const movements = botInstance.makeMovements?.();
                    if (movements) { movements.canDig=false;movements.allow1by1towers=false;movements.scafoldingBlocks=[];bot.pathfinder.setMovements(movements); }
                    let timeout;
                    try { await Promise.race([
                        bot.pathfinder.goto(new goals.GoalNear(target.position.x,target.position.y,target.position.z,2.5)),
                        new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error('NPC 不可达，已停止')),15000);}),
                    ]); } finally { clearTimeout(timeout);bot.pathfinder.setGoal(null); }
                    if (!bot.entity || !bot.entities[target.id] || bot.entity.position.distanceTo(target.position)>3.5) throw Error('未靠近 NPC，未发送交互');
                } else {
                    await Promise.race([
                        bot.pathfinder.goto(new goals.GoalNear(target.position.x, target.position.y, target.position.z, 2.5)).catch(() => {}),
                        new Promise((r) => setTimeout(r, 15000)),
                    ]);
                    try { bot.pathfinder.setGoal(null); } catch (_e) { /* 停下，别再推进 */ }
                }
            }

            // 命中点取实体中心；模拟真实客户端右键：先 interact_at(mouse:2) 再 interact(mouse:0)
            const at = target.position.offset(0, (target.height || 1.8) / 2, 0);
            await bot.lookAt(at, true);
            bot.swingArm('right');
            if (!custom) try { await bot.activateEntityAt(target, at); } catch (_e) { /* 部分服不支持 at，忽略 */ }
            try { await bot.activateEntity(target); } catch (_e) { /* 忽略 */ }

            const label = nameMotd(target.customName ?? target.metadata?.[2]).replace(/§./gi, '').trim() || target.username || target.name || target.id;
            botInstance.io.to(botInstance._room).to('admin').emit('log', {
                user: bot.username,
                ownerId: botInstance.config.ownerId,
                msg: `已右键交互: ${label}`
            });
            return { ok: true, id: target.id, label };
        } catch (err) {
            botInstance.io.to(botInstance._room).to('admin').emit('log', {
                user: bot.username,
                ownerId: botInstance.config.ownerId,
                msg: `交互失败: ${err.message}`
            });
            throw err;
        }
    };

    botInstance.interactWithBlock = async (x, y, z) => {
        if (!bot?.entity?.position) throw new Error('机器人不在线');
        const vec3 = require('vec3');
        const pos = vec3?.Vec3 ? new vec3.Vec3(x, y, z) : vec3(x, y, z);
        const block = bot.blockAt?.(pos);
        if (!block || block.type === 0) throw new Error('目标位置为空气或区块未加载');

        const center = block.position.offset(0.5, 0.5, 0.5);
        const dist = bot.entity.position.distanceTo(center);
        if (dist > 4.2) {
            const { goals } = require('mineflayer-pathfinder');
            const movements = botInstance.makeMovements?.();
            if (movements) {
                movements.canDig = false;
                movements.allow1by1towers = false;
                movements.scafoldingBlocks = [];
                bot.pathfinder.setMovements(movements);
            }
            let timeout;
            try {
                await Promise.race([
                    bot.pathfinder.goto(new goals.GoalNear(x, y, z, 3)),
                    new Promise((_, reject) => {
                        timeout = setTimeout(() => reject(new Error('目标方块不可达，已停止')), 10000);
                    }),
                ]);
            } finally {
                clearTimeout(timeout);
                try { bot.pathfinder.setGoal(null); } catch (_e) { /* ignore */ }
            }
            if (!bot.entity || bot.entity.position.distanceTo(center) > 4.8) {
                throw new Error('距离方块过远，未能走近');
            }
        }

        await bot.lookAt(center, true);
        bot.swingArm('right');
        await bot.activateBlock(block);
        const label = block.displayName || block.name || `${x},${y},${z}`;
        botInstance.uiLog?.(`已右键方块: ${label} (${x}, ${y}, ${z})`);
        return { ok: true, name: label };
    };

    botInstance.attackEntityById = async (entityId) => {
        if (!bot?.entity?.position) throw new Error('机器人不在线');
        const target = bot.entities?.[Number(entityId)];
        if (!target || target === bot.entity) throw new Error('目标实体不存在或已离开');
        const dist = bot.entity.position.distanceTo(target.position);
        if (dist > 4.8) {
            throw new Error(`距离太远（${dist.toFixed(1)}m），请先靠近`);
        }
        const at = target.position.offset(0, (target.height || 1.8) / 2, 0);
        await bot.lookAt(at, true);
        bot.swingArm('right');
        await Promise.resolve(bot.attack(target));
        return { ok: true };
    };
};
