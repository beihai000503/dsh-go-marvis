/* 鱼登录 · 界面逻辑
 *
 * 这一层只做两件事：把 Java 那边给的状态画出来，把点击转给 Java。
 * 所有网络、凭证、剪贴板都在 Java 里，网页不碰 token —— 只在内存里过一下昵称和额度数字。
 *
 * 与 Java 的约定：
 *   页面调 window.FishNative.xxx(...)          → 交给 Java
 *   Java 调 window.FishUI.xxx(...)             → 更新界面
 */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };

  function each(sel, fn) { Array.prototype.forEach.call(document.querySelectorAll(sel), fn); }

  /* ---------- 原生桥（没有它就当浏览器预览，不报错） ---------- */

  var N = (typeof window.FishNative !== 'undefined') ? window.FishNative : null;

  function call(name) {
    var args = Array.prototype.slice.call(arguments, 1);
    if (!N || typeof N[name] !== 'function') {
      // 浏览器里预览时，给个假反馈，方便调样式
      toast('预览模式：' + name + '(' + args.join(', ') + ')');
      return;
    }
    try { N[name].apply(N, args); }
    catch (e) { toast('调用出错：' + e); }
  }

  /* ---------- 外观（跟随系统 / 浅色 / 深色） ---------- */

  var THEME_KEY = 'fish.theme';
  var THEME_MODES = ['system', 'light', 'dark'];

  var themeState = {
    mode: 'system',      // 用户选的：system / light / dark
    systemDark: false,   // 系统当前是不是深色
    resolved: 'light'    // 最终生效的那个
  };

  function storedTheme() {
    try {
      var v = window.localStorage.getItem(THEME_KEY);
      return THEME_MODES.indexOf(v) >= 0 ? v : 'system';
    } catch (e) {
      return 'system';
    }
  }

  function saveTheme(mode) {
    try { window.localStorage.setItem(THEME_KEY, mode); } catch (e) { /* 存不了就算了 */ }
  }

  /**
   * 问系统现在是不是深色。
   *
   * 不能只用 matchMedia：WebView 里 prefers-color-scheme 跟的是 **App 主题**，
   * 而 App 主题被 styles.xml 锁成了浅色，问它永远答浅色。所以先问 Java
   * （它读的是 Configuration.uiMode，那个才是跟系统的），浏览器预览时再退回 matchMedia。
   */
  function askSystemDark() {
    if (N && typeof N.systemTheme === 'function') {
      try { return String(N.systemTheme()) === 'dark'; } catch (e) { /* 往下退 */ }
    }
    try { return window.matchMedia('(prefers-color-scheme: dark)').matches; }
    catch (e) { return false; }
  }

  function renderThemeSeg() {
    each('#themeSeg .seg-btn', function (btn) {
      if (btn.getAttribute('data-mode') === themeState.mode) {
        btn.classList.add('is-on');
      } else {
        btn.classList.remove('is-on');
      }
    });
  }

  function applyTheme() {
    var dark = themeState.mode === 'dark'
            || (themeState.mode === 'system' && themeState.systemDark);
    themeState.resolved = dark ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', themeState.resolved);
    // 状态栏、导航栏的图标颜色要跟着翻：深底配黑图标就看不见了
    if (N) { call('setDark', dark); }
    renderThemeSeg();
  }

  function initTheme() {
    themeState.mode = storedTheme();
    themeState.systemDark = askSystemDark();
    applyTheme();

    var seg = $('themeSeg');
    if (!seg) { return; }
    seg.addEventListener('click', function (e) {
      var el = e.target;
      while (el && el !== seg && !el.getAttribute('data-mode')) {
        el = el.parentNode;
      }
      if (!el || el === seg) { return; }
      var mode = el.getAttribute('data-mode');
      if (THEME_MODES.indexOf(mode) < 0) { return; }
      themeState.mode = mode;
      saveTheme(mode);
      themeState.systemDark = askSystemDark();
      applyTheme();
    });
  }

  /* ---------- 下拉刷新 ---------- */

  /**
   * 手指往下拉、页面已经在最顶上时，露出顶上的转圈，够远了松手就刷新。
   *
   * 几个必须处理好的地方：
   *   - 只有页面滚到最顶（scrollY <= 0）才接管，不然滑不动页面了
   *   - 往上滑立刻放弃，哪怕之前已经拉了一点点
   *   - 拉到一半手指横着走（想点东西）也放弃，别抢了点击
   *   - 忙的时候不接受新手势，避免连点
   */
  var PTR = {
    /** 拉多少算够（松手就刷新） */
    threshold: 64,
    /** 最多能被拉这么远，再多就是橡皮筋 */
    maxPull: 104,
    /** 阻力：手指走 1 像素，条子走多少 */
    damp: 0.55,

    startY: 0,
    startX: 0,
    pull: 0,
    tracking: false,   // 这次触摸有没有可能是下拉
    active: false,     // 已经确认是下拉了，正在拉
    busy: false,       // 正在刷新
    /** 兜底定时器：Java 那边一直不回的话自己收转圈 */
    watchdog: null
  };

  function ptrEl() { return $('ptr'); }
  function ptrTextEl() { return $('ptrText'); }
  function pageEl() { return document.querySelector('.page'); }

  /** 把条子和页面挪到指定距离 */
  function ptrPlace(px) {
    var bar = ptrEl();
    var page = pageEl();
    if (bar) {
      // 条子实际高度 = 52 + 状态栏高度，硬写 52 会让它在收起时露出半截
      var barH = bar.offsetHeight || 52;
      bar.style.transform = 'translateY(' + (px - barH) + 'px)';
    }
    if (page) {
      page.style.transform = px > 0 ? 'translateY(' + px + 'px)' : '';
    }
  }

  function ptrReset() {
    var bar = ptrEl();
    var page = pageEl();
    if (bar) {
      bar.classList.remove('is-ready', 'is-busy');
      bar.style.transform = '';
    }
    if (page) {
      page.classList.remove('is-dragging');
      page.style.transform = '';
    }
    if (ptrTextEl()) { ptrTextEl().textContent = '下拉刷新'; }
    PTR.pull = 0;
    PTR.active = false;
    PTR.busy = false;
  }

  /** 拉到某个距离时该显示什么 */
  function ptrFeedback(px) {
    var bar = ptrEl();
    var txt = ptrTextEl();
    if (!bar || !txt) { return; }
    if (px >= PTR.threshold) {
      bar.classList.add('is-ready');
      txt.textContent = '松开手就刷新';
    } else {
      bar.classList.remove('is-ready');
      txt.textContent = px > 8 ? '再往下拉一点' : '下拉刷新';
    }
  }

  /** 松手：够远就刷新，不够就弹回去 */
  function ptrRelease() {
    var page = pageEl();

    if (PTR.pull >= PTR.threshold) {
      // 进入转圈状态，停在 threshold 那个位置别缩回去
      PTR.busy = true;
      if (page) { page.classList.remove('is-dragging'); }
      var bar = ptrEl();
      if (bar) {
        bar.classList.remove('is-ready');
        bar.classList.add('is-busy');
      }
      if (ptrTextEl()) { ptrTextEl().textContent = '正在刷新…'; }
      ptrPlace(Math.max(PTR.pull, 58));
      call('refreshAll');
      // 兜底：万一 Java 那边没回消息（崩了、卡住），6 秒后自己收掉，
      // 不然转圈会一直转下去，看起来像死机
      clearTimeout(PTR.watchdog);
      PTR.watchdog = setTimeout(function () {
        if (PTR.busy) {
          window.FishUI.onRefreshDone();
        }
      }, 6000);
      return;
    }

    // 没拉够，弹回去
    if (page) { page.classList.remove('is-dragging'); }
    ptrPlace(0);
    setTimeout(ptrReset, 260);
  }

  function ptrStart(e) {
    if (PTR.busy) { return; }
    if (e.touches && e.touches.length !== 1) { return; }
    // 只有页面在最顶上才有资格下拉
    var top = (window.scrollY || document.documentElement.scrollTop || 0) <= 0;
    if (!top) { return; }

    var t = e.touches ? e.touches[0] : e;
    PTR.startY = t.clientY;
    PTR.startX = t.clientX;
    PTR.pull = 0;
    PTR.tracking = true;
    PTR.active = false;
  }

  function ptrMove(e) {
    if (!PTR.tracking || PTR.busy) { return; }

    var t = e.touches ? e.touches[0] : e;
    var dy = t.clientY - PTR.startY;
    var dx = t.clientX - PTR.startX;

    // 还没确认方向：往上滑、或者横着滑，都不算下拉
    if (!PTR.active) {
      if (dy <= 0) {
        PTR.tracking = false;
        return;
      }
      if (Math.abs(dx) > Math.abs(dy)) {
        PTR.tracking = false;
        return;
      }
      // 竖着往下，且页面确实在顶上 —— 接管
      var top = (window.scrollY || document.documentElement.scrollTop || 0) <= 0;
      if (!top) {
        PTR.tracking = false;
        return;
      }
      PTR.active = true;
      var page = pageEl();
      if (page) { page.classList.add('is-dragging'); }
    }

    // 越往下拉越费劲，手感更像真的橡皮筋
    var damped = dy * PTR.damp;
    if (damped > PTR.maxPull) {
      damped = PTR.maxPull + (damped - PTR.maxPull) * 0.28;
    }
    PTR.pull = damped;
    ptrPlace(damped);
    ptrFeedback(damped);

    if (e.cancelable) { e.preventDefault(); }
  }

  function ptrEnd() {
    if (!PTR.tracking) { return; }
    var wasActive = PTR.active;
    PTR.tracking = false;
    if (!wasActive) { return; }
    ptrRelease();
  }

  // touch 和 mouse 都挂上：手机上用 touch，桌面预览能用鼠标拖
  document.addEventListener('touchstart', ptrStart, { passive: true });
  document.addEventListener('touchmove', ptrMove, { passive: false });
  document.addEventListener('touchend', ptrEnd, { passive: true });
  document.addEventListener('touchcancel', ptrEnd, { passive: true });

  document.addEventListener('mousedown', function (e) {
    // 只在左键、并且不是点在按钮上时才算
    if (e.button !== 0) { return; }
    if (e.target.closest && e.target.closest('button, a, input, textarea')) { return; }
    ptrStart(e);
  });
  document.addEventListener('mousemove', function (e) {
    if (!PTR.tracking) { return; }
    ptrMove(e);
  });
  document.addEventListener('mouseup', ptrEnd);

  /* ---------- 提示 ---------- */

  var toastTimer = null;
  function toast(msg) {
    var t = $('toast');
    if (!t) { return; }
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2600);
  }

  /* ---------- 数字/时间格式化 ---------- */

  function human(n) {
    if (n === null || n === undefined || n === '' || isNaN(n)) { return '—'; }
    n = Number(n);
    if (n >= 100000000) { return (n / 100000000).toFixed(2).replace(/\.?0+$/, '') + ' 亿'; }
    if (n >= 10000) { return (n / 10000).toFixed(1).replace(/\.0$/, '') + ' 万'; }
    return String(n);
  }

  function maskId(id) {
    if (!id) { return '—'; }
    if (id.length <= 8) { return id; }
    return id.slice(0, 4) + '…' + id.slice(-4);
  }

  function fmtTime(ms) {
    if (!ms || ms <= 0) { return '—'; }
    var d = new Date(Number(ms));
    if (isNaN(d.getTime())) { return '—'; }
    var now = new Date();
    var sameYear = d.getFullYear() === now.getFullYear();
    function p2(v) { return v < 10 ? '0' + v : '' + v; }
    return sameYear
      ? (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + p2(d.getHours()) + ':' + p2(d.getMinutes())
      : d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
  }

  function typeName(t) {
    if (t === 'WX' || t === '2') { return '微信'; }
    if (t === 'QC' || t === '1') { return 'QQ'; }
    return '—';
  }

  /* ---------- 界面状态 ---------- */

  var state = {
    loggedIn: false,
    nickname: '',
    openid: '',
    loginType: '',
    expiresAt: 0,
    guid: '',
    avail: null,
    total: null,
    frozen: 0,
    /** 额度查不到时的原因，显示在额度卡底部 */
    quotaNote: '',
    // 登录流程进行中的提示语
    busy: false,
    /** 这次会打开的 DSH Go 包名；空 = 一个都没装 */
    dshTarget: '',
    /** 装了哪些，逗号分隔 */
    dshInstalled: '',
    /** 设备指纹 qimei36；空 = 没有 */
    qimei: '',
    /** pasted / auto / 空 */
    qimeiSrc: ''
  };

  /* ---------- DSH Go 版本 ---------- */

  var PKG_COEXIST = 'io.github.jiajiafish1.dsh_app';
  var PKG_ORIGINAL = 'io.github.ccch1mneyyy.dsh_app';

  function pkgName(p) {
    if (p === PKG_COEXIST) { return '共存版'; }
    if (p === PKG_ORIGINAL) { return '原版'; }
    return 'DSH Go';
  }

  function installedList() {
    if (!state.dshInstalled) { return []; }
    return state.dshInstalled.split(',').filter(function (x) { return !!x; });
  }

  /**
   * 画出「去 DSH Go」这块。
   *
   * 自己会判断三种情况：
   *   装了俩  → 主按钮开默认那个，底下给个切换
   *   只装一个 → 主按钮就写那个名字
   *   一个没装 → 按钮变灰，说清楚没装
   */
  function renderDsh() {
    var btn = $('btnDsh');
    var switchBox = $('dshSwitch');
    var hint = $('dshHint');
    if (!btn) { return; }

    var all = installedList();

    if (all.length === 0) {
      btn.disabled = true;
      btn.textContent = '去 DSH Go';
      if (hint) {
        hint.textContent = '这台手机上没找到 DSH Go，两个版本都没装';
        hint.classList.add('is-warn');
      }
      if (switchBox) { switchBox.classList.remove('show'); }
      return;
    }

    btn.disabled = false;
    btn.textContent = '去 DSH Go（' + pkgName(state.dshTarget || all[0]) + '）';

    if (hint) {
      hint.classList.remove('is-warn');
      hint.textContent = '';
    }

    // 只装了一个就没什么好选的，把切换藏掉
    if (!switchBox) { return; }
    if (all.length < 2) {
      switchBox.classList.remove('show');
      return;
    }

    switchBox.classList.add('show');
    var picks = switchBox.querySelectorAll('[data-pkg]');
    Array.prototype.forEach.call(picks, function (el) {
      var on = el.getAttribute('data-pkg') === state.dshTarget;
      el.classList.toggle('is-on', on);
    });
  }

  function setPill(text, kind) {
    var p = $('pill');
    p.textContent = text;
    p.className = 'state' + (kind ? ' ' + kind : '');
  }

  function setHeroLine(text) {
    $('heroLine').textContent = text || '';
  }

  function render() {
    var body = document.body;

    if (state.loggedIn) {
      body.classList.remove('is-out');
      body.classList.add('is-in');
      setPill('登录了', 'is-ok');
      $('avatar').textContent = (state.nickname || '鱼').slice(0, 1);
      $('avatar').classList.add('is-ok');
      $('accName').textContent = state.nickname || maskId(state.openid);
      $('accSub').textContent = '用的是' + typeName(state.loginType) + '，可以用';
      $('manageActions').classList.add('show');
    } else {
      body.classList.add('is-out');
      body.classList.remove('is-in');
      setPill('没登录', '');
      $('avatar').textContent = '?';
      $('avatar').classList.remove('is-ok');
      $('accName').textContent = '还没登录';
      $('accSub').textContent = '登完这里会显示你的名字';
      $('manageActions').classList.remove('show');
    }

    $('kvOpenid').textContent = maskId(state.openid);
    $('kvExpire').textContent = fmtTime(state.expiresAt);
    $('kvGuid').textContent = state.guid ? maskId(state.guid) : '—';
    $('kvType').textContent = typeName(state.loginType);

    // 有效期快到了就提醒一声，别让人某天突然不能用
    var expireEl = $('kvExpire');
    if (state.loggedIn && state.expiresAt > 0) {
      var left = state.expiresAt - Date.now();
      if (left <= 0) {
        expireEl.textContent = '过期了，得重登';
        expireEl.classList.add('is-warn');
      } else if (left < 3 * 86400000) {
        expireEl.textContent = fmtTime(state.expiresAt) + '（快到了）';
        expireEl.classList.add('is-warn');
      } else {
        expireEl.classList.remove('is-warn');
      }
    } else {
      expireEl.classList.remove('is-warn');
    }

    renderQuota();
    renderDevice();
  }

  /**
   * 画出「设备指纹」这块。
   *
   * 空白和「已填」要一眼分得清 —— 这个值不是账号，掉了一次还能再要一份，
   * 但要是分不清有没有，人就会一直以为自己填过。
   */
  function renderDevice() {
    var val = $('devValue');
    var note = $('devNote');
    var input = $('devInput');
    if (!val) { return; }

    var q = state.qimei || '';
    if (q) {
      val.textContent = q;
      val.classList.remove('is-empty');
      var from = state.qimeiSrc === 'auto' ? '从登录页捡的' : '手填的';
      note.textContent = from + '。复制凭证时会一起带过去，DSH Go 那边就按这一枚走。';
      if (input) { input.value = ''; }
      if (input) { input.setAttribute('placeholder', '要换一枚就贴新的，再点「存下」'); }
    } else {
      val.textContent = '还没填';
      val.classList.add('is-empty');
      note.textContent = '新协议除了账号，还要一枚 36 位的设备指纹。'
        + '不填也行 —— DSH Go 里有包里自带的一份。';
      if (input) { input.setAttribute('placeholder', '贴 36 位，或者点下面的「从剪贴板取」'); }
    }
  }

  function renderQuota() {
    var numEl = $('quotaNum');
    var bar = $('quotaBar');
    var foot = $('quotaFoot');

    if (state.avail === null || state.total === null) {
      numEl.innerHTML = '<span class="placeholder">'
        + (state.loggedIn ? '还没查到' : '登完才有') + '</span>';
      bar.style.width = '0%';
      bar.className = '';
      // note 优先：Java 那边查失败时会带原因过来
      foot.textContent = state.quotaNote
        || (state.loggedIn ? '点「查一下」试试' : '登录后会自动查一次');
      foot.classList.toggle('is-error', !!state.quotaNote);
      return;
    }

    var avail = Number(state.avail);
    var total = Number(state.total);
    var pct = total > 0 ? Math.max(0, Math.min(100, (avail / total) * 100)) : 0;

    numEl.innerHTML = human(avail) + '<span class="unit"> / ' + human(total) + ' 词</span>';
    bar.style.width = pct + '%';
    bar.className = pct <= 0 ? 'is-empty' : (pct < 20 ? 'is-low' : '');
    foot.classList.remove('is-error');

    if (pct <= 0) {
      foot.textContent = '用光了。换一个账号，或者等它自己补回来';
    } else if (pct < 20) {
      foot.textContent = '剩不到两成了，省着点用';
    } else {
      foot.textContent = '还剩 ' + Math.round(pct) + '%，够用';
    }

    // 冻结额度单独说一句：有些人看到「剩 80%」但用不了会困惑
    var extra = $('quotaExtra');
    if (state.frozen > 0) {
      extra.textContent = '其中有 ' + human(state.frozen) + ' 词锁着呢，暂时用不了';
      extra.classList.add('show');
    } else {
      extra.textContent = '';
      extra.classList.remove('show');
    }
  }

  /* ---------- 暴露给 Java 的接口 ---------- */

  window.FishUI = {

    /** Java 拿到设备 guid 就调一次 */
    setGuid: function (g) {
      state.guid = g || '';
      render();
    },

    /**
     * 系统换了深浅（Java 收到 uiMode 变化后叫过来）。
     * 只有选着「跟随系统」时才需要重画；选了固定档就只更新一下内部状态。
     */
    onSystemTheme: function (value) {
      themeState.systemDark = String(value) === 'dark';
      if (themeState.mode === 'system') {
        applyTheme();
      } else {
        renderThemeSeg();
      }
    },

    /** 已存有登录态时由 Java 灌进来 */
    setAccount: function (nickname, openid, loginType, expiresAt) {
      state.loggedIn = !!(openid);
      state.nickname = nickname || '';
      state.openid = openid || '';
      state.loginType = loginType || '';
      state.expiresAt = Number(expiresAt) || 0;
      render();
    },

    /** 设备指纹变了（Java 收下 / 清掉之后调） */
    setQimei: function (value, source) {
      state.qimei = value || '';
      state.qimeiSrc = source || '';
      renderDevice();
    },

    /** 额度回来：avail / total；传 null 表示没查到，note 是原因 */
    setQuota: function (avail, total, note, frozen) {
      state.quotaNote = note || '';
      state.frozen = Number(frozen) || 0;
      if (avail === null || avail === undefined) {
        state.avail = null;
        state.total = null;
        renderQuota();
        return;
      }
      state.avail = Number(avail);
      state.total = Number(total);
      renderQuota();
    },

    /** 状态文字：Java 那边 setStatus 的内容转过来，显示在顶部一行 */
    setStatus: function (text) {
      setHeroLine((text || '').replace(/\s*\n\s*/g, ' · '));
    },

    /** 登录成功、东西已经复制好了 */
    onCopied: function (nickname, openid, loginType, expiresAt) {
      window.FishUI.setAccount(nickname, openid, loginType, expiresAt);
      $('copiedCard').classList.add('show');
      setHeroLine('弄好了，回 DSH Go 粘贴就能用');
      toast('复制好了，去 DSH Go 粘贴吧');
    },

    /** 通用提示 */
    toast: function (msg) { toast(msg); },

    /**
     * DSH Go 的安装情况。Java 每次打开 App、每次切版本都会推一遍。
     *
     * @param {string} target    这次会打开的包名，一个都没装就是空串
     * @param {string} installed 装了哪些，逗号分隔
     */
    setDsh: function (target, installed) {
      state.dshTarget = target || '';
      state.dshInstalled = installed || '';
      renderDsh();
    },

    /** 下拉刷新做完了（不管成没成），收转圈 */
    onRefreshDone: function () {
      clearTimeout(PTR.watchdog);
      var bar = ptrEl();
      var page = pageEl();
      if (bar) { bar.classList.remove('is-busy', 'is-ready'); }
      if (page) { page.classList.remove('is-dragging'); }
      ptrPlace(0);
      if (ptrTextEl()) { ptrTextEl().textContent = '刷新好了'; }
      // 停一下让人看到"刷新好了"，再整个收回去
      setTimeout(function () {
        ptrReset();
        ptrPlace(0);
      }, 380);
    },

    /** 忙碌状态：转圈、禁按钮 */
    setBusy: function (busy, note) {
      state.busy = !!busy;
      $('btnQQ').disabled = state.busy;
      $('btnWX').disabled = state.busy;
      if (note) { setHeroLine(note); }
    }
  };

  /* ---------- 点击 ---------- */

  $('btnQQ').addEventListener('click', function () { call('startLogin', 'QC'); });
  $('btnWX').addEventListener('click', function () { call('startLogin', 'WX'); });
  $('btnCopy').addEventListener('click', function () { call('recopy'); });
  $('btnDsh').addEventListener('click', function () { call('openDsh'); });
  $('btnRefresh').addEventListener('click', function () { call('refreshQuota'); });
  $('btnReset').addEventListener('click', function () { call('clearCreds'); });

  // 设备指纹那三个按钮：存下 / 从剪贴板取 / 清掉；「自动找」交给 App 去翻登录页 Cookie
  var btnQSave = $('btnQSave');
  if (btnQSave) {
    btnQSave.addEventListener('click', function () {
      var raw = ($('devInput').value || '').trim();
      if (!raw) {
        toast('先贴一串吧');
        return;
      }
      call('setQimei', raw);
    });
  }
  var btnQPaste = $('btnQPaste');
  if (btnQPaste) {
    btnQPaste.addEventListener('click', function () { call('pasteQimei'); });
  }
  var btnQClear = $('btnQClear');
  if (btnQClear) {
    btnQClear.addEventListener('click', function () { call('clearQimei'); });
  }
  var btnQAuto = $('btnQAuto');
  if (btnQAuto) {
    btnQAuto.addEventListener('click', function () { call('autoQimei'); });
  }

  // 切换默认打开哪个版本
  var switchBox = $('dshSwitch');
  if (switchBox) {
    switchBox.addEventListener('click', function (e) {
      var el = e.target;
      while (el && el !== switchBox && !el.getAttribute('data-pkg')) {
        el = el.parentNode;
      }
      if (!el || el === switchBox) { return; }
      var pkg = el.getAttribute('data-pkg');
      if (!pkg) { return; }
      // 先本地标上，点完立刻有反馈，不用等 Java 回来
      state.dshTarget = pkg;
      renderDsh();
      call('openDshPkg', pkg);
    });
  }

  /* ---------- 启动 ---------- */

  /* ---------- 状态栏垫层 ---------- */

  // 主题要紧早，晚一步深色模式下会先白闪一下
  initTheme();

  var scrimEl = $('scrim');
  var scrimOn = false;

  /** 滚过一点点就把垫子显出来，回顶再收掉（只记状态，不每帧写 DOM） */
  function updateScrim() {
    if (!scrimEl) { return; }
    var y = window.scrollY || document.documentElement.scrollTop || 0;
    var on = y > 6;
    if (on === scrimOn) { return; }
    scrimOn = on;
    if (on) {
      scrimEl.classList.add('show');
    } else {
      scrimEl.classList.remove('show');
    }
  }

  window.addEventListener('scroll', updateScrim, { passive: true });

  document.addEventListener('DOMContentLoaded', function () {
    render();
    updateScrim();
    if (N) {
      // 页面就绪，让 Java 把已有状态灌进来
      call('onReady');
    }
  });

  // DOMContentLoaded 可能已经过了（脚本在 body 末尾）
  if (document.readyState !== 'loading') {
    render();
    updateScrim();
    if (N) { setTimeout(function () { call('onReady'); }, 0); }
  }
})();
