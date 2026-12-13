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
        this.logDir = path.resolve(process.env.MCBOT_DATA_DIR || 'data', 'logs');
        this._readyDir = null;
        this._rotateTimer = null;
        this._pending = new Map();
        this._retryAt = 0;
        this._truncated = false;
        this._bufferBytes = new Map();

        // 批量缓冲落盘：避免每条日志都 open/write/close 一次磁盘文件（减少 Windows Defender 扫描与 Android 闪存 I/O）
        this._fileBuffers = new Map();
        this._bytesSinceSizeCheck = new Map();
        this.maxFileBytes = process.env.MCBOT_LOW_MEMORY === '1'
            ? 2 * 1024 * 1024
            : 10 * 1024 * 1024;
        this.maxBufferBytes = this.maxFileBytes;
        this._flushTimer = null;
        this._cachedDate = '';
        this._cachedDateDay = -1;
    }

    _prepare(filePath) {
        const dir = path.dirname(filePath);
        if (this._readyDir !== dir) {
            fs.mkdirSync(dir, { recursive: true });
            this._readyDir = dir;
        }
        if (!this._rotateTimer) {
            this._rotateTimer = setInterval(() => this.rotateLogs(), 86_400_000);
            this._rotateTimer.unref?.();
        }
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
            this._cachedDate = new Date(day * 86_400_000).toISOString().slice(0, 10);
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
                this._formatArg(arg)
            ).join(' ')}`;
        }

        return formatted;
    }

    _formatArg(arg) {
        if (arg instanceof Error) return arg.stack || arg.message;
        try { return typeof arg === 'object' ? JSON.stringify(arg) : String(arg); }
        catch { return '[无法序列化的日志参数]'; }
    }

    _buffer(filePath, chunk, prepend = false) {
        const previous = this._fileBuffers.get(filePath) || '';
        let bytes = (this._bufferBytes.get(filePath) || 0) + Buffer.byteLength(chunk);
        let next = prepend ? chunk + previous : previous + chunk;
        if (!previous && this._fileBuffers.size >= 4) {
            const oldest = this._fileBuffers.keys().next().value;
            this._fileBuffers.delete(oldest);
            this._bufferBytes.delete(oldest);
            if (!this._truncated) console.error('日志持续积压，最早一份待写文件已丢弃');
            this._truncated = true;
        }
        if (bytes > this.maxBufferBytes) {
            const tail = Buffer.from(next).subarray(-Math.floor(this.maxBufferBytes / 2));
            const newline = tail.indexOf(10);
            next = newline >= 0 && newline < tail.length - 1
                ? tail.toString('utf8', newline + 1) : tail.toString('utf8');
            bytes = Buffer.byteLength(next);
            if (!this._truncated) console.error('日志缓冲区已满，较早的待写日志已截断');
            this._truncated = true;
        }
        this._bufferBytes.set(filePath, bytes);
        this._fileBuffers.set(filePath, next);
        return bytes;
    }

    _enqueueFile(filePath, line) {
        const bytes = this._buffer(filePath, `${line}\n`);
        if (bytes >= 4096 && !this._pending.has(filePath) && Date.now() >= this._retryAt) {
            this.flush();
            return;
        }
        this._scheduleFlush(Math.max(500, this._retryAt - Date.now()));
    }

    _scheduleFlush(delay) {
        if (!this._flushTimer) {
            this._flushTimer = setTimeout(() => {
                this._flushTimer = null;
                this.flush();
            }, delay);
            if (this._flushTimer.unref) this._flushTimer.unref();
        }
    }

    flush(sync = false) {
        if (!sync && this._retryAt > Date.now()) {
            this._scheduleFlush(this._retryAt - Date.now());
            return;
        }
        if (this._flushTimer) {
            clearTimeout(this._flushTimer);
            this._flushTimer = null;
        }
        for (const [filePath, chunk] of this._fileBuffers) {
            if (!chunk || (!sync && this._pending.has(filePath))) continue;
            try {
                this._prepare(filePath);
                this._rotateIfOversized(filePath, this._bufferBytes.get(filePath));
                if (sync) {
                    fs.appendFileSync(filePath, chunk);
                    this._fileBuffers.delete(filePath);
                    this._bufferBytes.delete(filePath);
                    continue;
                }
                const pending = fs.promises.appendFile(filePath, chunk)
                    .then(() => {
                        this._pending.delete(filePath);
                        if (this._fileBuffers.has(filePath)) this.flush();
                    }, (error) => {
                        this._pending.delete(filePath);
                        this._buffer(filePath, chunk, true);
                        this._writeFailed(error);
                    });
                this._pending.set(filePath, pending);
                this._fileBuffers.delete(filePath);
                this._bufferBytes.delete(filePath);
            } catch (error) {
                this._writeFailed(error);
            }
        }
    }

    _writeFailed(error) {
        this._readyDir = null;
        this._retryAt = Date.now() + 5000;
        console.error('日志写入失败:', error);
        this._scheduleFlush(5000);
    }

    async drain() {
        this.flush();
        while (this._pending.size) await Promise.all(this._pending.values());
        if (this._fileBuffers.size) this.flush(true);
        if (this._rotateTimer) clearInterval(this._rotateTimer);
        this._rotateTimer = null;
        const ok = this._fileBuffers.size === 0 && !this._truncated;
        if (!this._fileBuffers.size) this._retryAt = 0;
        this._truncated = false;
        return ok;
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

process.once('beforeExit', () => logger.flush(true));
process.once('exit', () => logger.flush(true));

module.exports = logger;
