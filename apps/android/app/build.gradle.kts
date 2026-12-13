import groovy.json.JsonSlurper
import java.util.zip.ZipFile

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val requestedAbis = (findProperty("stevedeckAbis") as String?)
    ?.split(",")
    ?.map { it.trim() }
    ?.filter { it.isNotEmpty() }
    ?: listOf("arm64-v8a")

val ksPath = System.getenv("ANDROID_KEYSTORE_PATH")?.takeIf { it.isNotBlank() }
val ksPassword = System.getenv("ANDROID_KEYSTORE_PASSWORD") ?: ""
val ksAlias = System.getenv("ANDROID_KEY_ALIAS") ?: ""
val ksKeyPassword = System.getenv("ANDROID_KEY_PASSWORD") ?: ksPassword
val preview = providers.gradleProperty("stevedeckPreview").orNull == "true"

android {
    namespace = "com.stevedeck.app"
    compileSdk = 36
    ndkVersion = "26.3.11579264"
    buildFeatures { buildConfig = true }

    defaultConfig {
        applicationId = "com.stevedeck.app"
        minSdk = 24
        targetSdk = 34
        versionCode = 115
        versionName = "0.1.15"
        if (preview) applicationIdSuffix = ".preview"
        manifestPlaceholders["appLabel"] = if (preview) "SteveDeck Preview" else "@string/app_name"
        buildConfigField("int", "DEFAULT_ENGINE_PORT", if (preview) "8724" else "8723")

        ndk {
            abiFilters.clear()
            abiFilters.addAll(requestedAbis)
        }

        externalNativeBuild {
            cmake {
                arguments += listOf("-DANDROID_STL=c++_shared")
                cppFlags += listOf("-std=c++17", "-O2")
            }
        }
    }

    signingConfigs {
        if (ksPath != null && file(ksPath).exists()) {
            create("release") {
                storeFile = file(ksPath)
                storePassword = ksPassword
                keyAlias = ksAlias
                keyPassword = ksKeyPassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
            // 有正式签名用正式签名，无则回退 debug 签名（云手机/侧载可直接安装测试）
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
        }
        debug {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }

    externalNativeBuild {
        cmake {
            path = file("src/main/cpp/CMakeLists.txt")
            version = "3.22.1"
        }
    }

    // 关键：压缩 libnode.so（60MB -> ~18MB），大幅减小 APK 下载体积；同时不压缩已压过的 engine-bundle.zip
    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
    }
    androidResources {
        noCompress += listOf("zip")
    }
}

dependencies {
    // 仅引入纯 Java 二维码解码核心（~500KB，无 GMS 依赖，国产机/云手机离线扫码均可用）；其余全用 Android 原生 API
    implementation("com.google.zxing:core:3.5.3")
}

// 只读构建门禁(P1-27)：拦截「壳 versionName 已升级但内置 engine-bundle.zip/meta 仍是旧版或缺失核心模块」的 Release 误打包
val verifyEngineBundleVersion by tasks.registering {
    group = "verification"
    description = "Verify Android engine-bundle.meta.json and engine-bundle.zip match shell versionName and required modules."
    doLast {
        val shellVersion = android.defaultConfig.versionName
            ?: throw GradleException("android.defaultConfig.versionName is null")
        val metaFile = file("src/main/assets/engine-bundle.meta.json")
        val zipFile = file("src/main/assets/engine-bundle.zip")
        if (!metaFile.exists()) {
            throw GradleException("Missing ${metaFile.path}; run `node apps/android/scripts/prepare-bundle.mjs` first.")
        }
        if (!zipFile.exists()) {
            throw GradleException("Missing ${zipFile.path}; run `node apps/android/scripts/prepare-bundle.mjs` first.")
        }
        @Suppress("UNCHECKED_CAST")
        val metaJson = JsonSlurper().parse(metaFile) as Map<String, Any?>
        val metaVersion = metaJson["version"]?.toString()?.trim() ?: ""
        if (metaVersion != shellVersion) {
            throw GradleException(
                "Engine bundle metadata version mismatch: meta=$metaVersion vs shell=$shellVersion. " +
                    "Run `node apps/android/scripts/prepare-bundle.mjs` before assembling release APK."
            )
        }
        ZipFile(zipFile).use { zf ->
            val pkgEntry = zf.getEntry("package.json")
                ?: throw GradleException("engine-bundle.zip missing package.json")
            @Suppress("UNCHECKED_CAST")
            val pkgJson = zf.getInputStream(pkgEntry).use { JsonSlurper().parse(it) as Map<String, Any?> }
            val zipVersion = pkgJson["version"]?.toString()?.trim() ?: ""
            if (zipVersion != shellVersion) {
                throw GradleException(
                    "engine-bundle.zip package.json version mismatch: zip=$zipVersion vs shell=$shellVersion. " +
                        "Run `node apps/android/scripts/prepare-bundle.mjs` before assembling release APK."
                )
            }
            for (requiredEntry in listOf("dist/utils/lightWalk.js", "dist/utils/sessionLog.js")) {
                if (zf.getEntry(requiredEntry) == null) {
                    throw GradleException(
                        "engine-bundle.zip missing required module $requiredEntry (zip=$zipVersion). " +
                            "Run `node apps/android/scripts/prepare-bundle.mjs`."
                    )
                }
            }
        }
        logger.lifecycle("Verified engine bundle version matches shell versionName ($shellVersion).")
    }
}

if (!project.hasProperty("skipBundleVersionCheck")) {
    tasks.matching { it.name == "mergeReleaseAssets" }.configureEach {
        dependsOn(verifyEngineBundleVersion)
    }
}
