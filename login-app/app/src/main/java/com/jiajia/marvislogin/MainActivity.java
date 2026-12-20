package com.jiajia.marvislogin;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

/**
 * 鱼登录 ── 界面层。
 *
 * 这个类只干两件事：把 {@link LoginCore} 的状态画到网页上，把网页上的点击转给它。
 * 业务逻辑（拦 code、换 token、存账号、查额度）全在 LoginCore / MarvisApi / AccountStore。
 *
 * ## 两层 WebView
 *
 * ```
 * viewHost   管理后台（assets/ui/index.html）—— 平时看到的界面
 * loginView  腾讯的登录页 —— 只在内层，平时藏着
 * ```
 *
 * 分开是因为登录页要给足高度（二维码才扫得动），而且它的 Cookie 和跳转逻辑不能
 * 跟管理后台搅在一起。
 */
public class MainActivity extends Activity {

    /** 网页调原生用的名字 */
    private static final String BRIDGE = "FishNative";

    private LoginCore core;

    /** 管理后台 */
    private WebView viewHost;
    /** 腾讯登录页 */
    private WebView loginView;
    /** 装两个 WebView 的根布局（切深浅色时要换底色） */
    private FrameLayout rootView;

    /** 网页加载完了没有 */
    private volatile boolean uiReady = false;
    /** 网页没就绪时先攒着要执行的 JS */
    private final StringBuilder pendingJs = new StringBuilder();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        applyEdgeToEdge();

        FrameLayout root = new FrameLayout(this);
        rootView = root;
        root.setBackgroundColor(0xFFFFFFFF);

        // ---------- 内层：腾讯登录页 ----------
        loginView = new WebView(this);
        loginView.setVisibility(View.GONE);
        loginView.setKeepScreenOn(true);
        root.addView(loginView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        // ---------- 外层：管理后台 ----------
        viewHost = new WebView(this);
        root.addView(viewHost, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        setContentView(root);

        installInsetWatcher(root);

        AccountStore store = new AccountStore(this);
        core = new LoginCore(this, loginView, store, new LoginCore.Host() {

            @Override
            public void onStatus(String text) {
                runJs("FishUI.setStatus(" + jsStr(text) + ");");
            }

            @Override
            public void onAccount(String nickname, String openid, String loginType, long expiresAt) {
                runJs("FishUI.setAccount(" + jsStr(nickname) + "," + jsStr(openid) + ","
                        + jsStr(loginType) + "," + expiresAt + ");");
            }

            @Override
            public void onQuota(Long avail, Long total, String note, long frozen) {
                if (avail == null || total == null) {
                    runJs("FishUI.setQuota(null,null," + jsStr(note == null ? "" : note)
                            + ",0);");
                } else {
                    runJs("FishUI.setQuota(" + avail + "," + total + "," + jsStr("")
                            + "," + frozen + ");");
                }
            }

            @Override
            public void onCopied(String nickname, String openid, String loginType, long expiresAt) {
                runJs("FishUI.onCopied(" + jsStr(nickname) + "," + jsStr(openid) + ","
                        + jsStr(loginType) + "," + expiresAt + ");");
            }

            @Override
            public void onToast(String msg) {
                runJs("FishUI.toast(" + jsStr(msg) + ");");
            }

            @Override
            public void onLoginPage(final boolean show) {
                runOnUiThread(new Runnable() {

                    @Override
                    public void run() {
                        loginView.setVisibility(show ? View.VISIBLE : View.GONE);
                        viewHost.setVisibility(show ? View.GONE : View.VISIBLE);
                    }
                });
            }

            @Override
            public void onBusy(boolean busy, String note) {
                runJs("FishUI.setBusy(" + busy + "," + jsStr(note == null ? "" : note) + ");");
            }

            @Override
            public void onDshState(String target, String installed) {
                runJs("FishUI.setDsh(" + jsStr(target == null ? "" : target) + ","
                        + jsStr(installed == null ? "" : installed) + ");");
            }

            @Override
            public void onRefreshDone() {
                runJs("FishUI.onRefreshDone();");
            }

            @Override
            public void onQimei(String value, String source) {
                runJs("FishUI.setQimei(" + jsStr(value == null ? "" : value) + ","
                        + jsStr(source == null ? "" : source) + ");");
            }
        });

        setupViewHost();
        setupLoginView();
        viewHost.loadUrl("file:///android_asset/ui/index.html");
    }

    // ==================== 沉浸式（状态栏 / 导航栏） ====================

    /**
     * 状态栏和底部导航栏都画成透明，让网页铺到它们下面去。
     *
     * 三件事：
     *   1. 两条栏的颜色给透明，并关掉系统在 29+ 给它们自动加的那层半透明遮罩；
     *   2. 布局标志里加上 LAYOUT_FULLSCREEN / LAYOUT_HIDE_NAVIGATION —— 这是
     *      「内容可以画到栏底下」的开关，少了它透明色只是一块纯黑或者纯白；
     *   3. 页面底色是浅色，所以图标要深色（23+ 是状态栏、26+ 是导航栏），
     *      不设这一条，深图标配浅底会看不见。
     *
     * 刘海：28+ 允许画进刘海区，否则状态栏那段会空出一条黑边。
     */
    private void applyEdgeToEdge() {
        Window w = getWindow();

        w.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        w.setStatusBarColor(Color.TRANSPARENT);
        w.setNavigationBarColor(Color.TRANSPARENT);

        if (Build.VERSION.SDK_INT >= 29) {
            // 29 起系统会自作主张给透明栏加一层对比遮罩，关掉才是真的透明
            w.setStatusBarContrastEnforced(false);
            w.setNavigationBarContrastEnforced(false);
        }

        if (Build.VERSION.SDK_INT >= 28) {
            WindowManager.LayoutParams lp = w.getAttributes();
            lp.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            w.setAttributes(lp);
        }

        applySystemBars(isSystemDark());
    }

    /**
     * 按当前深浅换两条栏的图标颜色和窗口底色。
     *
     * 浅色底要深图标（LIGHT_* 这两个标志的意思其实是「底色浅，请把图标画深」），
     * 深色底反过来。窗口底色也一起换：WebView 还没画出内容的那一瞬间，
     * 露出来的就是这一层，浅色模式闪白、深色模式闪白就特别扎眼。
     */
    private void applySystemBars(boolean dark) {
        int flags = View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION;
        if (!dark) {
            if (Build.VERSION.SDK_INT >= 23) {
                flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            }
            if (Build.VERSION.SDK_INT >= 26) {
                flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            }
        }
        getWindow().getDecorView().setSystemUiVisibility(flags);

        int bg = dark ? 0xFF0F1218 : 0xFFF4F6FA;
        getWindow().setBackgroundDrawable(new android.graphics.drawable.ColorDrawable(bg));
        if (rootView != null) {
            rootView.setBackgroundColor(bg);
        }
        if (viewHost != null) {
            viewHost.setBackgroundColor(bg);
        }
    }

    /** 系统现在是深色吗（跟的是系统设置，不是网页选的那个） */
    private boolean isSystemDark() {
        int mode = getResources().getConfiguration().uiMode
                & android.content.res.Configuration.UI_MODE_NIGHT_MASK;
        return mode == android.content.res.Configuration.UI_MODE_NIGHT_YES;
    }

    /**
     * 系统换了深浅（开了 uiMode 这个 configChanges，所以不会被重建）。
     *
     * 不在这里直接改栏车图标：用户可能选的是「固定深色」或「固定浅色」，
     * 最终怎么画由网页说了算。这里只把「系统变了」告诉它。
     */
    @Override
    public void onConfigurationChanged(android.content.res.Configuration cfg) {
        super.onConfigurationChanged(cfg);
        runJs("if(window.FishUI&&FishUI.onSystemTheme){FishUI.onSystemTheme('"
                + (isSystemDark() ? "dark" : "light") + "');}");
    }

    /**
     * 把两条栏实际有多高告诉网页。
     *
     * WebView 里 {@code env(safe-area-inset-*)} 在 Android 上恒为 0，指望它让位
     * 是空的。所以量出来、写成 CSS 变量 {@code --sat} / {@code --sab}，样式表那边
     * 用 var(...) 兜 env(...)。
     *
     * 监听挂在 root 上而不是 WebView 上：横竖屏切换、手势导航条出现/收起、
     * 输入法弹出都会重发一次 insets。
     */
    private void installInsetWatcher(FrameLayout root) {
        root.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {

            @Override
            public WindowInsets onApplyWindowInsets(View v, WindowInsets insets) {
                int top;
                int bottom;
                if (Build.VERSION.SDK_INT >= 30) {
                    android.graphics.Insets bars =
                            insets.getInsets(WindowInsets.Type.systemBars());
                    top = bars.top;
                    bottom = bars.bottom;
                } else {
                    top = insets.getSystemWindowInsetTop();
                    bottom = insets.getSystemWindowInsetBottom();
                }
                pushInsets(top, bottom);
                // 不消费：两个 WebView 仍然要满屏，让位的事交给 CSS
                return insets;
            }
        });
        root.requestApplyInsets();
    }

    /** 只写有变化的那个，避免每帧刷一次 DOM */
    private int lastInsetTop = -1;
    private int lastInsetBottom = -1;

    private void pushInsets(final int top, final int bottom) {
        if (top == lastInsetTop && bottom == lastInsetBottom) {
            return;
        }
        lastInsetTop = top;
        lastInsetBottom = bottom;

        // 腾讯登录页不受我们控制，不能让它被状态栏压住（二维码顶上去就扫不了）。
        // 它自己留白、底色是白的，正好跟深色状态栏图标搭得上。
        if (loginView != null) {
            loginView.setPadding(0, top, 0, 0);
        }

        // 单位要换：insets 是物理像素，CSS 的 px 是 dp。不除密度，
        // 状态栏 44dp 会被当成 121px 写进样式表，顶上就空出一大条。
        float density = getResources().getDisplayMetrics().density;
        if (density <= 0f) {
            density = 1f;
        }
        int cssTop = Math.round(top / density);
        int cssBottom = Math.round(bottom / density);

        runJs("(function(){var r=document.documentElement.style;"
                + "r.setProperty('--sat','" + cssTop + "px');"
                + "r.setProperty('--sab','" + cssBottom + "px');"
                + "})();");
    }

    // ==================== 管理后台 ====================

    @SuppressLint("SetJavaScriptEnabled")
    private void setupViewHost() {
        WebSettings s = viewHost.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowFileAccessFromFileURLs(true);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        // 管理后台纯本地，不联网
        s.setBlockNetworkLoads(true);

        viewHost.setBackgroundColor(0xFFFFFFFF);
        viewHost.addJavascriptInterface(new Bridge(), BRIDGE);
        viewHost.setWebViewClient(new WebViewClient() {

            @Override
            public void onPageFinished(WebView v, String url) {
                uiReady = true;
                runJs("FishUI.setGuid(" + jsStr(core.guid()) + ");");
                core.pushStoredState();
                flushPending();
            }
        });
    }

    // ==================== 登录页 ====================

    @SuppressLint("SetJavaScriptEnabled")
    private void setupLoginView() {
        WebSettings s = loginView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setSupportMultipleWindows(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        // 桌面 UA 是能不能跑通的关键：手机 UA 会被 wtloginmqq:// 拽走，WebView 白屏
        s.setUserAgentString(LoginCore.LOGIN_UA);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        s.setUseWideViewPort(false);
        s.setLoadWithOverviewMode(false);
        s.setSupportZoom(true);
        s.setBuiltInZoomControls(true);
        s.setDisplayZoomControls(false);

        CookieManager cm = CookieManager.getInstance();
        cm.setAcceptCookie(true);
        cm.setAcceptThirdPartyCookies(loginView, true);

        loginView.setWebViewClient(new WebViewClient() {

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest req) {
                String url = req == null || req.getUrl() == null ? null : req.getUrl().toString();
                WebResourceResponse hit = core.handleCallbackUrl(url);
                return hit != null ? hit : super.shouldInterceptRequest(v, req);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest req) {
                String url = req == null || req.getUrl() == null ? null : req.getUrl().toString();
                if (core.handleCallbackUrl(url) != null) {
                    return true;
                }
                if (swallowForeignScheme(url)) {
                    return true;
                }
                return super.shouldOverrideUrlLoading(v, req);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView v, String url) {
                if (core.handleCallbackUrl(url) != null) {
                    return true;
                }
                if (swallowForeignScheme(url)) {
                    return true;
                }
                return super.shouldOverrideUrlLoading(v, url);
            }
        });
    }

    /**
     * 拦下腾讯那些唤起本机客户端的 scheme。
     *
     * 这台设备上可能没装 QQ / 微信，不拦的话 WebView 会撞
     * `net::ERR_UNKNOWN_URL_SCHEME` 直接白屏。
     */
    private boolean swallowForeignScheme(String url) {
        if (url == null || url.isEmpty()) {
            return false;
        }
        String low = url.toLowerCase(java.util.Locale.US);
        if (low.startsWith("http://") || low.startsWith("https://") || low.startsWith("about:")
                || low.startsWith("data:") || low.startsWith("javascript:")
                || low.startsWith("file:")) {
            return false;
        }
        return true;
    }

    // ==================== Java → 网页 ====================

    private void runJs(final String js) {
        runOnUiThread(new Runnable() {

            @Override
            public void run() {
                if (!uiReady) {
                    synchronized (pendingJs) {
                        if (pendingJs.length() > 8000) {
                            pendingJs.setLength(0);
                        }
                        pendingJs.append(js).append('\n');
                    }
                    return;
                }
                try {
                    viewHost.evaluateJavascript(js, null);
                } catch (Throwable ignored) {
                }
            }
        });
    }

    private void flushPending() {
        String batch;
        synchronized (pendingJs) {
            batch = pendingJs.toString();
            pendingJs.setLength(0);
        }
        if (batch.isEmpty()) {
            return;
        }
        try {
            viewHost.evaluateJavascript(batch, null);
        } catch (Throwable ignored) {
        }
    }

    /** 把 Java 字符串塞进 JS 单引号字面量 */
    static String jsStr(String s) {
        if (s == null) {
            return "''";
        }
        StringBuilder sb = new StringBuilder(s.length() + 16);
        sb.append('\'');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '\'':
                    sb.append("\\'");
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
                case '<':
                    sb.append("\\u003c");
                    break;
                case '\u2028':
                    sb.append("\\u2028");
                    break;
                case '\u2029':
                    sb.append("\\u2029");
                    break;
                default:
                    if (c < 0x20) {
                        sb.append(String.format("\\u%04x", (int) c));
                    } else {
                        sb.append(c);
                    }
            }
        }
        sb.append('\'');
        return sb.toString();
    }

    // ==================== 网页 → Java ====================

    private class Bridge {

        @JavascriptInterface
        public void onReady() {
            runOnUiThread(new Runnable() {

                @Override
                public void run() {
                    uiReady = true;
                    runJs("FishUI.setGuid(" + jsStr(core.guid()) + ");");
                    core.pushStoredState();
                    flushPending();
                }
            });
        }

        @JavascriptInterface
        public void startLogin(final String type) {
            runOnUiThread(new Runnable() {

                @Override
                public void run() {
                    core.startLogin(type);
                }
            });
        }

        @JavascriptInterface
        public void backHome() {
            runOnUiThread(new Runnable() {

                @Override
                public void run() {
                    core.showHome();
                }
            });
        }

        @JavascriptInterface
        public void recopy() {
            runOnUiThread(new Runnable() {

                @Override
                public void run() {
                    core.recopy();
                }
            });
        }

        @JavascriptInterface
        public void refreshQuota() {
            runOnUiThread(new Runnable() {

                @Override
                public void run() {
                    core.refreshQuota(true);
                }
            });
        }

        /** 下拉刷新：额度 + 有没有装别的版本，一起重查 */
        @JavascriptInterface
        public void refreshAll() {
            runOnUiThread(new Runnable() {

                @Override
                public void run() {
                    core.refreshAll();
                }
            });
        }

        @JavascriptInterface
        public void openDsh() {
            runOnUiThread(new Runnable() {

                @Override
                public void run() {
                    core.openDsh();
                }
            });
        }

        /** 指定开哪个：传包名。空串 = 回到自动挑（共存版优先） */
        @JavascriptInterface
        public void openDshPkg(final String pkg) {
            runOnUiThread(new Runnable() {

                @Override
                public void run() {
                    if (pkg == null || pkg.isEmpty()) {
                        core.openDshAuto();
                    } else {
                        core.openDsh(pkg);
                    }
                }
            });
        }

        @JavascriptInterface
        public void clearCreds() {
            runOnUiThread(new Runnable() {

                @Override
                public void run() {
                    new AlertDialog.Builder(MainActivity.this)
                            .setTitle("清空本机凭证？")
                            .setMessage("清掉之后要重新登录一次。DSH Go 里已经导入的那份不受影响。\n"
                                    + "设备标识会保留 —— 它属于这台手机，不属于账号。")
                            .setNegativeButton("算了", null)
                            .setPositiveButton("清空", new DialogInterface.OnClickListener() {

                                @Override
                                public void onClick(DialogInterface d, int w) {
                                    core.clearCreds();
                                }
                            })
                            .show();
                }
            });
        }

        // ==================== 设备指纹 ====================

        // ==================== 外观 ====================

        /**
         * 网页问一句"系统现在是深色吗"。
         *
         * 必须由 Java 答：WebView 的 prefers-color-scheme 跟的是 App 主题，
         * 而 App 主题被我们锁成浅色，问它永远是浅色。
         */
        @JavascriptInterface
        public String systemTheme() {
            return isSystemDark() ? "dark" : "light";
        }

        /**
         * 网页定了最终是深还是浅（可能是"跟随系统"，也可能是用户手选的固定档），
         * 让两条栏的图标颜色和窗口底色跟着翻。
         */
        @JavascriptInterface
        public void setDark(final boolean dark) {
            runOnUiThread(new Runnable() {

                @Override
                public void run() {
                    applySystemBars(dark);
                }
            });
        }

        /** 网页上填好了按「存下」——传的是 36 位 hex */
        @JavascriptInterface
        public void setQimei(final String value) {
            runOnUiThread(new Runnable() {

                @Override
                public void run() {
                    core.acceptQimei(value);
                }
            });
        }

        /** 从剪贴板里取一枚 */
        @JavascriptInterface
        public void pasteQimei() {
            runOnUiThread(new Runnable() {

                @Override
                public void run() {
                    core.pasteQimei();
                }
            });
        }

        /** 让 App 自己去登录页的 Cookie 里找一枚 */
        @JavascriptInterface
        public void autoQimei() {
            runOnUiThread(new Runnable() {

                @Override
                public void run() {
                    core.autoFindQimei();
                }
            });
        }

        @JavascriptInterface
        public void clearQimei() {
            runOnUiThread(new Runnable() {

                @Override
                public void run() {
                    core.clearQimei();
                }
            });
        }
    }

    // ==================== 生命周期 ====================

    @Override
    public void onBackPressed() {
        if (loginView != null && loginView.getVisibility() == View.VISIBLE) {
            if (loginView.canGoBack()) {
                loginView.goBack();
            } else {
                core.showHome();
            }
            return;
        }
        super.onBackPressed();
    }

    @Override
    protected void onDestroy() {
        try {
            if (loginView != null) {
                loginView.loadUrl("about:blank");
                loginView.destroy();
            }
            if (viewHost != null) {
                viewHost.loadUrl("about:blank");
                viewHost.destroy();
            }
        } catch (Throwable ignored) {
        }
        super.onDestroy();
    }
}
