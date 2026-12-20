package com.jiajia.marvislogin;

import android.text.TextUtils;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * 腾讯的鱼（Marvis）上游接口。
 *
 * 这个类只干一件事：把跟服务端说话的细节收在一处，让界面层拿到的是**结果或一句人话的错误**。
 *
 * ## 两套鉴权，不能混
 *
 * ```
 * /v1/chat/completions  模型网关  → 只认 openid / access_token / guid / login_type
 * /v3/*                 业务接口  → 要 md5(query + timestamp + accessKey + nonce) 签名
 * ```
 *
 * 把签名头加到模型网关会让 403 变成 401（实测），所以这里分开写。
 *
 * ## 额度接口的形状（2026-11 实测）
 *
 * ```
 * POST /v3/marvis_get_wallet   body 固定 "{}"
 * 返回：{ "code": 0, "data": { total_tokens, used_tokens, frozen_tokens, avail_tokens, ... } }
 * ```
 *
 * ⚠ 数字全在 `data` 里。早先的 Java 版直接从顶层读 `avail_tokens`，永远读不到，
 * 于是界面上一直是「还没查到」—— 这就是那个 bug 的根。
 *
 * ## 授权码换登录态
 *
 * ```
 * GET /marvis_client_login/marvis_oauth?login_type=QC&code=...&state=...
 * 成功 = 302 + Set-Cookie（不是 JSON）
 * ```
 *
 * 必须 `setInstanceFollowRedirects(false)`，跟过去就把登录态丢了。
 * 必须带 `Ual-Access-Guid`，不带一律 -109。
 *
 * ⚠⚠ **失败也返回 HTTP 200**（2026-11-17 实测）：
 * ```
 *   假 code + 带 guid   → 200 {"code":-107,"msg":"RC_NO_AUTH_ERR"}
 *   假 code + 不带 guid → 200 {"code":-109,"msg":"RC_PARAMS_INVALID"}
 *   空 code  + 带 guid  → 200 {"code":-109,"msg":"RC_PARAMS_INVALID"}
 * ```
 * 所以判成功只能看 body 里的 `code` 和有没有 token，不能看 HTTP 状态码。
 */
final class MarvisApi {

    static final String BASE = "https://yybadaccess.3g.qq.com";
    static final String ACCESS_KEY = "fpzkeTlcGLVP37qiOWd29MyaOqaJYxMi";
    static final String BUSINESS_ID = "marvis_client";

    /** 业务接口的浏览器 UA（跟桌面插件一致） */
    static final String BROWSER_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
                    + "Marvis/1.60.3300.408 Chrome/152.0.7977.130 Electron/44.7.0 Safari/537.36";

    /** 登录页用的桌面 UA —— 换手机 UA 会被 `wtloginmqq://` 拽走，WebView 白屏 */
    static final String LOGIN_UA =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) "
                    + "Chrome/131.0.0.0 Safari/537.36";

    private static final int CONNECT_TIMEOUT = 12000;
    private static final int READ_TIMEOUT = 15000;

    private MarvisApi() {
    }

    /** 上游失败。message 已经写成能直接给人看的一句话。 */
    static class ApiException extends Exception {
        final int httpStatus;
        final int bizCode;

        ApiException(String message, int httpStatus, int bizCode) {
            super(message);
            this.httpStatus = httpStatus;
            this.bizCode = bizCode;
        }
    }

    /** 钱包 */
    static final class Wallet {
        long total;
        long used;
        long avail;
        long frozen;

        long percent() {
            if (total <= 0) {
                return 0;
            }
            long p = Math.round(avail * 100.0 / total);
            return Math.max(0, Math.min(100, p));
        }
    }

    /** 账号资料 */
    static final class Profile {
        String nickname;
        String avatar;
    }

    // ==================== 额度 ====================

    /**
     * 查钱包。
     *
     * 和桌面插件 `fetchMarvisWallet()` 同一套：签名 POST，body 固定 `{}`，
     * 数字全在 `data` 里。
     */
    static Wallet fetchWallet(String openid, String accessToken, String guid, String loginType) throws ApiException {
        String body = "{}";
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(BASE + "/v3/marvis_get_wallet").openConnection();
            c.setConnectTimeout(CONNECT_TIMEOUT);
            c.setReadTimeout(READ_TIMEOUT);
            c.setRequestMethod("POST");
            c.setDoOutput(true);
            c.setInstanceFollowRedirects(false);
            for (Map.Entry<String, String> e : businessHeaders(body, openid, accessToken, guid, loginType).entrySet()) {
                c.setRequestProperty(e.getKey(), e.getValue());
            }
            OutputStream os = c.getOutputStream();
            try {
                os.write(body.getBytes(StandardCharsets.UTF_8));
            } finally {
                os.close();
            }

            int status = c.getResponseCode();
            String text = readBody(status >= 400 ? c.getErrorStream() : c.getInputStream());

            JSONObject json = parseObject(text);
            int biz = json == null ? 0 : json.optInt("code", 0);

            if (status < 200 || status >= 300) {
                throw new ApiException(explain(status, biz, text), status, biz);
            }
            if (json == null) {
                throw new ApiException("服务器回的东西看不懂。稍后再点「查一下」", status, 0);
            }
            if (biz != 0) {
                throw new ApiException(explainBiz(biz, text), status, biz);
            }

            JSONObject data = json.optJSONObject("data");
            if (data == null) {
                throw new ApiException("服务器没给数据。稍后再点「查一下」", status, 0);
            }

            // ⚠ 上游把数字给成**字符串**（"7959655"），不是整数 —— 实测 2026-11-16。
            //   用 toLong 两种形态都吃，别赌 optLong 的行为。
            Wallet w = new Wallet();
            w.total = toLong(data.opt("total_tokens"));
            w.used = toLong(data.opt("used_tokens"));
            w.avail = data.has("avail_tokens")
                    ? toLong(data.opt("avail_tokens"))
                    : Math.max(0L, w.total - w.used);
            w.frozen = toLong(data.opt("frozen_tokens"));
            return w;
        } catch (ApiException e) {
            throw e;
        } catch (Throwable t) {
            throw new ApiException("查不到，可能没网：" + simpleError(t), 0, 0);
        } finally {
            if (c != null) {
                c.disconnect();
            }
        }
    }

    // ==================== 昵称 / 头像 ====================

    /**
     * 查昵称。
     *
     * ⚠ 实测结论（2026-11-06）：
     *   · GET + Ual-Access-* 头 → WAF 403
     *   · **签名 POST**，body 带 userInfo，且**不带** Access-Token → 200 {"ret":0,"nick_name":"..."}
     *   · 带了 Access-Token 反而 500
     *
     * 拿不到就返回 null，绝不编账号名。QQ 号本身是拿不到的，上游只有 openid。
     */
    static Profile fetchProfile(String openid, String accessToken, String refreshToken,
                                String guid, String loginType) {
        String body;
        try {
            JSONObject userInfo = new JSONObject();
            userInfo.put("openId", openid);
            userInfo.put("accessToken", accessToken);
            userInfo.put("refreshToken", refreshToken == null ? "" : refreshToken);
            userInfo.put("loginType", rawLoginType(loginType));
            userInfo.put("guid", guid);
            JSONObject root = new JSONObject();
            root.put("userInfo", userInfo);
            body = root.toString();
        } catch (Throwable t) {
            return null;
        }

        HttpURLConnection c = null;
        try {
            String ts = String.valueOf(System.currentTimeMillis());
            String nonce = newNonce();
            c = (HttpURLConnection) new URL(BASE + "/marvis_client/marvis_get_user_info").openConnection();
            c.setConnectTimeout(CONNECT_TIMEOUT);
            c.setReadTimeout(READ_TIMEOUT);
            c.setRequestMethod("POST");
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            c.setRequestProperty("Accept", "application/json");
            c.setRequestProperty("Ual-Access-Businessid", BUSINESS_ID);
            c.setRequestProperty("Ual-Access-Timestamp", ts);
            c.setRequestProperty("Ual-Access-Nonce", nonce);
            c.setRequestProperty("Ual-Access-Signature", md5(body + ts + ACCESS_KEY + nonce));
            // ⚠ 故意不带 Access-Token：带了 500
            OutputStream os = c.getOutputStream();
            try {
                os.write(body.getBytes(StandardCharsets.UTF_8));
            } finally {
                os.close();
            }

            int status = c.getResponseCode();
            if (status < 200 || status >= 300) {
                return null;
            }
            JSONObject json = parseObject(readBody(c.getInputStream()));
            if (json == null || json.optInt("ret", -1) != 0) {
                return null;
            }
            String nick = safeDecode(json.optString("nick_name", "")).trim();
            if (nick.isEmpty()) {
                return null;
            }
            Profile p = new Profile();
            p.nickname = nick;
            String avatar = json.optString("head_img_url", "");
            p.avatar = avatar.isEmpty() ? "" : safeDecode(avatar);
            return p;
        } catch (Throwable t) {
            return null;
        } finally {
            if (c != null) {
                c.disconnect();
            }
        }
    }

    // ==================== 授权码换登录态 ====================

    /**
     * 用 code 换登录态。
     *
     * 成功形态是 **302 + Set-Cookie**，所以必须关掉自动跟随；跟过去只剩一个落地页，
     * 登录态就没了。
     *
     * @return 拿到的键值对（openid / accesstoken / refreshtoken / nickname / ...），失败抛异常
     */
    static Map<String, String> exchangeCode(String code, String loginType, String guid, String state)
            throws ApiException {
        if (TextUtils.isEmpty(code)) {
            throw new ApiException("没拿到登录用的码，重登一次吧", 0, 0);
        }
        if (TextUtils.isEmpty(guid)) {
            throw new ApiException("手机编号丢了，重开一次 App 再登录", 0, -109);
        }

        StringBuilder url = new StringBuilder(BASE + "/marvis_client_login/marvis_oauth");
        try {
            // ⚠ query 里只能有 login_type / code / state，多一个参数就 -109
            url.append("?login_type=").append(URLEncoder.encode(loginType, "UTF-8"));
            url.append("&code=").append(URLEncoder.encode(code, "UTF-8"));
            if (!TextUtils.isEmpty(state)) {
                url.append("&state=").append(URLEncoder.encode(state, "UTF-8"));
            }
        } catch (Throwable t) {
            throw new ApiException("拼授权地址失败：" + simpleError(t), 0, 0);
        }

        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(url.toString()).openConnection();
            c.setInstanceFollowRedirects(false);
            c.setConnectTimeout(CONNECT_TIMEOUT);
            c.setReadTimeout(READ_TIMEOUT);
            c.setRequestMethod("GET");
            c.setRequestProperty("Accept", "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8");
            c.setRequestProperty("User-Agent", BROWSER_UA);
            // ⚠ 只有这一个 Ual- 头，它不是签名；加别的签名头会被 WAF 400
            c.setRequestProperty("Ual-Access-Guid", guid);

            int status = c.getResponseCode();
            Map<String, String> jar = new HashMap<>();
            Map<String, List<String>> headers = c.getHeaderFields();
            if (headers != null) {
                for (Map.Entry<String, List<String>> e : headers.entrySet()) {
                    String k = e.getKey();
                    if (k == null || !k.equalsIgnoreCase("Set-Cookie") || e.getValue() == null) {
                        continue;
                    }
                    for (String line : e.getValue()) {
                        addSetCookie(jar, line);
                    }
                }
            }

            // ① 成功形态：302 + Set-Cookie
            if (!jar.isEmpty() && !TextUtils.isEmpty(jar.get("openid"))
                    && !TextUtils.isEmpty(jar.get("accesstoken"))) {
                return jar;
            }

            // ② 3xx 却没给 Cookie
            if (status >= 300 && status < 400) {
                String to = c.getHeaderField("Location");
                throw new ApiException("登录没成功（服务器跳转了但没给登录信息）"
                        + (TextUtils.isEmpty(to) ? "" : "（跳到 " + head(to, 60) + "）")
                        + "。多半是这个码已经用过了，重登一次。", status, 0);
            }

            // ③ 兼容形态：200 + JSON
            String text = readBody(status >= 400 ? c.getErrorStream() : c.getInputStream());
            JSONObject json = parseObject(text);
            if (json != null) {
                JSONObject info = json.optJSONObject("user_info");
                if (info == null) {
                    info = json.optJSONObject("data");
                }
                if (info == null) {
                    info = json;
                }
                String token = firstNonEmpty(info.optString("access_token", ""),
                        info.optString("accessToken", ""), json.optString("access_token", ""));
                String openid = firstNonEmpty(info.optString("openid", ""),
                        info.optString("openId", ""), info.optString("open_id", ""));
                int biz = json.optInt("code", 0);
                if (!TextUtils.isEmpty(token) && !TextUtils.isEmpty(openid) && biz == 0) {
                    jar.put("openid", openid);
                    jar.put("accesstoken", token);
                    jar.put("refreshtoken", firstNonEmpty(info.optString("refresh_token", ""),
                            info.optString("refreshToken", "")));
                    String nick = info.optString("nick_name", info.optString("nickname", ""));
                    if (!nick.isEmpty()) {
                        jar.put("nickname", nick);
                    }
                    return jar;
                }
                // ⚠ 上游失败也回 HTTP 200，只在 body 里给 code：
                //    {"code":-107,"msg":"RC_NO_AUTH_ERR","user_info":null}
                //    {"code":-109,"msg":"RC_PARAMS_INVALID","user_info":null}
                //   所以这里必须按 biz 报，不能拿 200 当成功
                if (biz != 0) {
                    throw new ApiException(explainBiz(biz, text), status, biz);
                }
                throw new ApiException("登录没成功（服务器没给登录信息）。重登一次吧", status, 0);
            }

            throw new ApiException("登录没成功（服务器回的东西看不懂）。重登一次吧", status, 0);
        } catch (ApiException e) {
            throw e;
        } catch (Throwable t) {
            throw new ApiException("登录时网络出错：" + simpleError(t), 0, 0);
        } finally {
            if (c != null) {
                c.disconnect();
            }
        }
    }

    // ==================== 请求头 ====================

    /**
     * 生成 nonce。
     *
     * ⚠⚠ 这里踩过一个坑，别再写回去：
     * ```
     *   String.valueOf(1000 + Math.floor(Math.random() * 9000))   // 错！
     * ```
     * `Math.floor()` 返回 **double**，`1000 + double` 还是 double，
     * `String.valueOf(double)` 产出的是 `"1495.0"` 而不是 `"1495"`。
     *
     * 服务端要求 nonce 是**纯整数**：`"1234"` 是 200，`"1495.0"` 直接 **403**（实测 2026-11-17）。
     * 桌面插件用 JS，`Math.floor()` 返回整数，`String(1495)` 就是 `"1495"`，
     * 所以同一个算法在 JS 里没事、搬到 Java 里就全盘 403 ——
     * 表现就是「电脑上查得到额度，手机上一直 403」。
     *
     * @return 1000..9999 的纯整数字符串
     */
    static String newNonce() {
        return String.valueOf(1000 + (int) (Math.random() * 9000));
    }

    /** `/v3/*` 业务接口的签名头 */
    static Map<String, String> businessHeaders(String query, String openid, String accessToken,
                                               String guid, String loginType) {
        String ts = String.valueOf(System.currentTimeMillis());
        String nonce = newNonce();
        Map<String, String> h = new HashMap<>();
        h.put("Accept", "*/*");
        h.put("Content-Type", "application/json; charset=utf-8");
        h.put("User-Agent", BROWSER_UA);
        h.put("Ual-Access-Businessid", BUSINESS_ID);
        h.put("Ual-Access-Timestamp", ts);
        h.put("Ual-Access-Nonce", nonce);
        h.put("Ual-Access-Signature", md5(query + ts + ACCESS_KEY + nonce));
        h.put("Ual-Access-Guid", guid == null ? "" : guid);
        h.put("Ual-Access-Access-Token", accessToken == null ? "" : accessToken);
        h.put("Ual-Access-Login-Type", "2".equals(loginType) || "WX".equalsIgnoreCase(loginType) ? "2" : "1");
        h.put("Ual-Access-Openid", openid == null ? "" : openid);
        return h;
    }

    // ==================== 错误说明 ====================

    /**
     * 把上游的错误码翻译成一句能看懂的话。
     *
     * 码表来自桌面插件的实测记录，别自己编：
     *   -109  参数检查没过（最常见是缺 guid）
     *   -107  参数过了、认证没过（code 无效/过期/被用过）
     */
    static String explainBiz(int biz, String raw) {
        switch (biz) {
            case 0:
                return "服务器说成功了，但没给数据。等一下再点「查一下」试试";
            case -109:
                return "登录信息不完整（少了个必要的东西）。退出重登一次就好";
            case -107:
                return "这个登录已经无效了（可能是时间到了，或者用过了）。重登一次就好，"
                        + "不是账号的问题";
            case 4100403:
                return "登录时间到了。回 DSH Go 重新弄一次";
            case 4100406:
                return "服务器不认这次请求，等一会儿再试";
            case 4130001:
                return "模型名字对不上，不是你这边的问题";
            default:
                return "服务器回了个看不懂的错（编号 " + biz + "）。等一下再试，"
                        + "一直这样就告诉给做这个 App 的人";
        }
    }

    static String explain(int httpStatus, int biz, String raw) {
        if (biz != 0) {
            return explainBiz(biz, raw);
        }
        switch (httpStatus) {
            case 401:
                return "登录时间到了，得重新登一次";
            case 403:
                return "服务器这会儿不让查，稍等一下再点「查一下」。先别连着点";
            case 429:
                return "点太快了，歇几分钟再试";
            case 500:
            case 502:
            case 503:
            case 504:
                return "那边服务器出问题了，不怪你。过一会儿再试";
            default:
                return "没连上（错误码 " + httpStatus + "）。检查一下网，过会儿再试";
        }
    }

    // ==================== 小工具 ====================

    static String rawLoginType(String v) {
        String s = v == null ? "" : v.toUpperCase(Locale.US);
        if (s.equals("2") || s.equals("WX")) {
            return "WX";
        }
        return "QC";
    }

    /** `1`/`QC` → QQ；`2`/`WX` → 微信 */
    static String platformName(String loginType) {
        String s = loginType == null ? "" : loginType.toUpperCase(Locale.US);
        return (s.equals("2") || s.equals("WX")) ? "微信" : "QQ";
    }

    private static void addSetCookie(Map<String, String> jar, String line) {
        if (line == null) {
            return;
        }
        int semi = line.indexOf(';');
        String head = semi >= 0 ? line.substring(0, semi) : line;
        int eq = head.indexOf('=');
        if (eq <= 0) {
            return;
        }
        String k = head.substring(0, eq).trim().toLowerCase(Locale.US);
        String v = head.substring(eq + 1).trim();
        if (!k.isEmpty()) {
            jar.put(k, v);
        }
    }

    static JSONObject parseObject(String text) {
        if (text == null) {
            return null;
        }
        String s = text.trim();
        if (!s.startsWith("{")) {
            return null;
        }
        try {
            return new JSONObject(s);
        } catch (Throwable t) {
            return null;
        }
    }

    static String readBody(InputStream in) {
        if (in == null) {
            return "";
        }
        try {
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) {
                bos.write(buf, 0, n);
            }
            return new String(bos.toByteArray(), StandardCharsets.UTF_8);
        } catch (Throwable t) {
            return "";
        } finally {
            try {
                in.close();
            } catch (Throwable ignored) {
            }
        }
    }

    static String md5(String s) {
        try {
            MessageDigest md = MessageDigest.getInstance("MD5");
            byte[] d = md.digest(s.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder(32);
            for (byte b : d) {
                sb.append(String.format(Locale.US, "%02x", b & 0xff));
            }
            return sb.toString();
        } catch (Throwable t) {
            return "";
        }
    }

    static String safeDecode(String s) {
        try {
            return java.net.URLDecoder.decode(s, "UTF-8");
        } catch (Throwable t) {
            return s == null ? "" : s;
        }
    }

    static String head(String s, int n) {
        if (s == null) {
            return "";
        }
        String t = s.replace('\n', ' ').replace('\r', ' ').trim();
        return t.length() <= n ? t : t.substring(0, n) + "…";
    }

    static String firstNonEmpty(String... vals) {
        for (String v : vals) {
            if (!TextUtils.isEmpty(v)) {
                return v;
            }
        }
        return "";
    }

    /**
     * 数字解析：上游有时给字符串（`"7959655"`），有时给整数。
     * 两种都吃，拿不准就当 0 —— 这是额度显示的核心，不能返回垃圾值。
     */
    static long toLong(Object v) {
        if (v == null) {
            return 0L;
        }
        if (v instanceof Number) {
            return ((Number) v).longValue();
        }
        String s = String.valueOf(v).trim();
        if (s.isEmpty()) {
            return 0L;
        }
        try {
            return Long.parseLong(s);
        } catch (NumberFormatException e) {
            try {
                return (long) Double.parseDouble(s);
            } catch (NumberFormatException e2) {
                return 0L;
            }
        }
    }

    /**
     * 把异常翻成一句人话。
     *
     * `java.lang.NullPointerException: Can't toast on a thread that has not called
     * Looper.prepare()` 这种原文贴在界面上，用户只会一脸问号 —— 所以这里翻掉。
     */
    static String simpleError(Throwable t) {
        if (t == null) {
            return "出了点问题，再试一次";
        }
        String msg = t.getMessage();
        String name = t.getClass().getSimpleName();
        if (msg == null || msg.trim().isEmpty()) {
            return "出了点问题，再试一次";
        }
        String low = msg.toLowerCase(Locale.US);
        if (low.contains("timeout") || low.contains("timed out")) {
            return "等太久了（网络太慢），检查一下网再试";
        }
        if (low.contains("unable to resolve host") || low.contains("unknownhost")) {
            return "连不上（网络有问题），检查一下网";
        }
        if (low.contains("network is unreachable") || low.contains("not connected")) {
            return "现在没网";
        }
        if (low.contains("looper")) {
            return "App 内部出了点小问题（不怪你）";
        }
        return "出了点问题：" + head(msg, 100);
    }
}
