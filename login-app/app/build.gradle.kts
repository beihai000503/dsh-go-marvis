plugins {
    id("com.android.application")
}

android {
    namespace = "com.jiajia.marvislogin"
    compileSdk = 36
    // 本地 SDK 只有 34.0.0 / 36.0.0 / 36.1.0 / 37.0.0，没有 AGP 默认要的 35.0.0
    buildToolsVersion = "36.0.0"

    defaultConfig {
        applicationId = "com.jiajia.marvislogin"
        minSdk = 24
        targetSdk = 34
        versionCode = 14
        versionName = "1.8.1"
    }

    // KTS 按顺序求值：这个块必须在 buildTypes 前面
    signingConfigs {
        create("localDebug") {
            storeFile = rootProject.file("keystore/debug.keystore")
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
        }
    }

    buildTypes {
        debug {
            signingConfig = signingConfigs.getByName("localDebug")
        }
        release {
            signingConfig = signingConfigs.getByName("localDebug")
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    lint {
        checkReleaseBuilds = false
        abortOnError = false
    }
}

// 零依赖：不引 androidx、不引 okhttp，全部用 android.* 原生的东西
