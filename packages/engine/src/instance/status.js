// 状态推送与观众门控（从 BotInstance.js 抽出）：
// updateStatus 每 2s 由 statusTimer 驱动；签名去重 + 30s 保活 + 无人观看跳过广播。

module.exports.mixin = {
    // MODB-11：是否有客户端在「看」这个 bot——给周期性重活(背包NBT/计分板/监听推送)做门控，
    // 没人看就跳过这一拍，省掉 bot 多时永久全量空转的 CPU/GC。
    //
    // 本工程是「单主人广播模型」：botManager 注入的 io 是一个广播壳(只有 to()/emit()，to 为空操作，
    // emit 一律 io.emit 广播给所有已认证客户端)，因此「在看某个 bot」≡「有任意客户端连着」。
    // 判定策略（由强到弱，永远 fail-open，宁可多干活也不藏数据）：
    //   1) 能拿到「已连接客户端总数」(真实 IOServer 的 engine.clientsCount / namespace.sockets.size)：
    //      —— 仅当确定为 0(无人连)才返回 false 跳过；>0 即视为有人看。
    //   2) room 已被加入(将来若 botManager 改成真房间)：本 bot room 或 admin room 有 socket → 一定在看(只作「是」的加分，空房间绝不当「否」，避免误藏)。
    //   3) 三者都拿不到(当前广播壳)：返回 true(fail-open)——此时门控为安全空操作，待 io 暴露真实连接数后自动生效。
    hasWatchers() {
        try {
            const io = this.io;
            if (!io) return true;
            // 1) 已连接客户端总数（真实 IOServer 才有；广播壳没有 → 落到 fail-open）
            let clients = null;
            if (io.engine && typeof io.engine.clientsCount === 'number') clients = io.engine.clientsCount;
            else if (io.sockets?.sockets && typeof io.sockets.sockets.size === 'number') clients = io.sockets.sockets.size;
            else if (typeof io.of === 'function') {
                const ns = io.of('/');
                if (ns?.sockets && typeof ns.sockets.size === 'number') clients = ns.sockets.size;
            }
            // 2) room 命中（仅作「确有人看」的加分；空 room 不当「无人」）
            const rooms = io.sockets?.adapter?.rooms;
            if (rooms && typeof rooms.get === 'function') {
                if ((rooms.get(this._room)?.size || 0) > 0) return true;
                if ((rooms.get('admin')?.size || 0) > 0) return true;
            }
            if (clients != null) return clients > 0; // 能确知连接数：0 才跳过
        } catch (_e) { /* 探测失败 → fail-open */ }
        return true; // 拿不到任何可靠信号：保守继续下发
    },

    /**
     * 定期检查 bot 状态变化并触发广播；botManager.translate() 负责从 inst 实时构建 BotSummary，
     * 因此此处不再构造丢弃式的大 payload 对象，仅计算紧凑标量签名并在变化或 30s 保活时发极简通知。
     */
    updateStatus() {
        if (!this.bot?.entity) return;
        const pos = this.bot.entity.position;
        // 持续记录存活时的最后坐标：死亡时 entity 可能已失效，用它当「死亡点」（死亡返回 / 脚本 {deathX/Y/Z}）
        this._lastAlivePos = { x: pos.x, y: pos.y, z: pos.z };
        // 网络延迟（tablist ping，毫秒）；取不到为 null
        const ping = typeof this.bot.player?.ping === 'number' ? this.bot.player.ping : null;
        // 变化检测：坐标取整+生命+饥饿+等级+延迟(25ms 桶)+全模块激活态+地点数作签名。
        // 静止挂机时避免每 2s 空推；无变化时最多 30s 保活推一次，不影响前端在线显示。
        const pingBucket = ping == null ? 'x' : Math.round(ping / 25);
        const cc = this.combatConfig;
        const ccSig = `${cc.enabled ? 1 : 0}/${cc.range}/${cc.maxTargets}/${cc.antiKb ? 1 : 0}/${cc.attackPlayers ? 1 : 0}/${cc.attackMobs ? 1 : 0}`;
        const modBits =
            (this.fishingActive ? 1 : 0) |
            (this.autoMineTask?.active ? 2 : 0) |
            (this.farmTask?.active ? 4 : 0) |
            (this.mobHunterTask?.active ? 8 : 0) |
            (this.followTask?.active ? 16 : 0) |
            (this.trashCleanerTask?.active ? 32 : 0) |
            (this.autoChatTask?.active ? 64 : 0) |
            (this.playerWatchTask?.active ? 128 : 0);
        const scriptName = this._runningScript?.name || (this._customJs ? `JS:${this._customJs.name}` : '');
        const schedules = this.config.settings?.schedules;
        const schedulesLen = Array.isArray(schedules) ? schedules.length : 0;
        const modSig = `${ccSig}|${modBits}|${scriptName}|${this.config.settings?.reconnectDelay || 5}|${schedulesLen}`;
        const sig = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}|${Math.round(this.bot.health)}|${Math.round(this.bot.food)}|${this.bot.experience?.level || 0}|${pingBucket}|${this.savedLocations.length}|${modSig}`;
        const now = Date.now();
        if (sig === this._lastStatusSig && now - this._lastStatusEmitAt < 30000) return;
        this._lastStatusSig = sig;
        this._lastStatusEmitAt = now;
        // 无人观看：签名照常推进（_lastAlivePos 等内部状态已更新），但省掉构建摘要+广播。
        // 新前端连上时 handlers.ts 的 BOTS_SNAPSHOT 提供全量首帧，无回归面。
        if (!this.hasWatchers()) return;
        this.io.to(this._room).to('admin').emit('status', {
            user: this.config.username,
            ownerId: this.config.ownerId,
            online: true,
        });
    },
};
