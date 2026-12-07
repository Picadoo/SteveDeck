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

android {
    namespace = "com.stevedeck.app"
    compileSdk = 36
    ndkVersion = "26.3.11579264"

    defaultConfig {
        applicationId = "com.stevedeck.app"
        minSdk = 24
        targetSdk = 34
        versionCode = 111
        versionName = "0.1.11"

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
