# patches

手机端外壳（DSH Go）的代码属于上游 [ccch1mneyyy/dsh-Go](https://github.com/ccch1mneyyy/dsh-Go)，不在本仓库里。这里放的是**本仓库对它的改动**，以补丁形式保存——上游升版时重新打一遍即可。

## app-2.3.3-local-marvis.patch

基于上游 `v2.3.3`（`da15c4d`）。包含：

1. `app/android/app/build.gradle.kts`：`applicationId = "io.github.jiajiafish1.dsh_app"`，桌面名「DSH 鱼 Go」（sideBuild 是「DSH 鱼 Go 测试」）。
2. `app/lib/ui/settings/about_page.dart`、`zhongling_card.dart` 与 `app/assets/zhongling/`：新版钟灵「关于 DSH Go」页（品牌铭牌、主题色版本胶囊、简介分层、链接图标、作者圆章、页脚；「看图系统」ZNVS 正经版卡片 + 独立的「项目介绍页」卡片），以及设置页总览的钟灵字标卡。
3. `app/lib/ui/settings/settings_screen.dart`：删掉远程主机、Agent、联网搜索、图像与视频四条入口（`RemoteScreen` 连上闪退的 bug 未修，先撤入口）。
4. `app/lib/update/update_config.dart`、`app/lib/ui/update/update_launch_check.dart`：`kUpdatesDisabled`（`--dart-define=DSH_UPDATES_OFF=true` 关闭更新检查），更新检查直接不排队。
5. `app/pubspec.yaml`：加 `assets/zhongling/`。

打补丁（在 DSH Go 源码仓库里）：

```bash
git checkout v2.3.3
git apply /path/to/dsh-go-marvis/patches/app-2.3.3-local-marvis.patch   # 换成你本地的补丁路径
flutter pub get
flutter build apk --release --target-platform android-arm64 --dart-define=DSH_UPDATES_OFF=true
```

产物是 `app/build/app/outputs/flutter-apk/app-arm64-release.apk`。把它作为 `REPACK_APK_IN` 交给 `tools/repack-apk.py` 塞入插件与 rootfs，再用 `apksigner` 签名后才能覆盖安装（完整步骤见仓库根目录 README 的「自己打包」）。
