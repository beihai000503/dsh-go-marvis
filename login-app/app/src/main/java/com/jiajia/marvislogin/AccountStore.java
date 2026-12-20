package com.jiajia.marvislogin;

import android.content.Context;
import android.content.SharedPreferences;

import java.security.SecureRandom;
import java.util.Locale;

/**
 * 账号存储 —— 这台手机上记着的账号。
 *
 * 一个账号要有这些才够用：
 * ```
 *   openid        用户唯一标识（Marvis 只认这个，不是 QQ 号）
 *   access_token  访问令牌，调接口全靠它
 *   refresh_token 续期用的
 *   expires_at    到什么时候失效（毫秒）
 *   login_type    1 = QQ，2 = 微信
 *   nickname      昵称，可能为空（拿不到就不编）
 *   guid          设备标识，换 token 时必须跟授权时是同一个
 *   saved_at      什么时候存进来的
 * ```
 *
 * ⚠ guid 必须**持久化**。它绑着这次授权：授权时用哪个 guid，换 token 就得用哪个。
 *   每次启动重新生成一个，就会撞 -107（参数过了但认证没过）。
 *   老版本（2026-11-14 11:27）每次启动 newGuid()，那是它的一个隐患。
 */
final class AccountStore {

    private static final String PREFS = "marvis-login";

    private static final String K_GUID = "guid";
    private static final String K_OPENID = "openid";
    private static final String K_ACCESS = "access_token";
    private static final String K_REFRESH = "refresh_token";
    private static final String K_EXPIRES = "expires_at";
    private static final String K_LOGIN_TYPE = "login_type";
    private static final String K_NICKNAME = "nickname";
    private static final String K_SAVED_AT = "saved_at";
    /** 用户指定优先打开的 DSH Go 包名；空 = 自动挑 */
    private static final String K_PREF_PKG = "preferred_dsh_pkg";
    /** 设备指纹 qimei36（36 hex，上游风控要的那个） */
    private static final String K_QIMEI = "qimei36";
    /** 这枚指纹哪来的：pasted（手填/粘贴）/ auto（从登录页 Cookie 里捡的）/ 空 = 没有 */
    private static final String K_QIMEI_SRC = "qimei36_src";
    /** 这枚指纹是什么时候收下的（毫秒） */
    private static final String K_QIMEI_AT = "qimei36_at";

    private final SharedPreferences sp;

    AccountStore(Context ctx) {
        this.sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    // ==================== 设备 guid ====================

    /**
     * 拿设备 guid，没有就生成一个存下来。
     *
     * 这个值一旦定了就**永远不变**，换账号也不换 —— 它代表"这台设备"。
     */
    String guid() {
        String g = sp.getString(K_GUID, "");
        if (g == null || g.isEmpty()) {
            g = newGuid();
            sp.edit().putString(K_GUID, g).apply();
        }
        return g;
    }

    // ==================== 账号 ====================

    /** 有没有存过能用的 token */
    boolean hasAccount() {
        return !isEmpty(sp.getString(K_ACCESS, "")) && !isEmpty(sp.getString(K_OPENID, ""));
    }

    String openid() {
        return nz(sp.getString(K_OPENID, ""));
    }

    String accessToken() {
        return nz(sp.getString(K_ACCESS, ""));
    }

    String refreshToken() {
        return nz(sp.getString(K_REFRESH, ""));
    }

    String nickname() {
        return nz(sp.getString(K_NICKNAME, ""));
    }

    /** `1` / `2`（上游的写法） */
    String loginTypeRaw() {
        String v = nz(sp.getString(K_LOGIN_TYPE, ""));
        return v.isEmpty() ? "1" : v;
    }

    /** `QC` / `WX`（我们内部用） */
    String loginTypeName() {
        return "2".equals(loginTypeRaw()) ? "WX" : "QC";
    }

    long expiresAt() {
        return parseLong(nz(sp.getString(K_EXPIRES, "")));
    }

    long savedAt() {
        return parseLong(nz(sp.getString(K_SAVED_AT, "")));
    }

    /**
     * 过期了没有。
     *
     * 注意：过期不代表一定不能用 —— 服务端说了算。但过期了应该先提醒重登，
     * 别让人对着一个"看起来正常"的界面纳闷。
     */
    boolean isExpired() {
        long exp = expiresAt();
        return exp > 0 && System.currentTimeMillis() >= exp;
    }

    /** 存一个账号。openid + token 是必须的，其余能给就给。 */
    void save(String openid, String accessToken, String refreshToken,
              long expiresAt, String loginType, String nickname) {
        SharedPreferences.Editor e = sp.edit()
                .putString(K_OPENID, nz(openid))
                .putString(K_ACCESS, nz(accessToken))
                .putString(K_REFRESH, nz(refreshToken))
                .putString(K_EXPIRES, String.valueOf(expiresAt))
                .putString(K_LOGIN_TYPE, "WX".equalsIgnoreCase(loginType) || "2".equals(loginType) ? "2" : "1")
                .putString(K_SAVED_AT, String.valueOf(System.currentTimeMillis()));
        // 昵称单独处理：拿不到就把旧值留着，别用空串把好名字冲掉
        if (!isEmpty(nickname)) {
            e.putString(K_NICKNAME, nickname);
        }
        e.apply();
    }

    /** 只改昵称（查到之后补写） */
    void saveNickname(String nickname) {
        if (isEmpty(nickname)) {
            return;
        }
        sp.edit().putString(K_NICKNAME, nickname).apply();
    }

    /** 清空账号。guid 留着 —— 它属于设备，不属于账号。 */
    void clear() {
        sp.edit()
                .remove(K_OPENID)
                .remove(K_ACCESS)
                .remove(K_REFRESH)
                .remove(K_EXPIRES)
                .remove(K_LOGIN_TYPE)
                .remove(K_NICKNAME)
                .remove(K_SAVED_AT)
                .apply();
    }

    // ==================== 设备指纹 qimei36 ====================

    /**
     * 上游风控要的那枚设备指纹。跟 guid 不是一回事：
     *
     *   guid     —— 我们注册 OAuth 时用的设备号，token 绑它
     *   qimei36  —— 腾讯 Beacon 发的设备号，请求头 `Ual-Access-MarvisExt.qimei36`
     *
     * 上游认「Beacon 真的发过的值」，随手编 36 个 hex 会被 4100404 拦下。
     * 所以这里**只存收到的，不自己造**。空串 = 没收过。
     */
    String qimei36() {
        return nz(sp.getString(K_QIMEI, ""));
    }

    /** pasted / auto / 空 */
    String qimeiSource() {
        return nz(sp.getString(K_QIMEI_SRC, ""));
    }

    long qimeiAt() {
        return parseLong(nz(sp.getString(K_QIMEI_AT, "")));
    }

    /** 这枚指纹是不是 36 位小写 hex（收的时候已经验过一遍，这里再兜一下） */
    static boolean looksLikeQimei(String v) {
        return v != null && v.matches("^[0-9a-f]{36}$");
    }

    /**
     * 收下一枚指纹。
     *
     * @param value  36 hex（大小写都行，存小写）
     * @param source pasted / auto
     * @return 收下的值；格式不对返回 null，什么都不写
     */
    String setQimei36(String value, String source) {
        if (value == null) {
            return null;
        }
        String v = value.trim().toLowerCase(Locale.US);
        if (!looksLikeQimei(v)) {
            return null;
        }
        sp.edit()
                .putString(K_QIMEI, v)
                .putString(K_QIMEI_SRC, isEmpty(source) ? "pasted" : source)
                .putString(K_QIMEI_AT, String.valueOf(System.currentTimeMillis()))
                .apply();
        return v;
    }

    /** 扔回「没有」 —— 换回去用 DSH Go 包里自带那份 */
    void clearQimei36() {
        sp.edit().remove(K_QIMEI).remove(K_QIMEI_SRC).remove(K_QIMEI_AT).apply();
    }

    // ==================== 默认打开哪个 DSH Go ====================

    /**
     * 用户上次指定过要开哪个版本的 DSH Go。
     *
     * 空串表示没指定 —— 那就按「共存版优先、其次原版」自动挑。
     * 指定归指定，真打开前还会再查一次装没装，卸了就自动回退，不会卡住。
     */
    String preferredPkg() {
        return nz(sp.getString(K_PREF_PKG, ""));
    }

    void setPreferredPkg(String pkg) {
        sp.edit().putString(K_PREF_PKG, nz(pkg)).apply();
    }

    /** 回到自动挑选 */
    void clearPreferredPkg() {
        sp.edit().remove(K_PREF_PKG).apply();
    }

    // ==================== 小工具 ====================

    private static boolean isEmpty(String s) {
        return s == null || s.isEmpty();
    }

    private static String nz(String s) {
        return s == null ? "" : s;
    }

    private static long parseLong(String s) {
        if (s == null || s.isEmpty()) {
            return 0L;
        }
        try {
            return Long.parseLong(s.trim());
        } catch (NumberFormatException e) {
            return 0L;
        }
    }

    static String newGuid() {
        byte[] b = new byte[16];
        new SecureRandom().nextBytes(b);
        StringBuilder sb = new StringBuilder(32);
        for (byte x : b) {
            sb.append(String.format(Locale.US, "%02x", x & 0xff));
        }
        return sb.toString();
    }
}
