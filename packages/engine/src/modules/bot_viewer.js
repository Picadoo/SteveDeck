// 机器人实时 3D 视角状态钩子（自研单端口二进制流，由 viewer/viewerServer.ts 提供 /viewer 命名空间）
// 不再依赖 prismarine-viewer，也不再占用 8800-8803 独立端口池。
// 保留 startViewer / stopViewer 轻量兼容接口，确保旧控制面调用与清理钩子零回归。

module.exports = (botInstance) => {
  botInstance._viewerActive = false;

  botInstance.startViewer = (firstPerson = false, viewDistance) => {
    const envDefault = Math.max(2, Math.min(7, Number(process.env.ENGINE_VIEWER_DISTANCE) || 3));
    const vd = Math.max(2, Math.min(7, Number(viewDistance) || envDefault));
    botInstance._viewerFirstPerson = !!firstPerson;
    botInstance._viewerDistance = vd;
    return { mode: "native", firstPerson: !!firstPerson, viewDistance: vd };
  };

  botInstance.stopViewer = () => {
    botInstance._viewerActive = false;
    return true;
  };

  botInstance.cleanupHooks = botInstance.cleanupHooks || [];
  botInstance.cleanupHooks.push(() => {
    botInstance._viewerActive = false;
  });
};
