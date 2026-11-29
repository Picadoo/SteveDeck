#include <jni.h>
#include <android/log.h>
#include <node.h>

#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <thread>
#include <vector>
#include <unistd.h>
#include <fcntl.h>
#include <sys/stat.h>

namespace {

constexpr const char* kLogTag = "SteveDeckEngine";
constexpr size_t kMaxLogBytes = 2 * 1024 * 1024; // 2 MB 日志轮转上限

int gPipeFd[2] = {-1, -1};
bool gRedirectStarted = false;

void startStdioRedirect(const std::string& logPath) {
    if (gRedirectStarted) return;
    if (pipe(gPipeFd) != 0) return;

    // 启动时若旧日志超过 2MB 则截断，防止挂机云手机存储被写满
    if (!logPath.empty()) {
        struct stat st {};
        if (stat(logPath.c_str(), &st) == 0 && static_cast<size_t>(st.st_size) > kMaxLogBytes) {
            int fd = open(logPath.c_str(), O_WRONLY | O_TRUNC);
            if (fd >= 0) close(fd);
        }
    }

    setvbuf(stdout, nullptr, _IONBF, 0);
    setvbuf(stderr, nullptr, _IONBF, 0);
    dup2(gPipeFd[1], STDOUT_FILENO);
    dup2(gPipeFd[1], STDERR_FILENO);
    gRedirectStarted = true;

    std::thread([logPath]() {
        FILE* logFile = logPath.empty() ? nullptr : fopen(logPath.c_str(), "a");
        size_t writtenBytes = 0;
        char buf[4096];
        std::string lineBuf;

        while (true) {
            ssize_t n = read(gPipeFd[0], buf, sizeof(buf));
            if (n <= 0) break;

            if (logFile) {
                fwrite(buf, 1, static_cast<size_t>(n), logFile);
                fflush(logFile);
                writtenBytes += static_cast<size_t>(n);
                if (writtenBytes > kMaxLogBytes) {
                    fclose(logFile);
                    logFile = fopen(logPath.c_str(), "w");
                    writtenBytes = 0;
                }
            }

            lineBuf.append(buf, static_cast<size_t>(n));
            size_t pos = 0;
            while (true) {
                size_t nl = lineBuf.find('\n', pos);
                if (nl == std::string::npos) break;
                std::string line = lineBuf.substr(pos, nl - pos);
                if (!line.empty()) {
                    __android_log_write(ANDROID_LOG_INFO, kLogTag, line.c_str());
                }
                pos = nl + 1;
            }
            if (pos > 0) lineBuf.erase(0, pos);
            if (lineBuf.size() > 8192) {
                __android_log_write(ANDROID_LOG_INFO, kLogTag, lineBuf.c_str());
                lineBuf.clear();
            }
        }

        if (logFile) fclose(logFile);
    }).detach();
}

std::string jstringToStdString(JNIEnv* env, jstring js) {
    if (!js) return "";
    const char* chars = env->GetStringUTFChars(js, nullptr);
    if (!chars) return "";
    std::string out(chars);
    env->ReleaseStringUTFChars(js, chars);
    return out;
}

} // namespace

extern "C" JNIEXPORT jint JNICALL
Java_com_stevedeck_app_NodeBridge_startNode(
    JNIEnv* env,
    jobject /* thiz */,
    jobjectArray jArgs,
    jobjectArray jEnvPairs,
    jstring jCwd,
    jstring jLogPath
) {
    const std::string cwd = jstringToStdString(env, jCwd);
    const std::string logPath = jstringToStdString(env, jLogPath);

    // 1. 注入环境变量（PORT / ENGINE_HOST / ENGINE_TOKEN / MCBOT_DATA_DIR / MCBOT_UI_DIST 等）
    if (jEnvPairs != nullptr) {
        const jsize envCount = env->GetArrayLength(jEnvPairs);
        for (jsize i = 0; i < envCount; ++i) {
            auto jPair = static_cast<jstring>(env->GetObjectArrayElement(jEnvPairs, i));
            std::string pair = jstringToStdString(env, jPair);
            env->DeleteLocalRef(jPair);
            size_t eq = pair.find('=');
            if (eq != std::string::npos && eq > 0) {
                std::string key = pair.substr(0, eq);
                std::string val = pair.substr(eq + 1);
                setenv(key.c_str(), val.c_str(), 1);
            }
        }
    }

    // 2. 切换工作目录到已解压的引擎目录
    if (!cwd.empty()) {
        if (chdir(cwd.c_str()) != 0) {
            __android_log_print(ANDROID_LOG_ERROR, kLogTag, "chdir failed: %s", cwd.c_str());
        }
    }

    // 3. 重定向 stdout/stderr 到 logcat + engine.log
    startStdioRedirect(logPath);

    // 4. 构造连续内存块存放 argv（libuv 的 uv_setup_args 要求所有参数串连续排布）
    const jsize argc = jArgs ? env->GetArrayLength(jArgs) : 0;
    std::vector<std::string> argStrings;
    argStrings.reserve(static_cast<size_t>(argc));
    size_t totalBytes = 0;
    for (jsize i = 0; i < argc; ++i) {
        auto jArg = static_cast<jstring>(env->GetObjectArrayElement(jArgs, i));
        std::string s = jstringToStdString(env, jArg);
        env->DeleteLocalRef(jArg);
        totalBytes += s.size() + 1;
        argStrings.push_back(std::move(s));
    }

    std::vector<char> contiguousBuf(totalBytes + 1, '\0');
    std::vector<char*> argv(static_cast<size_t>(argc) + 1, nullptr);
    char* cursor = contiguousBuf.data();
    for (size_t i = 0; i < argStrings.size(); ++i) {
        memcpy(cursor, argStrings[i].c_str(), argStrings[i].size() + 1);
        argv[i] = cursor;
        cursor += argStrings[i].size() + 1;
    }

    __android_log_print(ANDROID_LOG_INFO, kLogTag, "Starting Node.js engine (argc=%d, cwd=%s)", static_cast<int>(argc), cwd.c_str());
    const int rc = node::Start(static_cast<int>(argc), argv.data());
    __android_log_print(ANDROID_LOG_INFO, kLogTag, "Node.js engine exited with code %d", rc);
    return static_cast<jint>(rc);
}
