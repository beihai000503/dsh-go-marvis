import java.util.Locale;

// 纯逻辑自测：把 MainActivity 里的 queryParam / decode / buildJson / esc / newGuid 抄过来跑一遍
public class LogicTest {

    static String queryParam(String url, String key) {
        if (url == null) return null;
        int q = url.indexOf('?');
        String query = q >= 0 ? url.substring(q + 1) : url;
        int hash = query.indexOf('#');
        if (hash >= 0) query = query.substring(0, hash);
        String[] parts = query.split("&");
        for (String p : parts) {
            int eq = p.indexOf('=');
            String k = eq >= 0 ? p.substring(0, eq) : p;
            String v = eq >= 0 ? p.substring(eq + 1) : "";
            if (key.equals(k)) return decode(v);
        }
        return null;
    }

    static String decode(String v) {
        try {
            return java.net.URLDecoder.decode(v, "UTF-8");
        } catch (Throwable t) {
            return v;
        }
    }

    static String esc(String s) {
        if (s == null) return "";
        StringBuilder sb = new StringBuilder(s.length() + 8);
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    if (c < 0x20) sb.append(String.format(Locale.US, "\\u%04x", (int) c));
                    else sb.append(c);
            }
        }
        return sb.toString();
    }

    static String buildJson(String type, String code, String st, String guid) {
        return "{\"kind\":\"marvis-login\""
                + ",\"login_type\":\"" + esc(type) + "\""
                + ",\"code\":\"" + esc(code) + "\""
                + ",\"state\":\"" + esc(st) + "\""
                + ",\"guid\":\"" + esc(guid) + "\"}";
    }

    static String newGuid() {
        byte[] b = new byte[16];
        new java.security.SecureRandom().nextBytes(b);
        StringBuilder sb = new StringBuilder(32);
        for (byte x : b) sb.append(String.format(Locale.US, "%02x", x & 0xff));
        return sb.toString();
    }

    static void check(String name, boolean ok, String detail) {
        System.out.println((ok ? "PASS  " : "FAIL  ") + name + "   " + detail);
    }

    public static void main(String[] a) {
        String guid = newGuid();
        check("guid len=32", guid.length() == 32, guid);
        check("guid lowercase hex", guid.matches("[0-9a-f]{32}"), guid);

        String qqState = String.valueOf(Math.random() * 100);
        check("qq state is decimal-form string", qqState.matches("\\d+\\.\\d+"), qqState);

        // 授权地址原样拼出来
        String redirect = "https%3A%2F%2Fyybadaccess.3g.qq.com%2Fmarvis_client_login%2Fmarvis_oauth%3Flogin_type%3DQC";
        String auth = "https://graph.qq.com/oauth2.0/authorize?which=Login&display=pc&response_type=code"
                + "&client_id=1903794758&redirect_uri=" + redirect + "&state=" + qqState;
        check("authorize contains redirect_uri untouched", auth.contains(redirect), "");
        check("authorize response_type=code but no code= param",
                auth.contains("response_type=code") && !auth.contains("code="), "");

        // 真实回调形态
        String cb = "https://yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth?login_type=QC&code=A1B2C3D4E5&state=" + qqState;
        String lower = cb.toLowerCase(Locale.US);
        boolean hit = (lower.contains("marvis_oauth") || lower.contains("marvis_client_login")) && lower.contains("code=");
        check("callback detected", hit, cb);
        check("code parsed", "A1B2C3D4E5".equals(queryParam(cb, "code")), queryParam(cb, "code"));
        check("state parsed == original", qqState.equals(queryParam(cb, "state")), queryParam(cb, "state"));
        check("login_type parsed", "QC".equals(queryParam(cb, "login_type")), queryParam(cb, "login_type"));

        // 微信式：参数顺序不同 + code 里有 %2F 之类编码
        String cb2 = "https://yybadaccess.3g.qq.com/marvis_client_login/marvis_oauth?code=ab%2Fcd&state=" + guid + "&login_type=WX#frag";
        check("wx code decoded", "ab/cd".equals(queryParam(cb2, "code")), queryParam(cb2, "code"));
        check("fragment stripped", guid.equals(queryParam(cb2, "state")), queryParam(cb2, "state"));

        String json = buildJson("QC", "A1B2C3D4E5", qqState, guid);
        System.out.println("JSON  " + json);
        check("json keys exact",
                json.startsWith("{\"kind\":\"marvis-login\",\"login_type\":\"QC\",\"code\":\"A1B2C3D4E5\",\"state\":\"")
                        && json.endsWith("\",\"guid\":\"" + guid + "\"}"), "");

        // 微信 state 用 guid
        String wxRedirect = "https%3A%2F%2Fyybadaccess.3g.qq.com%2Fmarvis_client_login%2Fmarvis_oauth%3Flogin_type%3DWX";
        String wx = "https://open.weixin.qq.com/connect/qrconnect?appid=wxb650708317d56f88&redirect_uri="
                + wxRedirect + "&response_type=code&scope=snsapi_login&state=" + guid;
        check("wx url built", wx.contains("appid=wxb650708317d56f88") && wx.endsWith("&state=" + guid), "");
    }
}
