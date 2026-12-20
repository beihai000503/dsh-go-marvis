package com.jiajia.marvislogin;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.os.Bundle;
import android.view.View;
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

    /** 网页加载完了没有 */
    private volatile boolean uiReady = false;
    /** 网页没就绪时先攒着要执行的 JS */
    private final StringBuilder pendingJs = new StringBuilder();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        FrameLayout root = new FrameLayout(this);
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
