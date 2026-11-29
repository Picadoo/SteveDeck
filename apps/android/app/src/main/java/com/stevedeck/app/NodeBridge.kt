package com.stevedeck.app

object NodeBridge {
    init {
        System.loadLibrary("stevedeck_node")
    }

    external fun startNode(
        argv: Array<String>,
        envPairs: Array<String>,
        cwd: String,
        logPath: String,
    ): Int
}
