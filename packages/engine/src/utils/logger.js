const fs = require('fs');
const path = require('path');

const LOG_LEVELS = {
    ERROR: 0,
    WARN: 1,
    INFO: 2,
    DEBUG: 3
};

class Logger {
    constructor() {
        // 大小写不敏感 + 非法值回落 INFO：原实现 LOG_LEVEL=info（小写）得到 undefined，
        // 所有级别比较全为 false——连 ERROR 都静默不输出，Docker 场景全盲且无提示。
        this.level = LOG_LEVELS[(process.env.LOG_LEVEL || 'INFO').toUpperCase()] ?? LOG_LEVELS.INFO;
        // 日志目录可经 MCBOT_DATA_DIR 配置（Docker/桌面打包时数据目录与代码目录分离）；
        // 不配则保持旧行为（相对本文件的 ../logs，打包后落在 dist/logs）
        this.logDir = process.env.MCBOT_DATA_DIR
            ? path.join(process.env.MCBOT_DATA_DIR, 'logs')
            : path.join(__dirname, '../logs');

        // 创建日志目录
        if (!fs.existsSync(this.logDir)) {
            fs.mkdirSync(this.logDir, { recursive: true });
        }

        // 批量缓冲落盘：避免每条日志都 open/write/close 一次磁盘文件（减少 Windows Defender 扫描与 Android 闪存 I/O）
        this._fileBuffers = new Map();
        this._bytesSinceSizeCheck = new Map();
        this.maxFileBytes = process.env.MCBOT_LOW_MEMORY === '1'
            ? 2 * 1024 * 1024
            : 10 * 1024 * 1024;
        this._flushTimer = null;
        this._cachedDate = '';
        this._cachedDateDay = -1;
    }

    _rotateIfOversized(filePath, addedBytes = 0) {
        const checkEvery = Math.min(65536, Math.max(256, Math.floor(this.maxFileBytes / 8)));
        const acc = (this._bytesSinceSizeCheck.get(filePath) || 0) + addedBytes;
        this._bytesSinceSizeCheck.set(filePath, acc);
        if (acc < checkEvery) return;
        this._bytesSinceSizeCheck.set(filePath, 0);
        try {
            const st = fs.statSync(filePath);
            if (st.size > this.maxFileBytes) {
                fs.renameSync(filePath, `${filePath}.1`);
            }
        } catch (_err) { /* ignore */ }
    }

    _todayStr() {
        const day = Math.floor(Date.now() / 86_400_000);
        if (day !== this._cachedDateDay) {
            this._cachedDateDay = day;
            this._cachedDate = new Date().toISOString().slice(0, 10);
            this._bytesSinceSizeCheck.clear();
        }
        return this._cachedDate;
    }

    _getTimestamp() {
        return new Date().toISOString();
    }

    _formatMessage(level, message, ...args) {
        const timestamp = this._getTimestamp();
        const formatted = `[${timestamp}] [${level}] ${message}`;

        if (args.length > 0) {
            return `${formatted} ${args.map(arg =>
                typeof arg === 'object' ? JSON.stringify(arg) : String(arg)
            ).join(' ')}`;
        }

        return formatted;
    }

    _enqueueFile(filePath, line) {
        const prev = this._fileBuffers.get(filePath) || '';
        const next = `${prev}${line}\n`;
        this._fileBuffers.set(filePath, next);
        if (next.length >= 4096) {
            this.flush();
            return;
        }
        if (!this._flushTimer) {
            this._flushTimer = setTimeout(() => {
                this._flushTimer = null;
                this.flush();
            }, 500);
            if (this._flushTimer.unref) this._flushTimer.unref();
        }
    }

    flush(sync = false) {
        if (this._flushTimer) {
            clearTimeout(this._flushTimer);
            this._flushTimer = null;
        }
        if (this._fileBuffers.size === 0) return;
        const entries = Array.from(this._fileBuffers.entries());
        this._fileBuffers.clear();
        for (const [filePath, chunk] of entries) {
            if (!chunk) continue;
            this._rotateIfOversized(filePath, Buffer.byteLength(chunk, 'utf8'));
            if (sync) {
                try {
                    fs.appendFileSync(filePath, chunk);
                } catch (_err) { /* ignore */ }
            } else {
                fs.appendFile(filePath, chunk, (err) => {
                    if (err) console.error('日志写入失败:', err);
                });
            }
        }
    }

    _writeToFile(level, formattedMessage) {
        const date = this._todayStr();
        const logFile = path.join(this.logDir, `${date}.log`);
        this._enqueueFile(logFile, formattedMessage);

        // 错误单独记录
        if (level === 'ERROR') {
            const errorFile = path.join(this.logDir, `${date}-error.log`);
            this._enqueueFile(errorFile, formattedMessage);
        }
    }

    error(message, ...args) {
        if (this.level >= LOG_LEVELS.ERROR) {
            const formatted = this._formatMessage('ERROR', message, ...args);
            console.error('\x1b[31m%s\x1b[0m', formatted);
            this._writeToFile('ERROR', formatted);
        }
    }

    warn(message, ...args) {
        if (this.level >= LOG_LEVELS.WARN) {
            const formatted = this._formatMessage('WARN', message, ...args);
            console.warn('\x1b[33m%s\x1b[0m', formatted);
            this._writeToFile('WARN', formatted);
        }
    }

    info(message, ...args) {
        if (this.level >= LOG_LEVELS.INFO) {
            const formatted = this._formatMessage('INFO', message, ...args);
            console.log('\x1b[36m%s\x1b[0m', formatted);
            this._writeToFile('INFO', formatted);
        }
    }

    debug(message, ...args) {
        if (this.level >= LOG_LEVELS.DEBUG) {
            const formatted = this._formatMessage('DEBUG', message, ...args);
            console.log('\x1b[90m%s\x1b[0m', formatted);
            this._writeToFile('DEBUG', formatted);
        }
    }

    // 日志轮转（删除30天前的日志）
    rotateLogs(daysToKeep = 30) {
        fs.readdir(this.logDir, (err, files) => {
            if (err) return;

            const now = Date.now();
            files.forEach(file => {
                const filePath = path.join(this.logDir, file);
                fs.stat(filePath, (err, stats) => {
                    if (err) return;

                    const age = (now - stats.mtime.getTime()) / (1000 * 60 * 60 * 24);
                    if (age > daysToKeep) {
                        fs.unlink(filePath, (unlinkErr) => {
                            if (!unlinkErr) this._bytesSinceSizeCheck.delete(filePath);
                        });
                    }
                });
            });
        });
    }
}

const logger = new Logger();

// 每天运行一次日志轮转（unref：后台维护定时器不应阻止进程退出/测试结束）
const _rotateTimer = setInterval(() => {
    logger.rotateLogs();
}, 24 * 60 * 60 * 1000);
if (_rotateTimer.unref) _rotateTimer.unref();

process.once('beforeExit', () => logger.flush(true));
process.once('exit', () => logger.flush(true));

module.exports = logger;
