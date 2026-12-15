/*
 * 喵音盒 · 主逻辑
 */
(function () {
  'use strict';

  const { publicApi, ncmApi, backendApi, getJSON } = window.MusicAPI;

  const STORAGE_KEY = 'catmusic-library-v1';
  const CFG_KEY = 'catmusic-config-v1';

  const state = {
    mode: 'public',
    keyword: '',
    enabledSources: { netease: true, qq: true, kuwo: true, joox: false },
    limit: 5,
    quality: 'best',
    results: [],
    trackMap: new Map(),
    favorites: [],
    playlists: [],
    currentTrack: null,
    context: { type: 'results', id: null },
    playMode: 'list',
    isPlaying: false,
    lyricLines: [],
    lyricIndex: -1,
    searching: false,
    searchSeq: 0,
    searchFinished: 0,
    searchTotal: 0,
    checked: new Set(),
    ncmBase: '',
    ncmLevel: 'higher',
    backendBase: '',
    backendSources: [],
    backendDefaults: [],
    backendAllList: [],
    backendAllSources: false,
    backendReady: false
  };

  const $ = id => document.getElementById(id);
  const dom = {};
  ['search-input','search-btn','search-status','source-badge','source-checks','source-label','active-sources','limit-select',
   'quality-select','source-toggle','settings-btn','settings-modal','settings-close',
   'settings-save','settings-reset','ncm-base','ncm-level','backend-base','backend-all-sources','mixed-notice','notice-detail',
   'cover-img','track-title','track-artist','track-source','quality-pill',
   'time-current','time-total','progress','play-btn','prev-btn','next-btn','mode-btn',
   'fav-btn','download-btn','lyrics','tabs','track-list','list-count','play-all',
   'add-to-playlist','export-btn','import-btn','import-file','playlist-create',
   'playlist-name','playlist-add','toast','audio'].forEach(id => dom[id] = $(id));

  /* ---------- utils ---------- */
  function toast(msg) {
    dom['toast'].textContent = msg;
    dom['toast'].classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => dom['toast'].classList.remove('show'), 2400);
  }

  /* ---------- 状态栏 ----------
   * 只展示"当前消息"：谁最后发生谁显示。搜索中就报进度，切歌就报正在播放，
   * 下一次搜索会自然把它切回来。
   */
  function updateSearchStatus() {
    if (state.searching) {
      dom['search-status'].textContent =
        `搜索中 ${state.searchFinished}/${state.searchTotal} 源 · 已找到 ${state.results.length} 首`;
    }
  }
  function parseDuration(v) {
    if (v === null || v === undefined || v === '') return null;
    const str = String(v).trim();
    if (!str.includes(':')) { const n = Number(str); return isFinite(n) ? Math.round(n) : null; }
    const parts = str.split(':').map(x => Number(x));
    if (parts.some(n => !isFinite(n))) return null;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return null;
  }
  function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
    return `${m}:${String(s).padStart(2, '0')}`;
  }
  function sourceName(src) {
    const map = {
      netease: '网易云', qq: 'QQ 音乐', kuwo: '酷我', joox: 'JOOX',
      NeteaseMusicClient: '网易云', QQMusicClient: 'QQ', KuwoMusicClient: '酷我',
      KugouMusicClient: '酷狗', MiguMusicClient: '咪咕', BilibiliMusicClient: 'B站',
      QianqianMusicClient: '千千', SodaMusicClient: '汽水', JooxMusicClient: 'JOOX',
      DeezerMusicClient: 'Deezer', YouTubeMusicClient: 'YouTube'
    };
    return map[src] || String(src).replace(/MusicClient$/, '');
  }
  function activeSource() {
    if (state.mode === 'ncm') return ncmApi;
    // auto 模式：后端就绪就用全源后端，否则回退公共聚合源
    if (state.mode === 'auto' && state.backendReady) return backendApi;
    return publicApi;
  }
  async function checkBackend() {
    try {
      const res = await fetch((state.backendBase || window.CAT_DEFAULT_BACKEND || '') + '/api/sources', { signal: AbortSignal.timeout(6000) });
      if (!res.ok) throw new Error('sources ' + res.status);
      const j = await res.json();
      if (!Array.isArray(j.sources)) throw new Error('bad payload');
      state.backendReady = true;
      state.backendSources = j.sources.length;
      state.backendAllList = j.sources.slice();
      // 后端推荐的快源列表；为空则退化为前 4 个
      state.backendDefaults = Array.isArray(j.default) && j.default.length
        ? j.default.slice()
        : j.sources.slice(0, 4);
    } catch (e) {
      state.backendReady = false;
      state.backendDefaults = [];
      state.backendAllList = [];
    }
    return state.backendReady;
  }
  function loadConfig() {
    try {
      const c = JSON.parse(localStorage.getItem(CFG_KEY) || '{}');
      state.ncmBase = c.ncmBase || '';
      state.ncmLevel = c.ncmLevel || 'higher';
      state.backendBase = c.backendBase || '';
      state.backendAllSources = !!c.backendAllSources;
      state.mode = ['ncm', 'auto'].includes(c.mode) ? c.mode : 'auto';
    } catch (e) { /* ignore */ }
    ncmApi.configure(state.ncmBase, state.ncmLevel);
    backendApi.configure(state.backendBase);
  }
  function saveConfig(noPush) {
    localStorage.setItem(CFG_KEY, JSON.stringify({
      ncmBase: state.ncmBase, ncmLevel: state.ncmLevel,
      backendBase: state.backendBase, backendAllSources: state.backendAllSources,
      mode: state.mode
    }));
    // 登录状态下顺手推到云端；applyConfig（云端覆盖本机）传 noPush，避免回推自己
    if (!noPush) pushConfigSoon();
  }

  // 设置的对外出口：account.js 拉/推云端设置时用
  function exportConfig() {
    return {
      ncmBase: state.ncmBase, ncmLevel: state.ncmLevel,
      backendBase: state.backendBase, backendAllSources: state.backendAllSources,
      mode: state.mode
    };
  }

  function pushConfigSoon() {
    clearTimeout(pushConfigSoon._t);
    pushConfigSoon._t = setTimeout(() => {
      if (window.Account && typeof Account.settingsPush === 'function') {
        try { Account.settingsPush(); } catch (e) { /* 同步失败不影响本机 */ }
      }
    }, 400);
  }

  // 云端设置覆盖本机（登录后由 account.js 回调，静默生效）
  function applyConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    if (typeof cfg.ncmBase === 'string') state.ncmBase = cfg.ncmBase.trim().replace(/\/+$/, '');
    if (['excellent', 'higher', 'standard'].includes(cfg.ncmLevel)) state.ncmLevel = cfg.ncmLevel;
    if (typeof cfg.backendBase === 'string') state.backendBase = cfg.backendBase.trim().replace(/\/+$/, '');
    if (typeof cfg.backendAllSources === 'boolean') state.backendAllSources = cfg.backendAllSources;
    if (['ncm', 'auto'].includes(cfg.mode)) state.mode = cfg.mode;
    ncmApi.configure(state.ncmBase, state.ncmLevel);
    backendApi.configure(state.backendBase);
    saveConfig(true);
    // 设置弹窗里的输入框跟着刷新，避免打开时显示旧值
    dom['ncm-base'].value = state.ncmBase;
    dom['ncm-level'].value = state.ncmLevel;
    dom['backend-base'].value = state.backendBase;
    dom['backend-all-sources'].checked = state.backendAllSources;
    updateSourceUI();
  }

  // 退出登录：回到空白初始态。不清的话，下一个账号首次登录会把上一位用户的
  // 设置当成自己的初始值推上云端，造成跨账号串配置。
  function resetConfig() {
    state.ncmBase = '';
    state.ncmLevel = 'higher';
    state.backendBase = '';
    state.backendAllSources = false;
    state.mode = 'auto';
    ncmApi.configure(state.ncmBase, state.ncmLevel);
    backendApi.configure(state.backendBase);
    try { localStorage.removeItem(CFG_KEY); } catch (e) { /* ignore */ }
    dom['ncm-base'].value = '';
    dom['ncm-level'].value = 'higher';
    dom['backend-base'].value = '';
    dom['backend-all-sources'].checked = false;
    updateSourceUI();
  }

  /* ---------- library persistence ---------- */
  function serialize(t) {
    return {
      uid: t.uid, source: t.source, sourceType: t.sourceType, songid: t.songid,
      title: t.title, artist: t.artist, album: t.album, cover: t.cover, duration: t.duration,
      audioUrl: t.audioUrl, lrc: t.lrc, keyword: t.keyword, extra: t.extra
    };
  }
  function saveLibrary() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({
        favorites: state.favorites.map(serialize),
        playlists: state.playlists.map(p => ({
          id: p.id, name: p.name, tracks: p.tracks.map(serialize)
        }))
      }));
    } catch (e) { console.warn('save library', e); }
  }
  function loadLibrary() {
    try {
      const data = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      // 收藏/歌单里存的 audioUrl 是当时解析出来的，很快就过期（而且有些是 30 秒
      // 试听片段）。一律丢掉，播放时重新解析，免得拿旧链接去播。
      const reset = t => Object.assign({}, t, { audioUrl: null, detailsLoaded: false });
      state.favorites = (Array.isArray(data.favorites) ? data.favorites : []).map(reset);
      state.playlists = (Array.isArray(data.playlists) ? data.playlists : []).map(p => Object.assign({}, p, {
        tracks: (Array.isArray(p.tracks) ? p.tracks : []).map(reset)
      }));
    } catch (e) { /* ignore */ }
  }

  /* ---------- search ---------- */
  async function doSearch() {
    const kw = dom['search-input'].value.trim();
    if (!kw) { toast('请输入关键词'); return; }

    // 同一关键词正在搜索：拦截并提示，不重复发请求
    if (state.searching && kw === state.keyword) {
      toast(`正在搜索「${kw}」，请稍候`);
      return;
    }

    // 关键词变了：直接打断上一次搜索。序号递增后，旧请求回来发现序号变了就丢弃结果。
    // 之前这里写的是 if (state.searching) return，全源搜 57 个源要几分钟，
    // 期间换关键词点搜索完全没反应，看起来像按钮失灵。
    const seq = ++state.searchSeq;
    const stale = () => seq !== state.searchSeq;

    state.keyword = kw;
    state.searching = true;
    dom['search-status'].textContent = `搜索中…「${kw}」`;

    state.results = [];
    state.trackMap.clear();
    state.checked.clear();
    renderList();

    const src = activeSource();

    try {
      if (state.mode === 'auto' && state.backendReady) {
        // 逐源并发：哪个源先回来就先渲染，首屏秒出结果，慢源后续补齐。
        // 之前是一次请求让后端并发跑全部源，必须等最慢的源返回，整体感很拖。
        // 源顺序：快且结果干净的先搜，慢源 / 视频合集源（B站）排到最后，
        // 这样首屏更快，也不至于让视频合集霸占列表顶部。
        const SLOW_LAST = [
          'BilibiliMusicClient',
          'NeteaseMusicClient', 'KugouMusicClient', 'JooxMusicClient',
          'DeezerMusicClient', 'YouTubeMusicClient', 'AppleMusicClient',
        ];
        const rank = s => {
          const i = SLOW_LAST.indexOf(s);
          return i === -1 ? -1 : i;
        };

        const srcList = (state.backendAllSources
          ? (state.backendDefaults.concat(state.backendAllList || []).filter((v, i, a) => a.indexOf(v) === i))
          : ((state.backendDefaults && state.backendDefaults.length)
            ? state.backendDefaults.slice()
            : ['NeteaseMusicClient', 'QQMusicClient', 'KuwoMusicClient', 'KugouMusicClient'])
        ).slice().sort((a, b) => rank(a) - rank(b));
        const totalSources = srcList.length;
        state.searchTotal = totalSources;
        state.searchFinished = 0;
        let firstShown = false;

        const runOne = async (name) => {
          try {
            const tracks = await backendApi.search(kw, [name], state.limit);
            if (stale()) return;
            tracks.forEach(t => {
              if (state.trackMap.has(t.uid)) return;
              state.trackMap.set(t.uid, t);
              state.results.push(t);
            });
          } catch (e) {
            console.warn('source failed:', name, e);
          } finally {
            if (stale()) return;
            state.searchFinished++;
            updateSearchStatus();
            renderList();
            // 第一个源出结果就切到列表并自动播放，不用等全部完成
            if (!firstShown && state.results.length && !state.currentTrack) {
              firstShown = true;
              switchTab('results');
              playAt(0);
            }
          }
        };

        // 多源并行：默认 3 并发；全源模式拉到 8，让几十个源同时开跑
        const cap = srcList.length > 8 ? 8 : 3;
        let cursor = 0;
        const workers = Array.from({ length: Math.min(cap, srcList.length) }, async () => {
          while (cursor < srcList.length) {
            if (stale()) return;      // 被新搜索取代，尽快停下不再发请求
            const name = srcList[cursor++];
            await runOne(name);
          }
        });
        await Promise.all(workers);

        if (stale()) return;
        state.searching = false;
        const total = state.results.length;
        dom['search-status'].textContent = `找到 ${total} 首（musicdl 后端 · ${totalSources} 个源）`;
        renderList();
        switchTab('results');
        if (!state.currentTrack && state.results.length) playAt(0);
        return;
      }

      const enabled = state.mode === 'ncm'
        ? ['netease']
        : Object.keys(state.enabledSources).filter(k => state.enabledSources[k]);

      const tasks = enabled.map(name =>
        src.search(kw, name, state.limit, 1)
          .then(tracks => {
            if (stale()) return 0;
            let added = 0;
            tracks.forEach(t => {
              if (state.trackMap.has(t.uid)) return;
              state.trackMap.set(t.uid, t);
              state.results.push(t);
              added++;
            });
            return added;
          })
          .catch(e => { if (!stale()) toast(e.message || '搜索失败'); return 0; })
      );

      const counts = await Promise.all(tasks);
      if (stale()) return;
      const total = counts.reduce((a, b) => a + b, 0);
      dom['search-status'].textContent = `找到 ${total} 首（来自 ${enabled.length} 个源）`;
    } catch (e) {
      if (stale()) return;
      toast(e.message || '搜索失败');
      dom['search-status'].textContent = '搜索失败：' + (e.message || '未知错误');
    }

    if (stale()) return;
    state.searching = false;
    renderList();
    switchTab('results');
    if (!state.currentTrack && state.results.length) playAt(0);
  }

  /* ---------- playback ---------- */
  async function ensureDetails(track) {
    if (!track || track.detailsLoaded) return;
    const src = track.sourceType === 'backend' ? backendApi
      : track.sourceType === 'ncm' ? ncmApi : publicApi;
    try { await src.resolve(track); }
    catch (e) { console.warn('resolve', e); }

    // 后端歌曲缓存存在进程内存里，重新进入页面或服务重启后 uid 就失效了，
    // 收藏里的歌会直接"未获取到播放链接"。这里按「歌名 + 歌手」重搜一次自愈。
    if (track.sourceType === 'backend') {
      const secs = parseDuration(track.duration);
      const isClip = secs !== null && secs < 60;
      if (!track.audioUrl || isClip) {
        // 没链接，或者这首本来就是 30 秒试听片段 → 换个源找完整版
        await reResolveBackend(track);
      }
    }
  }

  /* 后端缓存失效时的自愈：用歌名+歌手重搜，挑最接近的一条重新解析 */
  async function reResolveBackend(track) {
    const kw = `${track.title || ''} ${track.artist || ''}`.trim();
    if (!kw) return false;
    const norm = s => String(s || '').toLowerCase().replace(/[\s\-—_()（）\[\]【】]/g, '');
    try {
      // 并发搜几个常用源，命中率更高（收藏里的歌可能来自任意源，不能只查一个）
      const srcs = ['KuwoMusicClient', 'QQMusicClient', 'MiguMusicClient'];
      const settled = await Promise.allSettled(srcs.map(s => backendApi.search(kw, [s], 3)));
      let list = [];
      settled.forEach(r => { if (r.status === 'fulfilled' && Array.isArray(r.value)) list.push(...r.value); });
      if (!list.length) return false;
      // 优先挑完整版，别又把 30 秒试听片段捡回来
      const full = list.filter(t => { const sec = parseDuration(t.duration); return sec === null || sec >= 60; });
      if (full.length) list = full;
      const target = norm(track.title);
      const hit = list.find(t => norm(t.title) === target)
        || list.find(t => norm(t.title).includes(target) || target.includes(norm(t.title)))
        || list.find(t => norm(t.artist).includes(norm(track.artist)))
        || list[0];
      if (!hit) return false;
      await backendApi.resolve(hit);
      if (!hit.audioUrl) return false;
      // 用新解析结果覆盖旧字段，后续播放/下载都走新 uid
      track.audioUrl = hit.audioUrl;
      track.uid = hit.uid;
      track.source = hit.source;
      track.songid = hit.uid;
      track.lrc = track.lrc || hit.lrc;
      track.cover = track.cover || hit.cover;
      track.extra = Object.assign({}, track.extra || {}, hit.extra || {});
      if (hit.qualityLabel) track.qualityLabel = hit.qualityLabel;
      if (hit.duration) track.duration = hit.duration;
      track.detailsLoaded = true;
      refreshSavedTrack(track);
      console.info('[auto-fix] 缓存失效，已重新解析：', track.title);
      return true;
    } catch (e) {
      console.warn('[auto-fix] 重新解析失败', e);
      return false;
    }
  }

  /* 把重解析后的 uid / source 同步回收藏与歌单，下次就不用再搜 */
  function refreshSavedTrack(track) {
    let changed = false;
    const patch = list => list.forEach(t => {
      if (t.uid !== track.uid && t.title === track.title && t.artist === track.artist) {
        t.uid = track.uid; t.source = track.source; t.songid = track.songid; changed = true;
      }
    });
    patch(state.favorites);
    state.playlists.forEach(p => patch(p.tracks));
    if (changed) saveLibrary();
  }

  async function playTrack(track) {
    if (!track) return;
    // 先停下上一首，避免旧链接的加载错误干扰新曲目的解析
    try { dom['audio'].pause(); } catch (e) { /* ignore */ }
    state.currentTrack = track;
    // 播放历史：登录后异步上报，未登录时 Account 内部直接跳过
    if (window.Account) { try { Account.play(track); } catch (e) { /* ignore */ } }
    // 切歌时进度条归零，否则会短暂显示上一首的播放位置
    dom['progress'].value = 0;
    dom['time-current'].textContent = '00:00';
    dom['time-total'].textContent = '00:00';
    // 先更新界面再解析链接：解析可能要几秒，否则点了「下一首」看起来毫无反应
    updatePlayerUI();
    renderLyrics();
    dom['search-status'].textContent = '正在解析播放链接…';

    await ensureDetails(track);
    updatePlayerUI();
    if (!track.audioUrl) {
      toast('该曲目暂无可用链接，请重新搜索后播放');
      dom['search-status'].textContent = '该曲目无可用播放链接';
      return;
    }
    dom['audio'].src = track.audioUrl;
    dom['audio'].play().then(() => {
      state.isPlaying = true;
      updatePlayBtn();
      // 状态栏展示"当前消息"：切歌就显示正在播放，直到下一次搜索再切换
      dom['search-status'].textContent = `正在播放 · ${track.title || ''}`;
    }).catch(e => {
      state.isPlaying = false;
      updatePlayBtn();
      toast('播放失败：' + (e.message || '浏览器拦截或链接不可用'));
    });
    renderLyrics();
    // 切歌后立刻定位到当前行，不等 timeupdate（否则高亮行可能还在可视区外）
    highlightLyric(dom['audio'].currentTime || 0);
  }

  function currentList() {
    if (state.context.type === 'results') return state.results;
    if (state.context.type === 'favorites') return state.favorites;
    const p = state.playlists.find(x => x.id === state.context.id);
    return p ? p.tracks : [];
  }

  function playAt(index) {
    const list = currentList();
    if (!list.length) return;
    let i = (index + list.length) % list.length;
    state.context.type = state.context.type || 'results';
    playTrack(list[i]);
  }

  function playNext(direction) {
    let list = currentList();
    // 兜底：上下文指向的列表是空的（比如切过 tab），但搜索结果里有歌，就用搜索结果
    if (!list.length) list = state.results;
    if (!list.length) return;
    if (!state.currentTrack) { playAt(0); return; }
    const idx = list.findIndex(t => t.uid === state.currentTrack.uid);
    if (state.playMode === 'single' && direction === 1) {
      dom['audio'].currentTime = 0;
      dom['audio'].play().catch(() => {});
      return;
    }
    let next;
    if (state.playMode === 'shuffle') {
      do { next = Math.floor(Math.random() * list.length); } while (list.length > 1 && next === idx);
    } else {
      next = idx + direction;
    }
    playAt(next);
  }

  function updatePlayerUI() {
    const t = state.currentTrack;
    if (!t) return;
    dom['track-title'].textContent = t.title || '未知歌曲';
    dom['track-artist'].textContent = t.artist || '未知歌手';
    dom['track-source'].textContent = `${t.sourceType === 'ncm' ? '自有 NCM · ' : ''}${sourceName(t.source)}`;
    const COVER_FALLBACK = 'assets/cat-cover.jpg';
    const img = dom['cover-img'];
    // 各源封面经常被盗链挡住，加载失败就回退到默认封面，不要留破损图
    img.onerror = function () {
      if (this.src.indexOf('cat-cover') === -1) this.src = COVER_FALLBACK;
    };
    img.src = t.cover || COVER_FALLBACK;
    const pill = dom['quality-pill'];
    if (t.qualityLabel) { pill.textContent = t.qualityLabel; pill.hidden = false; }
    else pill.hidden = true;
    dom['fav-btn'].classList.toggle('active', isFavorite(t));
    renderList();
  }

  function updatePlayBtn() {
    dom['play-btn'].innerHTML = `<svg><use href="#i-${state.isPlaying ? 'pause' : 'play'}"/></svg>`;
  }

  function togglePlay() {
    const a = dom['audio'];
    if (!a.src) { toast('先选一首歌'); return; }
    if (a.paused) a.play().then(() => { state.isPlaying = true; updatePlayBtn(); }).catch(() => {});
    else { a.pause(); state.isPlaying = false; updatePlayBtn(); }
  }

  /* ---------- lyrics ---------- */
  function parseLRC(txt) {
    if (!txt) return [];
    const lines = [];
    txt.split(/\r?\n/).forEach(line => {
      const m = line.match(/\[(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?\]/);
      if (!m) return;
      const min = +m[1], sec = +m[2], frac = m[3] ? +(`0.${m[3]}`) : 0;
      const time = min * 60 + sec + frac;
      const text = line.replace(/\[[^\]]+\]/g, '').trim();
      if (text) lines.push({ time, text });
    });
    return lines.sort((a, b) => a.time - b.time);
  }

  function renderLyrics() {
    const t = state.currentTrack;
    state.lyricLines = parseLRC(t && t.lrc);
    state.lyricIndex = -1;
    if (!state.lyricLines.length) {
      dom['lyrics'].innerHTML = '<div class="lyrics-empty">暂无歌词</div>';
      dom['lyrics'].scrollTop = 0;
      return;
    }
    dom['lyrics'].innerHTML = state.lyricLines
      .map((l, i) => `<div class="lyric-line" data-i="${i}">${escapeHTML(l.text)}</div>`).join('');
    // 换歌时把滚动位置归零，否则会沿用上一首的滚动位置，停在中间且看不到开头
    dom['lyrics'].scrollTop = 0;
  }

  function highlightLyric(time) {
    if (!state.lyricLines.length) return;
    let idx = -1;
    for (let i = 0; i < state.lyricLines.length; i++) {
      if (state.lyricLines[i].time <= time + 0.25) idx = i; else break;
    }
    if (idx === state.lyricIndex) return;
    state.lyricIndex = idx;
    const box = dom['lyrics'];
    box.querySelectorAll('.lyric-line').forEach(el => el.classList.remove('active'));
    const active = box.querySelector(`.lyric-line[data-i="${idx}"]`);
    if (active) {
      active.classList.add('active');
      // 让当前行停在歌词框正中间（之前按 40% 算，且 offsetTop 参照错了容器）
      const target = active.offsetTop - (box.clientHeight - active.offsetHeight) / 2;
      box.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
    }
  }

  function escapeHTML(s) {
    return String(s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  /* ---------- 云端并集结果回填 ----------
   * 登录那一刻后端返回合并后的权威视图（本机 ∪ 云端，云端删过的不复活）。
   * 整体落回内存 + localStorage 再重渲染，用户看不到中间态。
   */
  function applyRemoteLibrary(favs, pls) {
    const reset = t => Object.assign({}, t, { audioUrl: null, detailsLoaded: false });
    state.favorites = (Array.isArray(favs) ? favs : []).map(reset);
    state.playlists = (Array.isArray(pls) ? pls : []).map(p => Object.assign({}, p, {
      tracks: (Array.isArray(p.tracks) ? p.tracks : []).map(reset)
    }));
    state.checked.clear();
    saveLibrary();
    renderList();
    updatePlayerUI();
  }

  /* ---------- favorites / playlists ---------- */
  function isFavorite(t) {
    return !!t && state.favorites.some(x => x.uid === t.uid);
  }
  function toggleFavorite() {
    const t = state.currentTrack;
    if (!t) { toast('先选一首歌'); return; }
    if (isFavorite(t)) {
      state.favorites = state.favorites.filter(x => x.uid !== t.uid);
      toast('已取消收藏');
    } else {
      state.favorites.unshift(serialize(t));
      toast('已收藏');
    }
    dom['fav-btn'].classList.toggle('active', isFavorite(t));
    saveLibrary();
    // 双写：本地已生效，云端后台补一次；未登录时无效
    if (window.Account) {
      try { if (isFavorite(t)) Account.favAdd(t); else Account.favRemove(t.uid); }
      catch (e) { /* ignore */ }
    }
    if (state.context.type === 'favorites') renderList();
  }

  function addCheckedToPlaylist() {
    const list = currentList();
    const selected = list.filter(t => state.checked.has(t.uid));
    if (!selected.length) { toast('先勾选歌曲'); return; }
    if (!state.playlists.length) { toast('请先创建一个歌单'); return; }
    const name = prompt('加入哪个歌单？现有：' + state.playlists.map(p => p.name).join(' / '));
    if (!name) return;
    const p = state.playlists.find(x => x.name === name);
    if (!p) { toast('没有这个歌单'); return; }
    selected.forEach(t => {
      if (!p.tracks.some(x => x.uid === t.uid)) p.tracks.push(serialize(t));
    });
    saveLibrary();
    if (window.Account) { try { Account.playlistUpsert(p); } catch (e) { /* ignore */ } }
    toast(`已加入 ${selected.length} 首到「${name}」`);
    state.checked.clear();
  }

  function exportLibrary() {
    const payload = {
      app: 'catmusic', version: 1, exportedAt: new Date().toISOString(),
      favorites: state.favorites, playlists: state.playlists
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `catmusic-library-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function importLibrary(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = JSON.parse(reader.result);
        if (!data || !Array.isArray(data.favorites) || !Array.isArray(data.playlists)) throw new Error('格式不对');
        state.favorites = data.favorites;
        state.playlists = data.playlists;
        saveLibrary();
        renderList();
        toast('导入成功');
      } catch (e) { toast('导入失败：' + e.message); }
    };
    reader.readAsText(file, 'utf-8');
  }

  /* ---------- render list ---------- */
  let activeTab = 'results';
  function switchTab(tab) {
    activeTab = tab;
    dom['tabs'].querySelectorAll('.tab').forEach(el => el.classList.toggle('active', el.dataset.tab === tab));
    dom['playlist-create'].hidden = tab !== 'playlists';
    renderList();
  }

  function listForTab() {
    if (activeTab === 'results') return state.results;
    if (activeTab === 'favorites') return state.favorites;
    return null;
  }

  function renderList() {
    if (activeTab === 'playlists') { renderPlaylists(); return; }
    const list = listForTab() || [];
    dom['list-count'].textContent = `${list.length} 首`;
    if (!list.length) {
      dom['track-list'].innerHTML = '<div class="list-empty">这里还没有歌曲</div>';
      return;
    }
    dom['track-list'].innerHTML = list.map((t, i) => {
      const playing = state.currentTrack && state.currentTrack.uid === t.uid;
      const checked = state.checked.has(t.uid);
      const q = t.qualityLabel ? `<span class="track-tag">${escapeHTML(t.qualityLabel)}</span>` : '';
      return `<div class="track-item ${playing ? 'playing' : ''}" data-uid="${escapeHTML(t.uid)}">
        <input type="checkbox" ${checked ? 'checked' : ''} data-check="${escapeHTML(t.uid)}">
        <span class="track-idx">${i + 1}</span>
        <div class="track-info">
          <span class="t">${escapeHTML(t.title || '未知')}</span>
          <span class="a">${escapeHTML(t.artist || '未知')} · ${t.sourceType === 'ncm' ? 'NCM ' : ''}${sourceName(t.source)}</span>
        </div>
        ${q}
        <div class="track-actions">
          <button class="mini-btn" data-play="${escapeHTML(t.uid)}" title="播放">▶</button>
          <button class="mini-btn" data-fav="${escapeHTML(t.uid)}" title="收藏">${isFavorite(t) ? '♥' : '♡'}</button>
        </div>
      </div>`;
    }).join('');
  }

  function renderPlaylists() {
    dom['list-count'].textContent = `${state.playlists.length} 个歌单`;
    if (!state.playlists.length) {
      dom['track-list'].innerHTML = '<div class="list-empty">还没有自建歌单，在下面创建一个</div>';
      return;
    }
    dom['track-list'].innerHTML = state.playlists.map(p => `
      <div class="playlist-row">
        <div><strong>${escapeHTML(p.name)}</strong><div class="a" style="color:var(--ink-2);font-size:11px">${p.tracks.length} 首</div></div>
        <div style="display:flex;gap:6px">
          <button class="mini-btn" data-pl-play="${escapeHTML(p.id)}" title="播放">▶</button>
          <button class="mini-btn" data-pl-del="${escapeHTML(p.id)}" title="删除">✕</button>
        </div>
      </div>`).join('');
  }

  /* ---------- settings ---------- */
  function openSettings() {
    dom['ncm-base'].value = state.ncmBase;
    dom['ncm-level'].value = state.ncmLevel;
    dom['backend-base'].value = state.backendBase;
    dom['backend-all-sources'].checked = state.backendAllSources;
    dom['settings-modal'].hidden = false;
  }
  function saveSettings() {
    state.ncmBase = dom['ncm-base'].value.trim().replace(/\/+$/, '');
    state.ncmLevel = dom['ncm-level'].value;
    state.backendBase = dom['backend-base'].value.trim().replace(/\/+$/, '');
    state.backendAllSources = dom['backend-all-sources'].checked;
    ncmApi.configure(state.ncmBase, state.ncmLevel);
    backendApi.configure(state.backendBase);
    saveConfig();
    dom['settings-modal'].hidden = true;
    updateSourceUI();
    checkBackend().then(ok => {
      dom['search-status'].textContent = ok
        ? `智能模式就绪 · 默认 ${state.backendAllSources ? state.backendAllList.length : state.backendDefaults.length} 个源（后端共 ${state.backendSources} 个可用）`
        : '智能模式 · 后端不可用，将使用公共聚合源';
    });
    toast('设置已保存');
  }
  function updateSourceUI() {
    dom['source-toggle'].querySelectorAll('.source-opt').forEach(el =>
      el.classList.toggle('active', el.dataset.mode === state.mode));
    if (state.mode === 'ncm') {
      dom['source-badge'].textContent = '自有 NCM';
    } else if (state.backendReady) {
      const n = state.backendAllSources
        ? (state.backendAllList.length || state.backendSources)
        : (state.backendDefaults.length || state.backendSources);
      dom['source-badge'].textContent = `智能 · 后端 ${n} 源`;
    } else {
      dom['source-badge'].textContent = '智能 · 公共源';
    }

    // 智能模式走后端时，公共源勾选框是无效的，改成展示实际在用的后端源
    const usingBackend = state.mode === 'auto' && state.backendReady;
    if (usingBackend) {
      const list = state.backendAllSources ? state.backendAllList : state.backendDefaults;
      dom['source-checks'].hidden = true;
      dom['source-label'].textContent = '当前音乐源';
      dom['active-sources'].hidden = false;

      // 源多时只展示前几个，其余折叠成 "…"，鼠标悬停看完整列表
      const MAX_SHOW = 6;
      const shown = list.slice(0, MAX_SHOW);
      const rest = list.length - shown.length;
      let html = shown.map(s => `<span>${escapeHTML(sourceName(s))}</span>`).join('');
      if (rest > 0) {
        const all = list.map(s => sourceName(s)).join('、');
        html += `<span class="more" title="${escapeHTML(all)}">+${rest} 个…</span>`;
      }
      html += `<small>后端共 ${state.backendSources} 个源可用，可在设置里开启「搜索全部可用源」</small>`;
      dom['active-sources'].innerHTML = html;
    } else {
      dom['source-checks'].hidden = false;
      dom['source-label'].textContent = '音乐源';
      dom['active-sources'].hidden = true;
      dom['active-sources'].innerHTML = '';
    }

    // ncm 模式只有网易云；公共源模式下按勾选走
    dom['source-checks'].querySelectorAll('input').forEach(el => {
      el.disabled = state.mode === 'ncm';
      if (state.mode === 'ncm' && el.dataset.source !== 'netease') el.checked = false;
    });
    const isHttps = location.protocol === 'https:';
    const isHttpUrl = /^http:\/\//i.test(state.ncmBase);
    dom['mixed-notice'].hidden = !(state.mode === 'ncm' && isHttps && isHttpUrl);
  }

  /* ---------- events ---------- */
  function bind() {
    dom['search-btn'].addEventListener('click', doSearch);
    dom['search-input'].addEventListener('keydown', e => { if (e.key === 'Enter') doSearch(); });
    dom['quality-select'].addEventListener('change', e => { state.quality = e.target.value; });
    dom['source-checks'].addEventListener('change', e => {
      state.enabledSources[e.target.dataset.source] = e.target.checked;
    });

    dom['source-toggle'].addEventListener('click', e => {
      const btn = e.target.closest('.source-opt');
      if (!btn) return;
      state.mode = btn.dataset.mode;
      saveConfig();
      updateSourceUI();
      toast(state.mode === 'ncm' ? '已切换到自有 NCM（仅网易云）' : '已切换到智能模式');
    });

    dom['play-btn'].addEventListener('click', togglePlay);
    dom['prev-btn'].addEventListener('click', () => playNext(-1));
    dom['next-btn'].addEventListener('click', () => playNext(1));
    dom['fav-btn'].addEventListener('click', toggleFavorite);
    dom['mode-btn'].addEventListener('click', () => {
      const modes = ['list', 'single', 'shuffle'];
      const labels = { list: '列表', single: '单曲', shuffle: '随机' };
      state.playMode = modes[(modes.indexOf(state.playMode) + 1) % modes.length];
      dom['mode-btn'].textContent = labels[state.playMode];
      toast('播放模式：' + labels[state.playMode]);
    });
    // 用 fetch blob + a[download] 触发保存，绕过弹窗拦截和 iframe 限制
    async function saveAs(url, filename) {
      const resp = await fetch(url, { signal: AbortSignal.timeout(180000) });
      if (!resp.ok) {
        let detail = '';
        try { detail = await resp.text(); } catch (e) { /* ignore */ }
        throw new Error('获取文件失败 ' + resp.status + (detail ? '：' + detail.slice(0, 80) : ''));
      }
      const blob = await resp.blob();
      // 上游经常返回一个几百字节的错误 JSON，这里拦下来避免存成坏文件
      if (blob.size < 1024) throw new Error('返回内容太小，可能是错误响应');
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objUrl), 30000);
    }
    function safeName(s) { return String(s || '音乐').replace(/[\\/:*?"<>|]/g, '_'); }
    function filenameFor(t) {
      return `${safeName(t.artist)} - ${safeName(t.title)}.${(t.extra && t.extra.ext) || 'mp3'}`;
    }

    /* 下载前先用 1KB Range 探一下，确认这个链接真能用。
     * 之前是 fetch 整个文件再存 blob，55MB 经常走到一半被网关掐断，
     * 结果后端明明下好了、前端却弹"下载失败"。
     */
    async function probeUrl(url, ms = 12000) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), ms);
      try {
        const r = await fetch(url, { headers: { Range: 'bytes=0-1023' }, signal: ctrl.signal });
        if (!r.ok && r.status !== 206) throw new Error('HTTP ' + r.status);
        const buf = await r.arrayBuffer();
        if (buf.byteLength < 64) throw new Error('返回内容异常');
      } finally {
        clearTimeout(timer);
      }
    }

    /* 同源链接交给浏览器原生下载：不占内存、不受 fetch 超时影响 */
    function nativeSave(url, filename) {
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
    }

    async function streamDownload(t, filename) {
      const base = state.backendBase || window.CAT_DEFAULT_BACKEND || '';
      const url = base + '/api/stream?uid=' + encodeURIComponent(t.uid);
      await probeUrl(url);
      nativeSave(url, filename);
    }

    async function taskDownload(t, filename) {
      const base = state.backendBase || window.CAT_DEFAULT_BACKEND || '';
      const res = await fetch(base + '/api/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uid: t.uid, source: t.source })
      });
      if (!res.ok) throw new Error('提交失败 ' + res.status);
      const task = await res.json();
      for (let i = 0; i < 120; i++) {          // 最长等 180 秒，FLAC 有几十 MB
        await new Promise(r => setTimeout(r, 1000));
        const sr = await fetch(base + '/api/task/' + task.task_id);
        const s = await sr.json();
        if (s.status === 'done' && s.file_url) {
          const url = base + s.file_url;
          await probeUrl(url, 20000);
          nativeSave(url, filename);
          return;
        }
        if (s.status === 'failed') throw new Error(s.error || '服务端下载失败');
      }
      throw new Error('服务端下载超时');
    }

    dom['download-btn'].addEventListener('click', async () => {
      const t = state.currentTrack;
      if (!t) { toast('先选一首歌'); return; }
      const btn = dom['download-btn'];
      btn.disabled = true;

      try {
        if (state.mode === 'auto' && state.backendReady) {
          toast('正在准备下载…');

          // 1) 先试当前源
          try {
            await streamDownload(t, filenameFor(t));
            toast('已开始下载');
            return;
          } catch (e) { console.warn('download: 当前源失败', e); }

          // 2) 换源重解析后再试
          toast('当前源下载失败，正在换源重试…');
          if (await reResolveBackend(t)) {
            try {
              await streamDownload(t, filenameFor(t));
              toast('已换源下载');
              return;
            } catch (e) { console.warn('download: 换源后仍失败', e); }
          }

          // 3) 最后交给服务端下载任务（服务端会自己重试）
          toast('改用服务端下载…');
          await taskDownload(t, filenameFor(t));
          toast('已开始下载');
        } else {
          // 公共源/NCM/后端未就绪：跨域链接只能用 blob 方式存
          await ensureDetails(t);
          if (!t.audioUrl) throw new Error('没有可用的下载链接');
          toast('正在下载…');
          await saveAs(t.audioUrl, filenameFor(t));
          toast('下载完成');
        }
      } catch (e) {
        toast('下载失败：' + (e.message || '未知错误'));
      } finally {
        btn.disabled = false;
      }
    });

    dom['audio'].addEventListener('timeupdate', () => {
      const a = dom['audio'];
      dom['time-current'].textContent = fmtTime(a.currentTime);
      dom['time-total'].textContent = fmtTime(a.duration);
      if (a.duration) dom['progress'].value = (a.currentTime / a.duration) * 100;
      highlightLyric(a.currentTime);
    });
    dom['audio'].addEventListener('ended', () => playNext(1));
    // 音频加载失败（B站等返回 m3u8/视频流时 <audio> 播不了）：提示并自动跳过，
    // 连续失败 3 次就停下，避免整列表都是坏链接时不停空转
    let audioFailStreak = 0;
    let audioRetriedFor = null;   // 记录已为重试过的曲目，避免无限重试
    dom['audio'].addEventListener('error', () => {
      const a = dom['audio'];
      const t = state.currentTrack;
      if (!t) return;
      // 还在解析中（没拿到链接），此时的错误来自上一首的旧 src，忽略
      if (!t.audioUrl) return;

      // 已经播起来了（或缓冲够播放）就忽略：切歌瞬间旧链接的残留错误会在这儿冒出来，
      // 以前会把正常播放的歌误判成失败并弹提示。
      if (!a.paused && (a.currentTime > 0 || a.readyState >= 3)) return;

      // 错误来自上一首的旧链接（src 与当前曲目对不上），同样忽略
      if (a.src && !a.src.includes(String(t.audioUrl).slice(-40))) return;

      state.isPlaying = false;
      updatePlayBtn();

      // 先给后端源一次自愈机会：链接可能只是个坏缓存，重解析后往往就能播
      if (t.sourceType === 'backend' && audioRetriedFor !== t.uid) {
        audioRetriedFor = t.uid;
        toast('播放失败，正在重新解析…');
        t.detailsLoaded = false;
        t.audioUrl = null;
        ensureDetails(t).then(() => {
          if (t.audioUrl) {
            dom['audio'].src = t.audioUrl;
            dom['audio'].play().catch(() => {});
            toast('已重新解析，继续播放');
          } else {
            audioFailStreak++;
            if (audioFailStreak >= 3) { toast('连续多首无法播放，已停止自动切换'); return; }
            toast('这首确实播不了，跳过');
            setTimeout(() => playNext(1), 600);
          }
        });
        return;
      }

      audioFailStreak++;
      if (audioFailStreak >= 3) {
        toast('连续多首无法播放，已停止自动切换');
        return;
      }
      toast('这首播放不了，自动跳下一首');
      setTimeout(() => playNext(1), 600);
    });
    dom['audio'].addEventListener('playing', () => { audioFailStreak = 0; audioRetriedFor = null; });

    /* 有些源（如波点）元数据标着 4:29，实际只给 30 秒试听。
     * 靠声明时长判断不了，只能等拿到真实时长后发现不对，再换源重解析一次。
     */
    dom['audio'].addEventListener('loadedmetadata', () => {
      const a = dom['audio'];
      const t = state.currentTrack;
      if (!t || t.sourceType !== 'backend') return;
      if (!isFinite(a.duration) || a.duration <= 0) return;
      if (a.duration >= 55) return;             // 时长正常
      if (t._clipRetried) return;               // 只换一次，避免来回折腾
      const declared = parseDuration(t.duration);
      if (declared !== null && declared < 60) return;   // 本来就标称短片，不算异常
      t._clipRetried = true;
      const backup = t.audioUrl;
      toast('这首只有试听片段，正在换完整版…');
      a.pause();
      t.audioUrl = null;
      t.detailsLoaded = false;
      reResolveBackend(t).then(ok => {
        if (ok && t.audioUrl) {
          a.src = t.audioUrl;
          a.play().catch(() => {});
          toast('已换成完整版');
        } else if (backup) {
          t.audioUrl = backup;
          a.src = backup;
          a.play().catch(() => {});
          toast('只找到试听版，先放这段');
        }
      });
    });
    dom['audio'].addEventListener('play', () => { state.isPlaying = true; updatePlayBtn(); });
    dom['audio'].addEventListener('pause', () => { state.isPlaying = false; updatePlayBtn(); });
    dom['progress'].addEventListener('input', e => {
      const a = dom['audio'];
      if (a.duration) a.currentTime = (e.target.value / 100) * a.duration;
    });

    dom['tabs'].addEventListener('click', e => {
      const tab = e.target.closest('.tab');
      if (tab) switchTab(tab.dataset.tab);
    });

    dom['track-list'].addEventListener('click', async e => {
      const play = e.target.closest('[data-play]');
      if (play) {
        const t = findTrack(play.dataset.play);
        if (t) { state.context.type = activeTab === 'results' ? 'results' : 'favorites'; playTrack(t); }
        return;
      }
      const fav = e.target.closest('[data-fav]');
      if (fav) {
        const t = findTrack(fav.dataset.fav);
        if (t) {
          if (isFavorite(t)) state.favorites = state.favorites.filter(x => x.uid !== t.uid);
          else state.favorites.unshift(serialize(t));
          saveLibrary(); renderList(); updatePlayerUI();
          if (window.Account) {
            try { if (isFavorite(t)) Account.favAdd(t); else Account.favRemove(t.uid); }
            catch (e) { /* ignore */ }
          }
        }
        return;
      }
      const plPlay = e.target.closest('[data-pl-play]');
      if (plPlay) {
        const p = state.playlists.find(x => x.id === plPlay.dataset.plPlay);
        if (p) { state.context = { type: 'playlist', id: p.id }; playAt(0); }
        return;
      }
      const plDel = e.target.closest('[data-pl-del]');
      if (plDel) {
        state.playlists = state.playlists.filter(x => x.id !== plDel.dataset.plDel);
        saveLibrary(); renderList(); toast('歌单已删除');
        if (window.Account) {
          try { Account.playlistDelete(plDel.dataset.plDel); } catch (e) { /* ignore */ }
        }
      }
    });
    dom['track-list'].addEventListener('change', e => {
      const cb = e.target.closest('[data-check]');
      if (!cb) return;
      if (cb.checked) state.checked.add(cb.dataset.check);
      else state.checked.delete(cb.dataset.check);
    });

    dom['play-all'].addEventListener('click', () => {
      const list = currentList();
      if (!list.length) { toast('列表是空的'); return; }
      playAt(0);
    });
    dom['add-to-playlist'].addEventListener('click', addCheckedToPlaylist);
    dom['export-btn'].addEventListener('click', exportLibrary);
    dom['import-btn'].addEventListener('click', () => dom['import-file'].click());
    dom['import-file'].addEventListener('change', e => {
      if (e.target.files[0]) importLibrary(e.target.files[0]);
      e.target.value = '';
    });
    dom['playlist-add'].addEventListener('click', () => {
      const name = dom['playlist-name'].value.trim();
      if (!name) { toast('请输入歌单名'); return; }
      if (state.playlists.some(p => p.name === name)) { toast('歌单已存在'); return; }
      state.playlists.push({ id: 'pl-' + Date.now(), name, tracks: [] });
      dom['playlist-name'].value = '';
      saveLibrary(); renderList(); toast('歌单已创建');
      if (window.Account) {
        try { Account.playlistUpsert(state.playlists[state.playlists.length - 1]); } catch (e) { /* ignore */ }
      }
    });

    dom['limit-select'].addEventListener('change', e => { state.limit = +e.target.value; });
    dom['settings-btn'].addEventListener('click', openSettings);
    dom['settings-close'].addEventListener('click', () => { dom['settings-modal'].hidden = true; });
    dom['settings-save'].addEventListener('click', saveSettings);
    dom['settings-reset'].addEventListener('click', () => {
      dom['ncm-base'].value = '';
      dom['ncm-level'].value = 'higher';
      dom['backend-base'].value = '';
      dom['backend-all-sources'].checked = false;
    });
    dom['notice-detail'].addEventListener('click', e => { e.preventDefault(); openSettings(); });
    dom['settings-modal'].addEventListener('click', e => {
      if (e.target === dom['settings-modal']) dom['settings-modal'].hidden = true;
    });
  }

  function findTrack(uid) {
    return state.results.find(t => t.uid === uid) ||
      state.favorites.find(t => t.uid === uid) ||
      state.playlists.flatMap(p => p.tracks).find(t => t.uid === uid);
  }

  /* ---------- init ---------- */
  loadConfig();
  loadLibrary();
  bind();
  // 账号模块（可选登录）：未登录时它什么都不做，登录后在后台做一次并集
  if (window.Account) {
    Account.init({
      getLibrary: () => ({ favorites: state.favorites, playlists: state.playlists }),
      onMerged: applyRemoteLibrary,
      // 设置同步（登录后拉云端覆盖本机；本机改动推云端；首次登录用本机值作初始值）
      getConfig: exportConfig,
      onConfig: applyConfig,
      onConfigReset: resetConfig,
      toast: toast
    });
  }
  updateSourceUI();
  updatePlayBtn();
  renderList();
  if (state.mode === 'auto') {
    checkBackend().then(ok => {
      updateSourceUI();
      dom['search-status'].textContent = ok
        ? `智能模式就绪 · 默认 ${state.backendAllSources ? state.backendAllList.length : state.backendDefaults.length} 个源（后端共 ${state.backendSources} 个可用）`
        : '智能模式 · 后端未连接，将使用公共聚合源';
    });
  } else if (state.ncmBase) {
    dom['search-status'].textContent = '就绪 · 自有 NCM 已配置';
  }
})();
