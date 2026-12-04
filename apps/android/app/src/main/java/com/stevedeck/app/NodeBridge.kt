package com.stevedeck.app

object NodeBridge {
    init {
        // 按依赖顺序显式加载，兼容 Android 7-9 / 部分云手机动态链接器不自动解析二级 DT_NEEDED 的问题
        try {
            System.loadLibrary("c++_shared")
        } catch (_: UnsatisfiedLinkError) {
        }
        System.loadLibrary("node")
        System.loadLibrary("stevedeck_node")
    }

    external fun startNode(
        argv: Array<String>,
        envPairs: Array<String>,
        cwd: String,
        logPath: String,
    ): Int
}
