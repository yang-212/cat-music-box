/*
 * 喵音盒 · 账号与云同步（可选登录）
 *
 * 设计红线（与后端 account_routes.py 约定）：
 *   1. 未登录时一切照旧走 localStorage，账号模块不参与任何读写；
 *   2. 数据库/网络不进搜索与播放热路径：所有写操作先落本地并立即更新 UI，
 *      的网络请求在后台跑，失败就进重试队列，不阻塞、不弹错打断听歌；
 *   3. 登录那一刻做一次「并集」：本机有、云端没有 -> 上传；云端删过 -> 本机跟着删；
 *      随后只弹一次提示，之后刷新页面不再重复弹。
 *
 * 对 app.js 暴露的接口（window.Account）：
 *   init({getLibrary, onMerged, toast})  由 app.js 在末尾调用一次
 *   favAdd(track) / favRemove(uid)
 *   playlistUpsert(playlist) / playlistDelete(id) / playlistItemRemove(id, uid)
 *   play(track)                          播放历史（30 秒内同一首不重复记）
 */
(function (global) {
  'use strict';

  const AUTH_KEY = 'catmusic-account-v1';      // {token, user}
  const LIB_KEY = 'catmusic-library-v1';       // app.js 的本地库，登录时据此做并集
  const PENDING_KEY = 'catmusic-pending-v1';   // 失败待重试的写操作
  const CFG_KEY = 'catmusic-config-v1';        // app.js 的设置，退出登录时清掉
  const HISTORY_GAP = 30000;                   // 同一首歌 30 秒内只记一次历史

  const state = {
    token: '',
    user: null,
    pending: [],
    opts: {},
    lastPlay: { uid: '', at: 0 },
    flushing: false,
    busy: false,
    settingsPulled: false      // 本次登录后是否已从云端拉过一次设置
  };

  /* ---------- 本地存储 ---------- */
  function readAuth() {
    try {
      const raw = JSON.parse(localStorage.getItem(AUTH_KEY) || '{}');
      state.token = raw.token || '';
      state.user = raw.user || null;
    } catch (e) { state.token = ''; state.user = null; }
  }
  function writeAuth() {
    try {
      if (state.token) localStorage.setItem(AUTH_KEY, JSON.stringify({ token: state.token, user: state.user }));
      else localStorage.removeItem(AUTH_KEY);
    } catch (e) { /* ignore */ }
  }
  function loadPending() {
    try {
      const arr = JSON.parse(localStorage.getItem(PENDING_KEY) || '[]');
      state.pending = Array.isArray(arr) ? arr : [];
    } catch (e) { state.pending = []; }
  }
  function savePending() {
    try {
      // 只留最近 300 条，避免 localStorage 撑爆
      if (state.pending.length > 300) state.pending = state.pending.slice(-300);
      localStorage.setItem(PENDING_KEY, JSON.stringify(state.pending));
    } catch (e) { /* ignore */ }
  }
  function readLocalLibrary() {
    try {
      const d = JSON.parse(localStorage.getItem(LIB_KEY) || '{}');
      return {
        favorites: Array.isArray(d.favorites) ? d.favorites : [],
        playlists: Array.isArray(d.playlists) ? d.playlists : []
      };
    } catch (e) { return { favorites: [], playlists: [] }; }
  }

  /* ---------- 请求 ---------- */
  function api(path, opt) {
    opt = opt || {};
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), opt.timeout || 15000);
    const headers = { 'Content-Type': 'application/json' };
    // 魔搭创空间网关会把 Authorization: Bearer 当成平台 Token 拦截，故用自定义头
    if (state.token) headers['X-Auth-Token'] = state.token;
    let url = (window.CAT_DEFAULT_BACKEND || '') + path;
    if (opt.query) {
      const q = new URLSearchParams(opt.query).toString();
      if (q) url += (url.includes('?') ? '&' : '?') + q;
    }
    return fetch(url, {
      method: opt.method || 'GET',
      headers: headers,
      body: opt.body === undefined ? undefined : JSON.stringify(opt.body),
      signal: ctl.signal,
      cache: 'no-store'
    }).then(async res => {
      clearTimeout(timer);
      let data = null;
      try { data = await res.json(); } catch (e) { data = null; }
      if (res.status === 401) {
        const err = new Error((data && data.detail) || '登录已过期');
        err.code = 401;
        throw err;
      }
      if (!res.ok) {
        const err = new Error((data && data.detail) || ('请求失败 ' + res.status));
        err.code = res.status;
        throw err;
      }
      return data;
    }).catch(err => {
      clearTimeout(timer);
      throw err;
    });
  }

  /* ---------- 曲目打包（剥掉必然过期的字段） ---------- */
  function pack(t) {
    if (!t || !t.uid) return null;
    const payload = {
      uid: t.uid, source: t.source, sourceType: t.sourceType, songid: t.songid,
      title: t.title, artist: t.artist, album: t.album, cover: t.cover,
      duration: t.duration, keyword: t.keyword, extra: t.extra
    };
    return {
      uid: t.uid, source: t.source || null, title: t.title || null,
      artist: t.artist || null, album: t.album || null,
      duration: typeof t.duration === 'number' ? t.duration : null,
      payload: payload
    };
  }
  function packList(list) {
    const out = [];
    const seen = new Set();
    (list || []).forEach(t => {
      const p = pack(t);
      if (!p) return;
      if (seen.has(p.uid)) return;
      seen.add(p.uid);
      out.push(p);
    });
    return out;
  }
  function packPlaylist(p) {
    return {
      id: String(p.id),
      name: String(p.name || '未命名歌单').slice(0, 80),
      tracks: packList(p.tracks)
    };
  }

  /* ---------- 写操作队列 ---------- */
  function enqueue(op) {
    if (!state.token) return;          // 未登录：纯本地，什么都不做
    state.pending.push(op);
    savePending();
    flush();
  }

  async function runOp(op) {
    switch (op.t) {
      case 'fav+':
        await api('/api/fav', { method: 'POST', body: { items: [op.item] } });
        return;
      case 'fav-':
        await api('/api/fav', { method: 'DELETE', query: { uid: op.uid } });
        return;
      case 'pl+':
        await api('/api/playlist', { method: 'POST', body: op.item });
        return;
      case 'pl-':
        await api('/api/playlist', { method: 'DELETE', query: { id: op.id } });
        return;
      case 'pl-item-':
        await api('/api/playlist/item', { method: 'DELETE', query: { id: op.id, uid: op.uid } });
        return;
      case 'his':
        await api('/api/history', { method: 'POST', body: { items: [op.item] } });
        return;
      default:
        return;                        // 未知类型直接丢弃
    }
  }

  async function flush() {
    if (state.flushing || !state.token || !state.pending.length) return;
    state.flushing = true;
    try {
      while (state.pending.length && state.token) {
        const op = state.pending[0];
        try {
          await runOp(op);
          state.pending.shift();
          savePending();
        } catch (err) {
          if (err.code === 401) { onTokenInvalid(); return; }
          // 网络/服务端问题：留在队列里，等下次上手再试，别打断用户
          return;
        }
      }
    } finally {
      state.flushing = false;
    }
  }

  function onTokenInvalid() {
    state.token = '';
    state.user = null;
    writeAuth();
    renderButton();
    toast('登录已过期，请重新登录');
  }

  /* ---------- 提示 ---------- */
  function errText(ex) {
    const m = (ex && ex.message) || '';
    if (!m || /failed to fetch|networkerror|load failed|abort/i.test(m)) {
      return '网络连接失败，请检查网络后重试';
    }
    return m;
  }

  function toast(msg) {
    if (typeof state.opts.toast === 'function') state.opts.toast(msg);
    else if (global.dispatchEvent) {
      global.dispatchEvent(new CustomEvent('account:toast', { detail: { msg: msg } }));
    }
  }

  /* ---------- 并集 ---------- */
  async function merge(silent) {
    const lib = typeof state.opts.getLibrary === 'function' ? state.opts.getLibrary() : readLocalLibrary();
    const body = {
      favorites: packList(lib.favorites).slice(0, 400),
      playlists: (lib.playlists || []).slice(0, 400).map(packPlaylist),
      device: (navigator.userAgent || '').slice(0, 60)
    };
    const res = await api('/api/sync/merge', { method: 'POST', body: body, timeout: 30000 });
    const favs = Array.isArray(res.favorites) ? res.favorites : [];
    const pls = Array.isArray(res.playlists) ? res.playlists : [];
    if (typeof state.opts.onMerged === 'function') state.opts.onMerged(favs, pls);

    if (!silent) {
      const m = res.merged || {};
      const parts = [];
      const up = Number(m.favorites_uploaded || 0);
      const plc = Number(m.playlists_created || 0);
      const rm = Array.isArray(m.favorites_removed) ? m.favorites_removed.length : 0;
      if (up) parts.push(`上传 ${up} 首本机收藏`);
      if (plc) parts.push(`上传 ${plc} 个歌单`);
      if (rm) parts.push(`清理 ${rm} 首云端已删`);
      const tail = `现共 ${favs.length} 首收藏 / ${pls.length} 个歌单`;
      toast(parts.length ? `已合并云端数据：${parts.join('、')}；${tail}` : `已登录，云端与本机一致：${tail}`);
    }
    return res;
  }

  async function refresh(silent) {
    if (!state.token) return null;
    await flush();
    try {
      const me = await api('/api/auth/me');
      state.user = me.user || state.user;
      writeAuth();
      renderButton();
    } catch (err) {
      if (err.code === 401) { onTokenInvalid(); return null; }
    }
    let merged = null;
    try {
      merged = await merge(silent !== false);
    } catch (err) {
      if (err.code === 401) onTokenInvalid();
      else if (!silent) toast('云同步暂不可用：' + err.message);
    }
    // 每次登录态建立后只拉一次设置，之后以本机推送为准，避免覆盖用户刚改的值
    if (state.token && !state.settingsPulled) await settingsPull(false);
    return merged;
  }

  /* ---------- 设置同步（整份配置，一个账号一份） ---------- */
  function localConfig() {
    return typeof state.opts.getConfig === 'function' ? state.opts.getConfig() : null;
  }

  // 登录后拉云端设置覆盖本机；云端还没有（首次登录）就把本机值当初始值推上去
  async function settingsPull(notify) {
    if (!state.token) return null;
    let res = null;
    try {
      res = await api('/api/settings', { timeout: 15000 });
    } catch (err) {
      if (err.code === 401) onTokenInvalid();
      return null;                       // 拉不到就用本机值，绝不打断使用
    }
    state.settingsPulled = true;
    const remote = res && res.settings && typeof res.settings === 'object' ? res.settings : null;
    if (remote) {
      if (typeof state.opts.onConfig === 'function') {
        try { state.opts.onConfig(remote); } catch (e) { /* ignore */ }
      }
      // 合并提示正占着 toast，隔一会儿再提示，避免互相盖掉
      if (notify) setTimeout(() => toast('已应用云端设置'), 2600);
      return remote;
    }
    const local = localConfig();
    if (local) {
      try {
        await api('/api/settings', { method: 'PUT', body: { settings: local }, timeout: 15000 });
      } catch (err) {
        if (err.code === 401) onTokenInvalid();
      }
    }
    return local;
  }

  // 本机设置改动 -> 推云端（未登录什么都做）
  function settingsPush() {
    if (!state.token) return;
    const local = localConfig();
    if (!local) return;
    api('/api/settings', { method: 'PUT', body: { settings: local }, timeout: 15000 })
      .catch(err => { if (err.code === 401) onTokenInvalid(); });   // 失败静默，本机值已生效
  }

  /* ---------- 登录 / 注册 ---------- */
  async function submit(mode, email, password) {
    const res = await api('/api/auth/' + (mode === 'register' ? 'register' : 'login'), {
      method: 'POST',
      body: { email: email, password: password },
      timeout: 30000
    });
    state.token = res.token || '';
    state.user = res.user || null;
    writeAuth();
    renderButton();
    state.settingsPulled = false;
    // 账号已登录成功：后续云端同步即便失败，也不能抛给调用方当成登录失败
    try { await flush(); } catch (e) { /* 队列留在本机，下次再试 */ }
    try {
      await merge(false);        // 登录这一刻做并集，只在此时弹提示
    } catch (e) {
      if (e.code === 401) { onTokenInvalid(); return res; }
      toast('云同步暂不可用：' + errText(e));
    }
    try { await settingsPull(true); } catch (e) { /* settingsPull 内部已兜底 */ }
    return res;
  }

  function logout(silent) {
    state.token = '';
    state.user = null;
    state.settingsPulled = false;
    writeAuth();
    // 退出即回到空白配置：否则下一个账号首次登录会把上一位用户的设置当初始值推上云端
    if (typeof state.opts.onConfigReset === 'function') {
      try { state.opts.onConfigReset(); } catch (e) { /* ignore */ }
    } else {
      try { localStorage.removeItem(CFG_KEY); } catch (e) { /* ignore */ }
    }
    renderButton();
    if (!silent) toast('已退出登录，本机收藏仍保留');
  }

  /* ---------- 对外：写操作 ---------- */
  function favAdd(track) {
    if (!state.token || !track) return;
    const item = pack(track);
    if (item) enqueue({ t: 'fav+', item: item });
  }
  function favRemove(uid) {
    if (!state.token || !uid) return;
    enqueue({ t: 'fav-', uid: uid });
  }
  function playlistUpsert(pl) {
    if (!state.token || !pl || !pl.id) return;
    enqueue({ t: 'pl+', item: packPlaylist(pl) });
  }
  function playlistDelete(id) {
    if (!state.token || !id) return;
    enqueue({ t: 'pl-', id: String(id) });
  }
  function playlistItemRemove(id, uid) {
    if (!state.token || !id || !uid) return;
    enqueue({ t: 'pl-item-', id: String(id), uid: uid });
  }
  function play(track) {
    if (!state.token || !track || !track.uid) return;
    const now = Date.now();
    if (state.lastPlay.uid === track.uid && now - state.lastPlay.at < HISTORY_GAP) return;
    state.lastPlay = { uid: track.uid, at: now };
    const item = pack(track);
    if (item) enqueue({ t: 'his', item: item });
  }

  /* ---------- 界面 ---------- */
  let ui = null;

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function buildUI() {
    const actions = document.querySelector('.topbar-actions');
    if (!actions || !document.body) return null;

    const btn = el('button', 'icon-btn account-btn');
    btn.id = 'account-btn';
    btn.type = 'button';
    btn.title = '登录 / 账号';
    actions.insertBefore(btn, actions.firstChild);

    const backdrop = el('div', 'modal-backdrop account-backdrop');
    backdrop.id = 'account-modal';
    backdrop.hidden = true;

    const modal = el('div', 'modal account-modal');
    const head = el('div', 'modal-head');
    const h3 = el('h3', '', '账号');
    const close = el('button', 'icon-btn');
    close.type = 'button';
    close.innerHTML = '<svg><use href="#i-close"/></svg>';
    head.append(h3, close);

    const bodyWrap = el('div', 'modal-body account-body');

    const tabs = el('div', 'account-tabs');
    const tabLogin = el('button', 'account-tab active', '登录');
    const tabReg = el('button', 'account-tab', '注册');
    tabLogin.type = 'button';
    tabReg.type = 'button';
    tabs.append(tabLogin, tabReg);

    const emailWrap = el('label', 'field');
    emailWrap.append(el('span', '', '邮箱'));
    const email = el('input');
    email.type = 'email';
    email.id = 'account-email';
    email.placeholder = 'you@example.com';
    email.autocomplete = 'username';
    emailWrap.append(email);

    const pwdWrap = el('label', 'field');
    pwdWrap.append(el('span', '', '密码'));
    const pwd = el('input');
    pwd.type = 'password';
    pwd.id = 'account-password';
    pwd.placeholder = '至少 8 位';
    pwd.autocomplete = 'current-password';
    pwdWrap.append(pwd);

    const tip = el('p', 'account-tip', '登录后本机收藏会自动与云端合并，只提示一次；不登录也能正常使用本机收藏。');
    const err = el('p', 'account-error');
    err.hidden = true;

    const submitBtn = el('button', 'primary-btn account-submit', '登录');

    const authed = el('div', 'account-authed');
    authed.hidden = true;
    const who = el('p', 'account-who');
    const logoutBtn = el('button', 'text-btn', '退出登录');
    logoutBtn.type = 'button';
    authed.append(who, logoutBtn);

    bodyWrap.append(tabs, emailWrap, pwdWrap, tip, err, submitBtn, authed);
    modal.append(head, bodyWrap);
    backdrop.append(modal);
    document.body.append(backdrop);

    const form = { tab: 'login' };

    function setTab(mode) {
      form.tab = mode;
      tabLogin.classList.toggle('active', mode === 'login');
      tabReg.classList.toggle('active', mode === 'register');
      submitBtn.textContent = mode === 'login' ? '登录' : '注册并登录';
      pwd.autocomplete = mode === 'login' ? 'current-password' : 'new-password';
      err.hidden = true;
    }
    tabLogin.addEventListener('click', () => setTab('login'));
    tabReg.addEventListener('click', () => setTab('register'));

    function showErr(msg) {
      err.textContent = msg || '';
      err.hidden = !msg;
    }

    async function doSubmit() {
      if (state.busy) return;
      const e = (email.value || '').trim();
      const p = pwd.value || '';
      if (!e || !p) { showErr('请填写邮箱和密码'); return; }
      state.busy = true;
      submitBtn.disabled = true;
      submitBtn.textContent = '处理中…';
      showErr('');
      let ok = false;
      try {
        await submit(form.tab, e, p);
        ok = true;
      } catch (ex) {
        showErr(errText(ex) || '操作失败');
      } finally {
        state.busy = false;
        submitBtn.disabled = false;
        // 这里不能调 setTab：它会隐藏错误提示，把刚报的错立刻抹掉
        submitBtn.textContent = form.tab === 'login' ? '登录' : '注册并登录';
      }
      if (!ok) return;
      pwd.value = '';
      hide();
      renderButton();
      toastSafe();
    }

    function toastSafe() { /* 提示由 merge() 统一发，这里不重复弹 */ }

    submitBtn.addEventListener('click', doSubmit);
    [email, pwd].forEach(n => n.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') { ev.preventDefault(); doSubmit(); }
    }));
    close.addEventListener('click', hide);
    backdrop.addEventListener('click', ev => { if (ev.target === backdrop) hide(); });
    logoutBtn.addEventListener('click', () => {
      logout(false);
      hide();
    });
    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape' && !backdrop.hidden) hide();
    });

    function show() {
      if (state.token) {
        authed.hidden = false;
        tabs.hidden = true;
        emailWrap.hidden = true;
        pwdWrap.hidden = true;
        submitBtn.hidden = true;
        tip.hidden = true;
        err.hidden = true;
        who.textContent = '已登录：' + ((state.user && state.user.email) || '');
      } else {
        authed.hidden = true;
        tabs.hidden = false;
        emailWrap.hidden = false;
        pwdWrap.hidden = false;
        submitBtn.hidden = false;
        tip.hidden = false;
        setTab(form.tab);
        setTimeout(() => { try { email.focus(); } catch (x) { /* ignore */ } }, 30);
      }
      backdrop.hidden = false;
    }
    function hide() { backdrop.hidden = true; }

    btn.addEventListener('click', show);
    return { btn: btn, show: show, hide: hide, email: email, pwd: pwd };
  }

  function renderButton() {
    if (!ui || !ui.btn) return;
    const b = ui.btn;
    b.innerHTML = '';
    b.classList.toggle('active', !!state.token);
    if (state.token) {
      const email = (state.user && state.user.email) || '';
      b.textContent = (email.slice(0, 1) || 'U').toUpperCase();
      b.title = '已登录：' + email;
      b.setAttribute('aria-label', '账号：' + (email || '已登录'));
    } else {
      // 通用头像样式：一眼看出这里是登录入口
      b.innerHTML = '<svg><use href="#i-user"/></svg>';
      b.title = '登录 / 注册（可选）';
      b.setAttribute('aria-label', '登录 / 注册');
    }
  }

  /* ---------- 初始化 ---------- */
  function init(options) {
    state.opts = options || {};
    readAuth();
    loadPending();
    ui = buildUI();
    renderButton();
    if (state.token) refresh(true);        // 已登录：静默对账，不弹提示
    global.addEventListener('online', () => { if (state.token) flush(); });
  }

  global.Account = {
    init: init,
    isLoggedIn: () => !!state.token,
    user: () => state.user,
    openLogin: () => { if (!ui) { ui = buildUI(); renderButton(); } if (ui) ui.show(); },
    logout: logout,
    favAdd: favAdd,
    favRemove: favRemove,
    playlistUpsert: playlistUpsert,
    playlistDelete: playlistDelete,
    playlistItemRemove: playlistItemRemove,
    play: play,
    settingsPush: settingsPush,
    sync: () => refresh(false)
  };
})(window);
