package com.jiajia.marvislogin;

import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.webkit.CookieManager;
import android.webkit.WebView;

import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * 鱼登录的全部业务逻辑。
 *
 * 分成两半看：
 *
 *   ① **骗令牌**（这是整个 App 存在的理由）
 *      在 WebView 里打开腾讯的授权页 → 拦下 `marvis_oauth?...code=xxx` 这个回调
 *      → 拿 code + guid 去换登录态 → 拿到 openid / access_token。
 *
 *   ② **账号管理**（拿到之后怎么管）
 *      存下来、显示昵称、查剩余额度、复制凭证、清空。
 *
 * ## 老版本是怎么做的，以及为什么现在不能照抄
 *
 * 2026-11-14 11:27 那个版本（`marvis-login(1).apk`，22 KB）只做一件事：
 * 拦到 code 就拼成 `{"kind":"marvis-login","code":...,"state":...,"guid":...}`
 * 写进剪贴板，然后跳回 DSH Go。**它连 token 都不换** —— 换 token 是插件干的。
 *
 * 这条路现在断了：插件的 `/jiajia-tweaks/marvis/login` 只认 `qq` / `wx` / `import`
 * 三种 type，`import` 读的是 Windows 进程内存（`importFromDesktop()`），
 * **没有任何地方会去读剪贴板里的 code**。所以现在必须在 APK 里就把 token 换好。
 *
 * 还有一个隐患也顺手修了：老版每次 `onCreate` 都 `newGuid()`，guid 不持久化。
 * 但 guid 绑着这次授权 —— 授权时用哪个，换 token 就得用哪个，
 * 不然就是 `-107 RC_NO_AUTH_ERR`。现在存进 SharedPreferences。
 *
 * ## 为什么 code 必须在 APK 里换掉
 *
 * code 是**一次性**的。谁先换谁得。APK 现场换掉，别处就永远不会遇到
 * 「code 已被消费」这种死局，手机上也能当场看到到底登没登上。
 *
 * ## 兜底
 *
 * 万一 code 没拦住、请求真到了腾讯，服务端会把登录态写进 Cookie。
 * 那就直接从 CookieManager 里把 openid / accesstoken 捞出来，一样能用。
 */
final class LoginCore {

    /**
     * DSH Go 有两个包名 —— 原版和共存版。
     *
     * 共存版是改了包名重新签的，两个可以同时装在手机上，桌面图标和名字都不一样。
     * 用户装哪个都有可能，所以打开的时候要现查，不能写死。
     *
     * 顺序就是优先级：先找共存版，找不到再找原版。
     */
    static final String PKG_COEXIST = "io.github.jiajiafish1.dsh_app";
    static final String PKG_ORIGINAL = "io.github.ccch1mneyyy.dsh_app";

    /** 按优先级排好的候选，[0] 最优先 */
    static final String[] DSH_PKGS = { PKG_COEXIST, PKG_ORIGINAL };

    /** 共存版叫「共存版」，原版就叫原名 —— 界面上要能分清是哪个 */
    static String pkgLabel(String pkg) {
        if (PKG_COEXIST.equals(pkg)) {
            return "共存版";
        }
        if (PKG_ORIGINAL.equals(pkg)) {
            return "原版";
        }
        return "DSH Go";
    }

    /** 这个包名装没装 */
    static boolean isInstalled(Context ctx, String pkg) {
        if (pkg == null || pkg.isEmpty()) {
            return false;
        }
        try {
            // getPackageInfo 对没装的包会抛 NameNotFoundException，
            // 但如果清单里没声明 <queries>，Android 11+ 也可能直接抛，看起来就跟没装一样。
            // 两个包名都已经写进 AndroidManifest 的 queries 里了。
            ctx.getPackageManager().getPackageInfo(pkg, 0);
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    /** 按优先级找第一个装了的；都没装返回 null */
    static String findDsh(Context ctx) {
        for (String p : DSH_PKGS) {
            if (isInstalled(ctx, p)) {
                return p;
            }
        }
        return null;
    }

    /** 装了几个（用来判断要不要让用户选） */
    static java.util.List<String> installedDsh(Context ctx) {
        java.util.List<String> out = new java.util.ArrayList<String>();
        for (String p : DSH_PKGS) {
            if (isInstalled(ctx, p)) {
                out.add(p);
            }
        }
        return out;
    }

    /** 登录页的桌面 UA。换成手机 UA 会被 `wtloginmqq://` 拽走，WebView 白屏。 */
    static final String LOGIN_UA = MarvisApi.LOGIN_UA;

    private static final String URL_QC =
            "https://graph.qq.com/oauth2.0/authorize?which=Login&display=pc&response_type=code"
                    + "&client_id=1903794758&redirect_uri="
                    + "https%3A%2F%2Fyybadaccess.3g.qq.com%2Fmarvis_client_login%2Fmarvis_oauth"
                    + "%3Flogin_type%3DQC&state=";

    private static final String URL_WX =
            "https://open.weixin.qq.com/connect/qrconnect?appid=wxb650708317d56f88"
                    + "&redirect_uri="
                    + "https%3A%2F%2Fyybadaccess.3g.qq.com%2Fmarvis_client_login%2Fmarvis_oauth"
                    + "%3Flogin_type%3DWX"
                    + "&response_type=code&scope=snsapi_login&state=";

    /** 界面回调 */
    interface Host {
        void onStatus(String text);

        void onAccount(String nickname, String openid, String loginType, long expiresAt);

        void onQuota(Long avail, Long total, String note, long frozen);

        void onCopied(String nickname, String openid, String loginType, long expiresAt);

        void onToast(String msg);

        void onLoginPage(boolean show);

        void onBusy(boolean busy, String note);

        /**
         * DSH Go 装了哪些、现在默认开哪个。
         *
         * @param target    这次会打开的包名；一个都没装就是空串
         * @param installed 装了的所有包名，逗号分隔；没有就是空串
         */
        void onDshState(String target, String installed);

        /** 下拉刷新做完了，界面可以收转圈了。不管成功失败都会来一次 */
        void onRefreshDone();

        /**
         * 设备指纹变了（收下了一枚 / 被清掉了）。
         *
         * @param value  36 hex；空串表示现在没有
         * @param source pasted / auto / 空
         */
        void onQimei(String value, String source);
    }

    private final Context ctx;
    private final WebView webView;
    private final AccountStore store;
    private final Host host;
    private final Handler main = new Handler(Looper.getMainLooper());

    /** 这次授权用的 state（QQ 是小数形态字符串，微信是 guid） */
    private String state = "";
    /** 这次授权用的 login_type：QC / WX */
    private String loginType = "QC";
    /** 拦到过 code 就别再拦（回调可能命中好几次） */
    private volatile boolean delivered = false;
    /** 正在换 token，别并发换两遍 */
    private volatile boolean exchanging = false;

    LoginCore(Context ctx, WebView webView, AccountStore store, Host host) {
        this.ctx = ctx;
        this.webView = webView;
        this.store = store;
        this.host = host;
    }

    String guid() {
        return store.guid();
    }

    // ==================== 界面拿初始状态 ====================

    /** 网页画完第一件事：把已存的账号画出来，顺便核一次额度 */
    void pushStoredState() {
        // DSH Go 装没装、这次开哪个 —— 跟登录状态无关，界面一出来就该知道
        pushDshState();
        // 指纹也一出来就摆上：它跟登录状态无关，登不登都得能填
        pushQimei();

        if (store.hasAccount()) {
            host.onAccount(store.nickname(), store.openid(), store.loginTypeName(),
                    store.expiresAt());
            host.onStatus("正在看看还能不能用…");
            refreshQuota(false);
        } else {
            host.onStatus("还没登录，点下面的按钮就行");
        }
    }

    // ==================== 登录 ====================

    void startLogin(String type) {
        delivered = false;
        loginType = "WX".equalsIgnoreCase(type) ? "WX" : "QC";

        if ("WX".equals(loginType)) {
            // 微信的 state 用设备 guid
            state = store.guid();
            webView.loadUrl(URL_WX + state);
        } else {
            loginType = "QC";
            // QQ 的 state 必须是小数形态字符串，不能是整数。
            // 别用 String.valueOf(Math.random()*100)：随到极小的数会出 "4.5E-5" 这种科学计数法。
            state = String.format(Locale.US, "%.7f", Math.random() * 100.0);
            webView.loadUrl(URL_QC + state);
        }

        host.onLoginPage(true);
        host.onBusy(true, "正在打开登录页…");
        host.onStatus("等你在手机上确认…确认完这边自己会弄好，不用你复制");
    }

    /** 从登录页退回管理页 */
    void showHome() {
        host.onLoginPage(false);
        host.onBusy(false, "");
        host.onStatus(store.hasAccount() ? "可以用了" : "还没登录");
    }

    /**
     * 看这个 URL 是不是回调，是就拦下来换 token。
     *
     * @return 给 WebView 的假页面；不是回调就返回 null（让它正常加载）
     */
    android.webkit.WebResourceResponse handleCallbackUrl(String url) {
        if (url == null) {
            return null;
        }
        String low = url.toLowerCase(Locale.US);
        if (!low.contains("marvis_oauth") && !low.contains("marvis_client_login")) {
            return null;
        }
        if (!low.contains("code=")) {
            return null;
        }
        String code = queryParam(url, "code");
        if (TextUtils.isEmpty(code)) {
            return null;
        }
        if (delivered) {
            return emptyHtml("已经拿到过授权码了");
        }
        delivered = true;

        String type = queryParam(url, "login_type");
        type = TextUtils.isEmpty(type) ? loginType : type.toUpperCase(Locale.US);
        String st = queryParam(url, "state");
        if (TextUtils.isEmpty(st)) {
            st = state;
        }
        this.loginType = type;
        this.state = st;

        host.onStatus("拿到了，正在弄…");
        host.onBusy(true, "正在弄…");
        beginExchange(code, type, st);
        return emptyHtml("拿到了，正在弄…");
    }

    /**
     * 拿 code 换登录态。
     *
     * 跑在后台线程：要发网络请求，不能卡界面。
     */
    private void beginExchange(final String code, final String type, final String st) {
        if (exchanging) {
            return;
        }
        exchanging = true;
        new Thread(new Runnable() {

            @Override
            public void run() {
                try {
                    Map<String, String> jar = null;
                    String failReason = "";
                    try {
                        jar = MarvisApi.exchangeCode(code, type, store.guid(), st);
                    } catch (MarvisApi.ApiException e) {
                        failReason = e.getMessage();
                    } catch (Throwable t) {
                        failReason = MarvisApi.simpleError(t);
                    }

                    // 换不到就翻 Cookie：请求真到了腾讯，登录态会写进 Cookie
                    if (jar == null || TextUtils.isEmpty(jar.get("accesstoken"))) {
                        jar = harvestCookie();
                    }

                    if (jar == null || TextUtils.isEmpty(jar.get("openid"))
                            || TextUtils.isEmpty(jar.get("accesstoken"))) {
                        final String msg = failReason.isEmpty()
                                ? "登录没成功"
                                : failReason;
                        main.post(new Runnable() {

                            @Override
                            public void run() {
                                host.onBusy(false, "");
                                host.onStatus("登录失败：" + msg);
                                host.onToast(msg);
                                host.onLoginPage(false);
                            }
                        });
                        return;
                    }

                    saveAndPublish(jar, type);
                } finally {
                    exchanging = false;
                }
            }
        }).start();
    }

    /** 从 WebView 的 Cookie 里捞登录态（兜底路线） */
    private Map<String, String> harvestCookie() {
        try {
            CookieManager cm = CookieManager.getInstance();
            String[] probes = {
                    "https://yybadaccess.3g.qq.com/",
                    "https://yybadaccess.3g.qq.com",
                    "https://yybadaccess.3g.qq.com/marvis_client_login",
                    "https://marvis.qq.com/",
            };
            for (String url : probes) {
                String raw = cm.getCookie(url);
                if (TextUtils.isEmpty(raw)) {
                    continue;
                }
                Map<String, String> jar = new HashMap<>();
                for (String part : raw.split(";")) {
                    int eq = part.indexOf('=');
                    if (eq <= 0) {
                        continue;
                    }
                    jar.put(part.substring(0, eq).trim().toLowerCase(Locale.US),
                            part.substring(eq + 1).trim());
                }
                if (!TextUtils.isEmpty(jar.get("openid"))
                        && !TextUtils.isEmpty(jar.get("accesstoken"))) {
                    return jar;
                }
            }
            return null;
        } catch (Throwable t) {
            return null;
        }
    }

    /** 存下来 + 查昵称和额度 + 告诉界面 */
    private void saveAndPublish(final Map<String, String> jar, final String type) {
        final String openid = jar.get("openid");
        final String access = jar.get("accesstoken");
        String refresh = jar.get("refreshtoken");
        if (TextUtils.isEmpty(refresh)) {
            refresh = access;
        }
        // 有效期：Cookie 里可能带，没有就按平台给个保守的
        long exp = parseExpiry(jar, type);

        // ① 先存。后面就算全挂了，凭证也已经在手机上
        store.save(openid, access, refresh, exp, type, jar.get("nickname"));

        // ② 查昵称（失败不影响使用）
        String nick = "";
        try {
            MarvisApi.Profile p = MarvisApi.fetchProfile(openid, access, refresh, store.guid(), type);
            if (p != null && !TextUtils.isEmpty(p.nickname)) {
                nick = p.nickname;
                store.saveNickname(nick);
            }
        } catch (Throwable ignored) {
            // 拿不到昵称就算了，显示 openid
        }
        final String nickFinal = nick.isEmpty() ? store.nickname() : nick;

        // ③ 查额度
        Long avail = null;
        Long total = null;
        long frozen = 0;
        String note = "";
        try {
            MarvisApi.Wallet w = MarvisApi.fetchWallet(openid, access, store.guid(), type);
            avail = w.avail;
            total = w.total;
            frozen = w.frozen;
        } catch (MarvisApi.ApiException e) {
            note = e.getMessage();
        } catch (Throwable t) {
            note = MarvisApi.simpleError(t);
        }
        final Long fAvail = avail;
        final Long fTotal = total;
        final long fFrozen = frozen;
        final String fNote = note;

        // ③-b 指纹：手上没有就趁登录页刚跑完顺手捡一枚（捡不到不勉强，DSH Go 有包内兜底）
        if (!AccountStore.looksLikeQimei(store.qimei36())) {
            harvestQimei();
        }

        // ④ 写剪贴板：交出去的是**换好的凭证**，不是 code
        final String json = buildCredentialJson(openid, access, refresh, exp, type, nickFinal);
        final boolean wrote = writeClipboard(json);

        main.post(new Runnable() {

            @Override
            public void run() {
                host.onBusy(false, "");
                host.onLoginPage(false);
                host.onAccount(nickFinal, openid, type, exp);
                host.onQuota(fAvail, fTotal, fNote, fFrozen);
                pushQimei();

                String who = MarvisApi.platformName(type) + "·"
                        + (TextUtils.isEmpty(nickFinal) ? mask(openid) : nickFinal);
                host.onStatus("好了：" + who);

                if (wrote) {
                    host.onCopied(nickFinal, openid, type, exp);
                } else {
                    host.onToast("登上了，但复制没成功 —— 点「再复制一次」试试");
                }

                // 留 1.4 秒让人看清结果再跳回去
                main.postDelayed(new Runnable() {

                    @Override
                    public void run() {
                        openDsh();
                    }
                }, 1400L);
            }
        });
    }

    // ==================== 账号管理 ====================

    /** 再复制一次凭证 */
    void recopy() {
        if (!store.hasAccount()) {
            host.onToast("还没登录过，先登一次");
            return;
        }
        String json = buildCredentialJson(store.openid(), store.accessToken(),
                store.refreshToken(), store.expiresAt(), store.loginTypeName(), store.nickname());
        boolean ok = writeClipboard(json);
        host.onToast(ok ? "复制好了，回 DSH Go 粘贴就行" : "复制没成功，再点一次试试");
    }

    /**
     * 下拉刷新：额度 + 环境，两样一起重查。
     *
     * 跟「查一下」那个按钮的区别就是这里多个 {@link #pushDshState()}——
     * 用户可能在别的窗口装了/卸了 DSH Go，下拉一下就能反映出来。
     */
    void refreshAll() {
        pushDshState();
        if (!store.hasAccount()) {
            // 没登录就没什么好查的，但要立刻把转圈收掉，别让人干等着
            refreshQuota(true, new Runnable() {

                @Override
                public void run() {
                    host.onRefreshDone();
                }
            });
            return;
        }
        refreshQuota(true, new Runnable() {

            @Override
            public void run() {
                host.onRefreshDone();
            }
        });
    }

    /** 重新查额度，不关系到刷完信号（给内部调用） */
    void refreshQuota(final boolean announce) {
        refreshQuota(announce, null);
    }

    /**
     * 重新查额度。
     *
     * @param announce 查到了要不要弹一句提示
     * @param done     不管成没成，最后都会在主线程调一次 —— 下拉刷新靠它收转圈
     */
    void refreshQuota(final boolean announce, final Runnable done) {
        if (!store.hasAccount()) {
            host.onQuota(null, null, "还没登录", 0);
            if (done != null) {
                main.post(done);
            }
            return;
        }
        new Thread(new Runnable() {

            @Override
            public void run() {
                try {
                    MarvisApi.Wallet w = MarvisApi.fetchWallet(store.openid(), store.accessToken(),
                            store.guid(), store.loginTypeName());
                    final Long a = w.avail;
                    final Long t = w.total;
                    final long fz = w.frozen;
                    main.post(new Runnable() {

                        @Override
                        public void run() {
                            host.onQuota(a, t, "", fz);
                            host.onAccount(store.nickname(), store.openid(),
                                    store.loginTypeName(), store.expiresAt());
                            host.onStatus("可以用");
                            if (announce) {
                                host.onToast("查到了");
                            }
                            if (done != null) {
                                done.run();
                            }
                        }
                    });
                } catch (final MarvisApi.ApiException e) {
                    main.post(new Runnable() {

                        @Override
                        public void run() {
                            host.onQuota(null, null, e.getMessage(), 0);
                            host.onStatus(e.getMessage());
                            if (announce) {
                                host.onToast(e.getMessage());
                            }
                            if (done != null) {
                                done.run();
                            }
                        }
                    });
                } catch (final Throwable t) {
                    main.post(new Runnable() {

                        @Override
                        public void run() {
                            String msg = "查额度失败：" + MarvisApi.simpleError(t);
                            host.onQuota(null, null, msg, 0);
                            host.onStatus(msg);
                            if (announce) {
                                host.onToast(msg);
                            }
                            if (done != null) {
                                done.run();
                            }
                        }
                    });
                }
            }
        }).start();
    }

    /** 清空本机凭证（界面那边已经确认过了） */
    void clearCreds() {
        store.clear();
        try {
            CookieManager.getInstance().removeAllCookies(null);
            CookieManager.getInstance().flush();
        } catch (Throwable ignored) {
        }
        host.onAccount("", "", "", 0);
        host.onQuota(null, null, "", 0);
        host.onStatus("清掉了，点上面的按钮重新登一次");
        host.onToast("清掉了");
    }

    // ==================== 打开 DSH Go ====================

    /**
     * 跳回 DSH Go。
     *
     * 先看用户有没有手动指定过（preferredPkg），指定了并且确实装着就用它；
     * 否则按优先级现查：共存版优先，其次原版。
     */
    void openDsh() {
        String pkg = resolveTarget();
        if (pkg == null) {
            host.onToast("没找到 DSH Go。共存版和原版都没装");
            pushDshState();
            return;
        }
        launchPkg(pkg);
    }

    /** 打开指定的那个包（界面上点某个按钮直接指定时用） */
    void openDsh(String pkg) {
        if (!isInstalled(ctx, pkg)) {
            host.onToast("这个没装：" + pkgLabel(pkg));
            return;
        }
        // 用户明确点了哪个，就记住，以后默认开它
        store.setPreferredPkg(pkg);
        pushDshState();
        launchPkg(pkg);
    }

    /** 忘掉用户指定，回到「共存版优先、其次原版」的自动挑法 */
    void openDshAuto() {
        store.clearPreferredPkg();
        pushDshState();
        openDsh();
    }

    private void launchPkg(String pkg) {
        try {
            Intent i = ctx.getPackageManager().getLaunchIntentForPackage(pkg);
            if (i == null) {
                host.onToast(pkgLabel(pkg) + "打不开，可能被系统禁了");
                return;
            }
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
        } catch (Throwable t) {
            host.onToast("打不开：" + MarvisApi.simpleError(t));
        }
    }

    /**
     * 定下来这次要开哪个。
     *
     * 优先用用户上次指定的；但那个包要是被卸了，就退回自动挑。
     */
    private String resolveTarget() {
        String pref = store.preferredPkg();
        if (!TextUtils.isEmpty(pref) && isInstalled(ctx, pref)) {
            return pref;
        }
        return findDsh(ctx);
    }

    /** 现在打开会开哪个（可能为 null）；界面用来显示按钮文字 */
    String currentTarget() {
        return resolveTarget();
    }

    /** 装了哪几个，让界面决定要不要显示切换 */
    java.util.List<String> installed() {
        return installedDsh(ctx);
    }

    /** 把当前该显示的信息推给界面 */
    void pushDshState() {
        String target = resolveTarget();
        List<String> all = installedDsh(ctx);
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < all.size(); i++) {
            if (i > 0) {
                sb.append(',');
            }
            sb.append(all.get(i));
        }
        host.onDshState(target == null ? "" : target, sb.toString());
    }

    // ==================== 设备指纹 qimei36 ====================
    //
    // 新协议（2026-12）除了账号，还要一枚设备指纹。上游只认「Beacon 真的发过」的值：
    // 随手编 36 个 hex 第一次请求就 4100404。手机上拿不到 Marvis 客户端的数据，
    // 所以这里**只当搬运工**，三条来路：
    //
    //   ① 手填/粘贴（pasted）—— 人在别处拿到了真值，贴进来；
    //   ② 从登录页的 Cookie 里捡（auto）—— 登录页跑腾讯自己的 beacon，可能留一枚；
    //   ③ 都没有 —— 就不填，DSH Go 会退回包里自带那份。
    //
    // 它跟 guid 是两件事：guid 绑 token，qimei36 只给风控看。

    /** 现在这枚（空串 = 没有） */
    String qimei36() {
        return store.qimei36();
    }

    /** 把指纹推给界面 */
    void pushQimei() {
        host.onQimei(store.qimei36(), store.qimeiSource());
    }

    /**
     * 收一枚手填的。
     *
     * @return 收下的值；格式不对返回 null（界面据此提示）
     */
    String acceptQimei(String raw) {
        String v = store.setQimei36(raw, "pasted");
        if (v == null) {
            host.onToast("这串不像设备指纹：要 36 位 0-9 a-f");
            return null;
        }
        pushQimei();
        host.onToast("收下了，下次复制凭证会一起带过去");
        return v;
    }

    /** 从剪贴板直接取一枚（省得在手机上敲 36 个字符） */
    void pasteQimei() {
        String text = "";
        try {
            ClipboardManager cbm = (ClipboardManager) ctx.getSystemService(Context.CLIPBOARD_SERVICE);
            if (cbm != null && cbm.hasPrimaryClip() && cbm.getPrimaryClip() != null
                    && cbm.getPrimaryClip().getItemCount() > 0) {
                CharSequence cs = cbm.getPrimaryClip().getItemAt(0).coerceToText(ctx);
                text = cs == null ? "" : cs.toString();
            }
        } catch (Throwable ignored) {
        }
        String hit = findQimeiIn(text);
        if (hit.isEmpty()) {
            host.onToast("剪贴板里没找到 36 位的指纹");
            return;
        }
        acceptQimei(hit);
    }

    /** 清掉本机这枚（不影响 DSH Go 里已经导入的） */
    void clearQimei() {
        store.clearQimei36();
        pushQimei();
        host.onToast("清掉了，DSH Go 会用包里自带那份");
    }

    /**
     * 从登录页的 Cookie 里找一枚。
     *
     * 为什么可能找得到：ptlogin / graph 这些页会跑腾讯自己的 beacon，
     * 有时会在 `.qq.com` 下留 `qimei36`。找不到就是找不到，不编。
     *
     * @return 找到的值；没有返回空串
     */
    String harvestQimei() {
        String[] probes = {
                "https://qq.com/",
                "https://ptlogin2.qq.com/",
                "https://ui.ptlogin2.qq.com/",
                "https://graph.qq.com/",
                "https://open.weixin.qq.com/",
                "https://yybadaccess.3g.qq.com/",
        };
        try {
            CookieManager cm = CookieManager.getInstance();
            for (String url : probes) {
                String raw = cm.getCookie(url);
                String hit = findQimeiIn(raw);
                if (!hit.isEmpty()) {
                    return store.setQimei36(hit, "auto");
                }
            }
        } catch (Throwable ignored) {
        }
        return "";
    }

    /** 「自动找一次」——界面上那个链接用 */
    void autoFindQimei() {
        new Thread(new Runnable() {

            @Override
            public void run() {
                final String hit = harvestQimei();
                main.post(new Runnable() {

                    @Override
                    public void run() {
                        pushQimei();
                        host.onToast(hit.isEmpty()
                                ? "登录页里没留指纹。先登一次 QQ 再来试，或者直接贴"
                                : "从登录页捡到一枚，收下了");
                    }
                });
            }
        }).start();
    }

    /**
     * 在一段文本里找 36 位 hex。JSON、Cookie 串、纯值都认 ——
     * 因为人可能把整段 `{"qimei36":"..."}` 或者 `a=1; qimei36=...` 贴进来。
     */
    static String findQimeiIn(String text) {
        if (text == null || text.isEmpty()) {
            return "";
        }
        java.util.regex.Matcher m =
                java.util.regex.Pattern.compile("(?<![0-9a-fA-F])([0-9a-fA-F]{36})(?![0-9a-fA-F])").matcher(text);
        if (m.find()) {
            return m.group(1).toLowerCase(Locale.US);
        }
        return "";
    }

    // ==================== 凭证 JSON ====================

    /**
     * 交给剪贴板的内容。
     *
     * 跟老版 `{"kind":"marvis-login","code":...}` 不同，这里给的是**换好的 token**：
     * ```
     * {"kind":"marvis-login","login_type":"QC","openid":"...","access_token":"...",
     *  "refresh_token":"...","expires_at":1234567890,"nickname":"...","guid":"..."}
     * ```
     * 插件的 `import` 读不到剪贴板，所以这份东西现在是给人**手动看/手动填**的兜底，
     * 也是将来插件接剪贴板时的约定格式。
     *
     * 1.7.0 起多带一枚 `qimei36`：新协议除了账号，还要一枚「Beacon 真发过」的
     * 设备指纹（随手编 36 个 hex 一律 4100404）。有就带上，没有就不写这一格 ——
     * 老插件读到多出来的字段不受影响，新插件读到就直接收下。
     */
    private String buildCredentialJson(String openid, String access, String refresh,
                                       long expiresAt, String type, String nickname) {
        StringBuilder sb = new StringBuilder();
        sb.append("{\"kind\":\"marvis-login\"");
        sb.append(",\"login_type\":\"").append(esc("WX".equals(type) ? "WX" : "QC")).append("\"");
        sb.append(",\"openid\":\"").append(esc(openid)).append("\"");
        sb.append(",\"access_token\":\"").append(esc(access)).append("\"");
        sb.append(",\"refresh_token\":\"").append(esc(refresh)).append("\"");
        sb.append(",\"expires_at\":").append(expiresAt > 0 ? expiresAt : 0L);
        sb.append(",\"nickname\":\"").append(esc(nickname == null ? "" : nickname)).append("\"");
        sb.append(",\"guid\":\"").append(esc(store.guid())).append("\"");
        String qm = store.qimei36();
        if (AccountStore.looksLikeQimei(qm)) {
            sb.append(",\"qimei36\":\"").append(esc(qm)).append("\"");
        }
        sb.append('}');
        return sb.toString();
    }

    private boolean writeClipboard(final String json) {
        // ClipboardManager 在部分 ROM 上只认主线程调用，后台线程写会静默失败。
        // 这里一律挪到主线程，写完再等结果。
        if (Looper.myLooper() == Looper.getMainLooper()) {
            return doWriteClipboard(json);
        }
        final boolean[] done = new boolean[]{false};
        final boolean[] ok = new boolean[]{false};
        main.post(new Runnable() {

            @Override
            public void run() {
                ok[0] = doWriteClipboard(json);
                done[0] = true;
            }
        });
        long deadline = System.currentTimeMillis() + 1500L;
        while (!done[0] && System.currentTimeMillis() < deadline) {
            try {
                Thread.sleep(30L);
            } catch (InterruptedException e) {
                break;
            }
        }
        return ok[0];
    }

    private boolean doWriteClipboard(String json) {
        for (int attempt = 0; attempt < 2; attempt++) {
            try {
                ClipboardManager cbm = (ClipboardManager) ctx.getSystemService(Context.CLIPBOARD_SERVICE);
                if (cbm != null) {
                    cbm.setPrimaryClip(ClipData.newPlainText("marvis-login", json));
                    return true;
                }
            } catch (Throwable ignored) {
            }
        }
        return false;
    }

    // ==================== 小工具 ====================

    /**
     * 从 Cookie 里解析有效期。
     *
     * 上游可能给 `access_token_expire_time`，单位是秒或毫秒。没有就按平台保守估：
     * QQ 30 天、微信 2 小时 —— 这是从老版 `CookieJar.expiresAtOf` 沿下来的兜底，
     * 不是上游保证值，界面上会显示成"有效期至"，过期了会提示重登。
     */
    private static long parseExpiry(Map<String, String> jar, String type) {
        long now = System.currentTimeMillis();
        String raw = jar.get("access_token_expire_time");
        if (!TextUtils.isEmpty(raw)) {
            try {
                long v = Long.parseLong(raw.trim());
                if (v > 1_000_000_000_000L) {
                    return v;
                }
                if (v > 1_000_000_000L) {
                    return v * 1000L;
                }
            } catch (Throwable ignored) {
            }
        }
        return now + ("WX".equals(type) ? 2L * 3600_000L : 30L * 86400_000L);
    }

    static String queryParam(String url, String key) {
        if (url == null) {
            return null;
        }
        String q = url;
        int hash = q.indexOf('#');
        if (hash >= 0) {
            q = q.substring(0, hash);
        }
        int qm = q.indexOf('?');
        if (qm >= 0) {
            q = q.substring(qm + 1);
        }
        for (String pair : q.split("&")) {
            int eq = pair.indexOf('=');
            String k = eq >= 0 ? pair.substring(0, eq) : pair;
            String v = eq >= 0 ? pair.substring(eq + 1) : "";
            if (key.equals(k)) {
                return decode(v);
            }
        }
        return null;
    }

    static String decode(String s) {
        try {
            return java.net.URLDecoder.decode(s, "UTF-8");
        } catch (Throwable t) {
            return s;
        }
    }

    static String mask(String s) {
        if (s == null || s.isEmpty()) {
            return "—";
        }
        if (s.length() <= 8) {
            return s;
        }
        return s.substring(0, 4) + "…" + s.substring(s.length() - 4);
    }

    private static String esc(String s) {
        if (s == null) {
            return "";
        }
        StringBuilder sb = new StringBuilder(s.length() + 8);
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"':
                    sb.append("\\\"");
                    break;
                case '\\':
                    sb.append("\\\\");
                    break;
                case '\n':
                    sb.append("\\n");
                    break;
                case '\r':
                    sb.append("\\r");
                    break;
                case '\t':
                    sb.append("\\t");
                    break;
                default:
                    if (c < ' ') {
                        sb.append(String.format(Locale.US, "\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
            }
        }
        return sb.toString();
    }

    private static android.webkit.WebResourceResponse emptyHtml(String msg) {
        String html = "<html><head><meta charset=\"utf-8\">"
                + "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
                + "<title>鱼登录</title></head>"
                + "<body style=\"font-family:sans-serif;padding:28px;line-height:1.7\">"
                + "<h3>" + msg + "</h3></body></html>";
        return new android.webkit.WebResourceResponse("text/html", "utf-8",
                new java.io.ByteArrayInputStream(html.getBytes(java.nio.charset.StandardCharsets.UTF_8)));
    }
}
