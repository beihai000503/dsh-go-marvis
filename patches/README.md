# patches

适配手机的那个外壳（\dsh-go\）不是这个仓库的代码，是上游 [ccch1mneyyy/dsh-Go](https://github.com/ccch1mneyyy/dsh-Go) 的地盘。这里放的是**我们对它的改动**，以补丁的形式存着——上游一升版，重新打一遍就行，不会因为本地分支丢了就找不到改过什么。

## app-2.3.3-local-marvis.patch

基于上游 \2.3.3\（\da15c4d\）。五处定制：

1. \pplicationId = io.github.jiajiafish1.dsh_app\，桌面名「DSH 鱼 Go」（sideBuild 是「DSH 鱼 Go 测试」）
2. 关于页整页换成钟灵版（字标、两行链接、版本）
3. \kUpdatesDisabled\（\--dart-define=DSH_UPDATES_OFF=true\ 关掉更新检查）
4. \update_launch_check\ 里认这个开关，直接不排队
5. \pubspec.yaml\ 加 \ssets/zhongling/\

外加设置页两笔：账号总览卡换成钟灵字标卡；删掉远程主机、Agent、联网搜索、图像与视频四条（\RemoteScreen\ 连上闪退的 bug 仍未修，只是先撤了入口）。

打补丁：

```
git checkout v2.3.3
git apply patches/app-2.3.3-local-marvis.patch
flutter pub get
flutter build apk --release --target-platform android-arm64 --dart-define=DSH_UPDATES_OFF=true
```

产物再用 \marvis-mobile/_dev/repack-apk.py\ 塞进插件与 rootfs，签名后才能覆盖安装。