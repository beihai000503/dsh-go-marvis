"""把 local-marvis 预装进 DSH Go 的 APK。

做的事：
  1. 读原 APK 的 rootfs tar.xz，流式重打一份新 tar
     - `etc/dsh-app/dsh-web.patch.yml` 里插入一行 local-marvis（绝对路径加载）
     - 新增 `opt/dsh-go/local-marvis/**`（插件本体），插在 opt/dsh-go 那一段末尾
  2. 用 xz 重新压缩，算出新的 sha256 / 字节数 / 条目数
  3. 同步改 `assets/runtime/manifest.json`（含 runtimeVersion：尾巴挂插件内容指纹，
     插件改了号就变，手机才会重解 rootfs、把新插件装进去）
  4. 重打 APK：其余条目原样搬，rootfs 用 stored(0)，其余保持原压缩方式
"""
import hashlib
import io
import json
import lzma
import os
import sys
import tarfile
import time
import zipfile

# 2026-12-19 起打 2.1.2（引擎 dsh 0.3.0-rc.2 / 桥 0.4.0 / node 24.22.3）。
# 换版本只动下面三个常量，其余逻辑与 1.1.0 时一致。
APK_IN = os.environ.get("REPACK_APK_IN") or "dsh-go-arm64.apk"
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# 三处都能用环境变量改：
#   REPACK_APK_IN   官方 DSH Go APK（不预装插件的那份）
#   MVM_PLUGIN_DIR  插件目录，默认就是本仓的 plugin/
#   MVM_OUT_DIR     产物目录，默认本仓 dist/
PLUGIN_DIR = os.environ.get("MVM_PLUGIN_DIR") or os.path.join(REPO_ROOT, "plugin")
OUT_DIR = os.environ.get("MVM_OUT_DIR") or os.path.join(REPO_ROOT, "dist")
APK_OUT = os.path.join(OUT_DIR, os.environ.get("REPACK_APK_OUT") or "dsh-go-2.1.2-fish-arm64.apk")
OUT_XZ = os.path.join(OUT_DIR, "rootfs-arm64-v8a.tar.xz")

# 升级校验（app/android/.../runtime/RuntimeUpgradeCompatibility.kt）要求：
#   rootfs 里的 etc/dsh-app/runtime.json 的 runtimeVersion
#   == manifest.json 的 runtimeVersion
# 我们给 manifest 的号挂了插件指纹尾巴，所以这份也必须一起改，否则覆盖安装
# 会被判 RuntimeUpgradeBlocked("manifest") → 通知「运行环境安装未完成」。
PATCH_MEMBER = "etc/dsh-app/dsh-web.patch.yml"
PATCH_RUNTIME = "etc/dsh-app/runtime.json"
NEW_ROOT = "opt/dsh-go/local-marvis"
BLOCK_PREFIX = "opt/dsh-go/"
XZ_PRESET = 1

# 默认模型不在这里改。rootfs 里的 etc/dsh-app/dsh-web.patch.yml 每次 runtime
# 升级都会被重写，而且往 rootfs 里塞 agent-default-model 补丁只在「重解 rootfs」
# 时才生效——App 靠 runtimeVersion 判重解，改了它又容易触发升级流程。所以改成
# 插件自己在跑起来时调 ctx.agentDefaultModel.saveSelection()（见 plugin/lib/default-model.js）。


def clone_info(m, size=None):
    ti = tarfile.TarInfo(m.name)
    ti.mode = m.mode
    ti.uid = ti.gid = 0
    ti.uname = ti.gname = ""
    ti.mtime = int(m.mtime)
    if m.isdir():
        ti.type = tarfile.DIRTYPE
        ti.size = 0
    elif m.issym():
        ti.type = tarfile.SYMTYPE
        ti.linkname = m.linkname
        ti.size = 0
    else:
        ti.type = tarfile.REGTYPE
        ti.size = size if size is not None else m.size
    return ti


def patch_yaml(text):
    if "local-marvis" in text:
        return text
    needle = "    - id: dsh-go-bridge\n"
    if needle not in text:
        raise SystemExit("patch 文件里找不到 dsh-go-bridge 那一行，不敢瞎改")
    add = (
        "    # 腾讯的鱼（Marvis）：手机上 QQ/微信 登录后走 DeepSeek 网关，面板在「全部功能」。\n"
        "    - id: local-marvis\n"
        "      name: /opt/dsh-go/local-marvis/lib/index.js\n"
    )
    out = text.replace(needle, add + needle, 1)
    assert "\r" not in out
    return out


def patch_runtime_json(text, version):
    """把 rootfs 内部 runtime.json 的 runtimeVersion 对齐到 manifest 的号。

    其它字段（baseId / paths / dshVersion / abi …）一律不动：升级校验会逐项比
    upgrade 对象，改动它反而会被判 base 不兼容。
    """
    try:
        info = json.loads(text)
    except Exception:
        raise SystemExit("rootfs 里的 runtime.json 解析不了，不敢瞎改")
    if not isinstance(info, dict) or "runtimeVersion" not in info:
        raise SystemExit("runtime.json 里没有 runtimeVersion，不敢瞎改")
    if info["runtimeVersion"] == version:
        return text
    info["runtimeVersion"] = version
    return json.dumps(info, ensure_ascii=False, separators=(",", ":"))


def collect_plugin():
    out = []
    root = os.path.abspath(PLUGIN_DIR)
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        filenames.sort()
        rel = os.path.relpath(dirpath, root).replace("\\", "/")
        prefix = NEW_ROOT if rel == "." else f"{NEW_ROOT}/{rel}"
        out.append((prefix, None, True))
        for fn in filenames:
            out.append((f"{prefix}/{fn}", os.path.join(dirpath, fn), False))
    return out


def plugin_digest():
    """插件内容指纹：路径 + 字节全参与，排序后 sha256，取前 12 位。

    为什么要它：App 判“要不要重解 rootfs”只认一件事——`rootfs.version` 跟
    manifest 里的 `runtimeVersion` 是不是同一个字符串（RuntimeInstaller.isCurrent）。
    插件是塞在 rootfs 里的，插件改了但版本号没改，手机上装过旧号的那台就认为
    “已经装好了”，插件的改动永远进不去。所以号必须跟着插件内容走。
    """
    h = hashlib.sha256()
    for rel, abs_path, is_dir in plugin_files:
        h.update(rel.encode("utf-8"))
        h.update(b"\0D" if is_dir else b"\0F")
        if not is_dir:
            with open(abs_path, "rb") as fh:
                h.update(fh.read())
        h.update(b"\0")
    return h.hexdigest()[:12]


def stamp_version(base, digest):
    """把插件指纹挂到原版本号尾巴上，不动前半截（前半截标的是引擎本体）。"""
    tag = f"-lm{digest}"
    if base.endswith(tag):
        return base, False
    # 重打同一个插件不该换号，否则每打一次手机都白重解一遍 rootfs。
    cut = base.find("-lm")
    if cut > 0:
        base = base[:cut]
    return base + tag, True


def plugin_members():
    """插件条目做成 (TarInfo, bytes|None)。"""
    items = []
    for rel, abs_path, is_dir in plugin_files:
        ti = tarfile.TarInfo(rel)
        ti.uid = ti.gid = 0
        ti.uname = ti.gname = ""
        ti.mtime = 1794640000
        if is_dir:
            ti.type = tarfile.DIRTYPE
            ti.mode = 0o755
            ti.size = 0
            items.append((ti, None))
        else:
            with open(abs_path, "rb") as fh:
                data = fh.read()
            ti.type = tarfile.REGTYPE
            ti.mode = 0o644
            ti.size = len(data)
            items.append((ti, data))
    return items


def main():
    t_all = time.time()
    zin = zipfile.ZipFile(APK_IN)
    manifest = json.loads(zin.read("assets/runtime/manifest.json").decode("utf-8"))
    print(f"原 manifest: rootfsBytes={manifest['rootfsBytes']} tarBytes={manifest['tarBytes']} "
          f"uncompressed={manifest['uncompressedBytes']} entries={manifest['entries']}")
    print(f"           runtime={manifest['runtimeVersion']}")

    plug = plugin_members()
    print(f"插件条目 {len(plug)} 个（{len(plugin_files)} 条含目录）")

    digest = plugin_digest()
    new_version, changed = stamp_version(manifest["runtimeVersion"], digest)
    print(f"插件指纹 {digest} → runtimeVersion "
          f"{'(未变)' if not changed else manifest['runtimeVersion'] + ' → ' + new_version}")

    os.makedirs(OUT_DIR, exist_ok=True)
    if os.path.exists(OUT_XZ):
        os.remove(OUT_XZ)

    raw_h = hashlib.sha256()
    xz_h = hashlib.sha256()

    class Sink(io.RawIOBase):
        def __init__(self):
            self.c = lzma.LZMACompressor(preset=XZ_PRESET, format=lzma.FORMAT_XZ)
            self.raw = 0
            self.out = 0
            self.fh = open(OUT_XZ, "wb")

        def writable(self):
            return True

        def write(self, b):
            self.raw += len(b)
            raw_h.update(b)
            d = self.c.compress(b)
            if d:
                self.out += len(d)
                xz_h.update(d)
                self.fh.write(d)
            return len(b)

        def finish(self):
            d = self.c.flush()
            if d:
                self.out += len(d)
                xz_h.update(d)
                self.fh.write(d)
            self.fh.close()

    sink = Sink()
    seen = []          # 全部写出的 TarInfo（按写出顺序）
    block = []         # 正在攒的 opt/dsh-go 那一段：(TarInfo, data|None)
    block_filled = False   # 是否已经攒到过 opt/dsh-go 成员
    total_size = 0
    n_orig = 0

    def emit(ti, data=None):
        tout.addfile(ti, io.BytesIO(data) if data is not None else None)
        seen.append(ti)

    def flush_block():
        """把攒着的 opt/dsh-go 段写出去，紧跟插件，然后清空。"""
        nonlocal block_filled
        for ti, data in block:
            emit(ti, data)
        block.clear()
        block_filled = False
        for ti, data in plug:
            emit(ti, data)

    t0 = time.time()
    with zin.open("assets/runtime/rootfs-arm64-v8a.tar.xz") as fh:
        with tarfile.open(fileobj=fh, mode="r|xz") as tin:
            with tarfile.open(fileobj=sink, mode="w|", format=tarfile.GNU_FORMAT) as tout:
                for m in tin:
                    n_orig += 1
                    in_block = m.name.startswith(BLOCK_PREFIX)
                    # 已经攒过 opt/dsh-go，现在遇到了段外的东西 -> 冲刷（段已结束）
                    if block_filled and not in_block:
                        flush_block()
                    if m.name == PATCH_MEMBER and m.isfile():
                        text = tin.extractfile(m).read().decode("utf-8")
                        new = patch_yaml(text).encode("utf-8")
                        ti = clone_info(m, size=len(new))
                        if in_block:
                            block.append((ti, new))
                            block_filled = True
                        else:
                            emit(ti, new)
                        print(f"  改 {PATCH_MEMBER}: {m.size} -> {len(new)} 字节")
                        total_size += len(new)
                        continue
                    if m.name == PATCH_RUNTIME and m.isfile():
                        text = tin.extractfile(m).read().decode("utf-8")
                        new = patch_runtime_json(text, new_version).encode("utf-8")
                        ti = clone_info(m, size=len(new))
                        total_size += len(new)
                        if in_block:
                            block.append((ti, new))
                            block_filled = True
                        else:
                            emit(ti, new)
                        print(f"  改 {PATCH_RUNTIME}: runtimeVersion -> {new_version}（{m.size} -> {len(new)} 字节）")
                        continue
                    if m.isfile():
                        data = tin.extractfile(m).read()
                        ti = clone_info(m, size=len(data))
                        total_size += len(data)
                        if in_block:
                            block.append((ti, data))
                            block_filled = True
                        else:
                            emit(ti, data)
                    else:
                        ti = clone_info(m)
                        if in_block:
                            block.append((ti, None))
                            block_filled = True
                        else:
                            emit(ti)
                if block_filled:
                    flush_block()
    sink.finish()
    print(f"  原始成员 {n_orig} 个（manifest 说 {sum(manifest['entries'].values())}）")

    entries = {"dir": 0, "file": 0, "symlink": 0}
    for ti in seen:
        if ti.isdir():
            entries["dir"] += 1
        elif ti.issym():
            entries["symlink"] += 1
        elif ti.isfile():
            entries["file"] += 1

    print(f"新 tar: raw={sink.raw} out={sink.out} 成员={len(seen)} entries={entries} "
          f"用时 {time.time() - t0:.0f}s")

    # ── 回读校验 ──────────────────────────────────────────────
    with tarfile.open(OUT_XZ, mode="r:xz") as tf:
        names = tf.getnames()
        assert PATCH_MEMBER in names
        assert f"{NEW_ROOT}/lib/index.js" in names
        assert f"{NEW_ROOT}/package.json" in names
        assert f"{NEW_ROOT}/lib/marvis/auth.js" in names
        got = tf.extractfile(PATCH_MEMBER).read().decode("utf-8")
        assert "local-marvis" in got and "\r" not in got
        i_bridge = max(i for i, n in enumerate(names) if n.startswith("opt/dsh-go/dsh-go-bridge"))
        i_me = names.index(NEW_ROOT)
        assert i_bridge < i_me, (i_bridge, i_me)
        # 插件整块连续排在一起
        assert all(n.startswith(NEW_ROOT) for n in names[i_me:i_me + len(plug)]), "插件块被打断了"
        print("  回读校验 OK")
    print("  xz sha256:", xz_h.hexdigest())

    # ── 改 manifest ───────────────────────────────────────────
    new_manifest = dict(manifest)
    new_manifest["runtimeVersion"] = new_version
    new_manifest["rootfsSha256"] = xz_h.hexdigest()
    new_manifest["rootfsBytes"] = sink.out
    new_manifest["tarBytes"] = sink.raw
    new_manifest["tarSha256"] = raw_h.hexdigest()
    new_manifest["uncompressedBytes"] = total_size
    new_manifest["entries"] = entries
    man_bytes = json.dumps(new_manifest, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    assert new_manifest["runtimeVersion"].endswith(f"-lm{digest}"), "版本号没挂上插件指纹"
    print(f"  manifest {len(man_bytes)} 字节（原 {zin.getinfo('assets/runtime/manifest.json').file_size}）")

    # ── 重打 APK ──────────────────────────────────────────────
    print("重打 APK ...")
    if os.path.exists(APK_OUT):
        os.remove(APK_OUT)
    with zipfile.ZipFile(APK_OUT, "w", zipfile.ZIP_DEFLATED) as zout:
        for info in zin.infolist():
            fn = info.filename
            if fn.startswith("META-INF/") and (
                fn.endswith(".SF") or fn.endswith(".RSA") or fn.endswith(".MF")
            ):
                continue  # 旧签名不要，重签
            zi = zipfile.ZipInfo(fn, date_time=info.date_time)
            zi.compress_type = info.compress_type
            zi.external_attr = info.external_attr
            zi.create_system = info.create_system
            if fn == "assets/runtime/rootfs-arm64-v8a.tar.xz":
                zi.compress_type = zipfile.ZIP_STORED
                with open(OUT_XZ, "rb") as fh:
                    zout.writestr(zi, fh.read())
                print(f"  {fn} 替换（stored {sink.out}）")
            elif fn == "assets/runtime/manifest.json":
                zout.writestr(zi, man_bytes)
                print(f"  {fn} 替换（{info.compress_type}）")
            else:
                zout.writestr(zi, zin.read(fn))

    print(f"APK: {APK_OUT} {os.path.getsize(APK_OUT)} 字节")
    print(f"总用时 {time.time() - t_all:.0f}s")
    with open(os.path.join(OUT_DIR, "repack-info.json"), "w", encoding="utf-8") as fh:
        json.dump({
            "rootfsSha256": new_manifest["rootfsSha256"],
            "rootfsBytes": new_manifest["rootfsBytes"],
            "tarSha256": new_manifest["tarSha256"],
            "tarBytes": new_manifest["tarBytes"],
            "uncompressedBytes": new_manifest["uncompressedBytes"],
            "entries": entries,
            "runtimeVersion": new_manifest["runtimeVersion"],
            "orig_uncompressedBytes": manifest["uncompressedBytes"],
            "orig_entries": manifest["entries"],
        }, fh, ensure_ascii=False, indent=2)


plugin_files = collect_plugin()

if __name__ == "__main__":
    main()
