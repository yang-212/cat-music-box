/*
 * 喵音盒 · 数据源适配层
 * 把「公共聚合 API」和「自有 NCM API」统一成两个方法：
 *   search(keyword, source, limit, page) -> track[]
 *   resolve(track)                       -> 补全 audioUrl / lrc / cover
 * 上层 app.js 只认这两个方法，不关心底层是谁。
 */
(function (global) {
  'use strict';

  const JOOX_TOKEN = 'f84ao9lMF_q7husBWRfgUw';
  const JOOX_BR = 4;
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36';

  async function getJSON(url, opts) {
    // 浏览器禁止脚本设置 User-Agent，自定义它会导致 CORS 预检失败。
    // 只传业务必需的头，让浏览器自动带自己的 UA。
    const res = await fetch(url, {
      ...(opts || {}),
      headers: (opts && opts.headers) ? opts.headers : {}
    });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('json')) return res.json();
    return res.text();
  }

  function queryParam(rawUrl, key) {
    if (!rawUrl) return '';
    try { return new URL(rawUrl, location.href).searchParams.get(key) || ''; }
    catch (e) {
      const m = String(rawUrl).match(new RegExp('[?&]' + key + '=([^&]+)'));
      return m ? decodeURIComponent(m[1]) : '';
    }
  }

  function inferQuality(url) {
    if (!url) return { tag: null, label: '' };
    const base = url.split('?')[0].toLowerCase();
    const m = base.match(/\.([a-z0-9]+)$/);
    const ext = m ? m[1] : '';
    if (['flac', 'wav', 'ape', 'alac', 'aiff'].includes(ext)) {
      return { tag: 'lossless', label: 'LOSSLESS' };
    }
    return { tag: '320k', label: '320K' };
  }

  function mkTrack(fields) {
    return {
      uid: fields.uid,
      source: fields.source,
      sourceType: fields.sourceType || 'public',
      displayIndex: fields.displayIndex || 1,
      keyword: fields.keyword || '',
      songid: fields.songid || '',
      title: fields.title || '',
      artist: fields.artist || '',
      album: fields.album || '',
      cover: fields.cover || null,
      audioUrl: fields.audioUrl || null,
      lrc: fields.lrc || null,
      lrcUrl: fields.lrcUrl || null,
      detailsLoaded: false,
      quality: null,
      qualityLabel: null,
      extra: fields.extra || {}
    };
  }

  /* ================= 公共聚合 API ================= */
  const publicApi = {
    name: '公共聚合源',

    async search(keyword, source, limit, page) {
      switch (source) {
        case 'netease': return this._netease(keyword, page || 1, limit);
        case 'qq':      return this._qq(keyword, limit);
        case 'kuwo':    return this._kuwo(keyword, limit);
        case 'joox':    return this._joox(keyword, limit);
        default: return [];
      }
    },

    async _netease(kw, page, num) {
      const reqLimit = Math.max(1, page) * Math.max(1, num);
      const url = `https://api.qijieya.cn/meting/?type=search&id=${encodeURIComponent(kw)}&limit=${reqLimit}&server=netease`;
      try {
        const json = await getJSON(url);
        if (!Array.isArray(json)) return [];
        return json.map((it, idx) => {
          const id = queryParam(it.url, 'id') || `${kw}-${idx + 1}`;
          return mkTrack({
            uid: `pub-netease-${id}`, source: 'netease', sourceType: 'public',
            displayIndex: idx + 1, keyword: kw, songid: id,
            title: it.name || '', artist: it.artist || '',
            cover: it.pic || null, audioUrl: it.url || null, lrcUrl: it.lrc || null
          });
        });
      } catch (e) { console.warn('[public] netease search', e); return []; }
    },

    async _qq(kw, limit) {
      const url = `https://tang.api.s01s.cn/music_open_api.php?msg=${encodeURIComponent(kw)}&type=json`;
      try {
        const json = await getJSON(url);
        const data = Array.isArray(json) ? json : (Array.isArray(json && json.data) ? json.data : []);
        return data.slice(0, limit).filter(it => it.song_mid).map((it, idx) => mkTrack({
          uid: `pub-qq-${it.song_mid}`, source: 'qq', sourceType: 'public',
          displayIndex: idx + 1, keyword: kw,
          songid: it.song_mid,
          title: it.song_title || '', artist: it.singer_name || '',
          extra: { mid: it.song_mid, pay: it.pay || null }
        }));
      } catch (e) { console.warn('[public] qq search', e); return []; }
    },

    async _kuwo(kw, limit) {
      const url = `https://oiapi.net/api/Kuwo?msg=${encodeURIComponent(kw)}&page=1&limit=${encodeURIComponent(limit)}`;
      try {
        const json = await getJSON(url);
        // 接口结构可能变化：data 直接是数组，或 data.items / data.data
        let data = [];
        if (json && Array.isArray(json.data)) data = json.data;
        else if (json && json.data && Array.isArray(json.data.items)) data = json.data.items;
        else if (json && json.data && Array.isArray(json.data.data)) data = json.data.data;
        return data.filter(it => (it.rid || '').toString()).slice(0, limit).map((it, idx) => mkTrack({
          uid: `pub-kuwo-${it.rid}`, source: 'kuwo', sourceType: 'public',
          displayIndex: idx + 1, keyword: kw, songid: String(it.rid),
          title: it.song || '', artist: it.singer || '', album: it.album || '',
          cover: it.picture || null
        }));
      } catch (e) { console.warn('[public] kuwo search', e); return []; }
    },

    async _joox(kw, limit) {
      const url = `https://apicx.asia/api/joox_music?msg=${encodeURIComponent(kw)}&token=${encodeURIComponent(JOOX_TOKEN)}&br=${JOOX_BR}`;
      try {
        const json = await getJSON(url);
        const songs = json && json.code === 200 && json.data && Array.isArray(json.data.songs) ? json.data.songs : [];
        return songs.slice(0, limit).map((it, idx) => {
          const mid = it.songmid || '';
          const id = it['歌曲ID'] || mid || idx + 1;
          return mkTrack({
            uid: `pub-joox-${mid || id}`, source: 'joox', sourceType: 'public',
            displayIndex: idx + 1, keyword: kw, songid: id,
            title: it['歌曲名称'] || '', artist: it['歌手'] || '', album: it['专辑'] || '',
            lrc: it['歌词内容'] || null,
            extra: { mid, jooxIndex: idx + 1 }
          });
        });
      } catch (e) { console.warn('[public] joox search', e); return []; }
    },

    async resolve(track) {
      if (track.source === 'netease') {
        if (track.songid && !track.audioUrl) {
          track.audioUrl = `https://api.qijieya.cn/meting/?server=netease&type=url&id=${encodeURIComponent(track.songid)}`;
        }
        if (track.songid && !track.lrcUrl) {
          track.lrcUrl = `https://api.qijieya.cn/meting/?server=netease&type=lrc&id=${encodeURIComponent(track.songid)}`;
        }
        if (track.audioUrl) {
          const q = inferQuality(track.audioUrl);
          track.quality = q.tag; track.qualityLabel = q.label;
        }
        if (!track.lrc && track.lrcUrl) {
          try {
            const res = await fetch(track.lrcUrl);
            const ct = (res.headers.get('content-type') || '').toLowerCase();
            if (ct.includes('json')) {
              const j = await res.json();
              track.lrc = (typeof j === 'string' ? j : null) || j.lrc || j.lyric ||
                j.data && j.data.lrc || j.data && j.data.lyric ||
                (typeof j.data === 'string' ? j.data : null) || track.lrc || null;
            } else {
              track.lrc = await res.text();
            }
          } catch (e) { console.warn('[public] netease lyric', e); }
        }
      } else if (track.source === 'qq') {
        const msg = (track.keyword || `${track.title} ${track.artist}`).trim();
        const mid = track.extra.mid || track.songid;
        if (!mid) return;
        const url = `https://tang.api.s01s.cn/music_open_api.php?msg=${encodeURIComponent(msg)}&type=json&mid=${encodeURIComponent(mid)}`;
        try {
          const d = await getJSON(url);
          if (!d || !d.song_mid) return;
          track.title = d.song_title || d.song_name || track.title;
          track.artist = d.singer_name || track.artist;
          track.album = d.album_name || d.album_title || track.album;
          track.cover = d.album_pic || d.singer_pic || track.cover;
          const pick = () =>
            d.song_play_url_sq || d.song_play_url_pq || d.song_play_url_accom ||
            d.song_play_url_hq || d.song_play_url_standard || d.song_play_url_fq || d.song_play_url;
          track.audioUrl = pick() || track.audioUrl;
          track.lrc = d.song_lyric || d.lyric || track.lrc;
          const q = inferQuality(track.audioUrl);
          track.quality = q.tag; track.qualityLabel = q.label;
        } catch (e) { console.warn('[public] qq detail', e); return; }
      } else if (track.source === 'kuwo') {
        const n = track.displayIndex || 1;
        const url = `https://oiapi.net/api/Kuwo?msg=${encodeURIComponent(track.keyword)}&n=${n}&br=1`;
        try {
          let d = await getJSON(url);
          if (!d) return;
          // 详情接口同样可能包 data
          if (d.data && typeof d.data === 'object' && !d.url) d = d.data;
          if (d.items && Array.isArray(d.items)) d = d.items[0] || d;
          track.audioUrl = d.url || track.audioUrl;
          track.lrc = d.lyric || d.lrc || d.lyrics || track.lrc;
          track.cover = d.picture || track.cover;
          const qt = `${d.level || ''} ${d.format || ''}`.toLowerCase();
          if (/lossless|无损|flac|wav|ape|alac|sq/.test(qt)) {
            track.quality = 'lossless'; track.qualityLabel = 'LOSSLESS';
          } else {
            const q = inferQuality(track.audioUrl);
            track.quality = q.tag; track.qualityLabel = q.label;
          }
        } catch (e) { console.warn('[public] kuwo detail', e); return; }
      } else if (track.source === 'joox') {
        const n = track.extra.jooxIndex || track.displayIndex || 1;
        const url = `https://apicx.asia/api/joox_music?msg=${encodeURIComponent(track.keyword)}&n=${n}&token=${encodeURIComponent(JOOX_TOKEN)}&br=${JOOX_BR}`;
        try {
          const d = await getJSON(url);
          const links = d && d['播放链接'] || {};
          const order = ['无损FLAC','MP3 320','OGG 320','MP3 128','AAC 192','AAC 96'];
          // 不再做 HEAD/Range 探测：自定义请求头会触发 CORS 预检失败。
          // 直接按音质优先级取第一个存在的链接，让播放器自己判断能否播放。
          for (const k of order) {
            if (links[k]) { track.audioUrl = links[k]; break; }
          }
          track.lrc = d['歌词内容'] || track.lrc;
          const q = inferQuality(track.audioUrl);
          track.quality = q.tag; track.qualityLabel = q.label;
        } catch (e) { console.warn('[public] joox detail', e); }
      }
      track.detailsLoaded = true;
    }
  };

  async function probe(url) {
    for (const method of ['HEAD', 'GET']) {
      try {
        const res = await fetch(url, {
          method,
          headers: method === 'GET' ? { Range: 'bytes=0-0' } : {},
          mode: 'cors'
        });
        if (res.ok || res.status === 206) return true;
      } catch (e) { /* try next */ }
    }
    return false;
  }

  /* ================= 自有 NCM API =================
   * 兼容 NeteaseCloudMusicApi 的接口约定：
   *   GET {base}/search?keywords=xxx&limit=30
   *   GET {base}/song/url/v1?id=xxx&level=xxx
   *   GET {base}/lyric?id=xxx
   *   GET {base}/song/detail?ids=xxx
   */
  const ncmApi = {
    name: '自有 NCM',
    base: '',
    level: 'higher',

    configure(base, level) {
      this.base = (base || '').replace(/\/+$/, '');
      this.level = level || 'higher';
    },
    ready() { return !!this.base; },
    _url(path) { return this.base + path; },

    async search(keyword, source, limit) {
      if (source !== 'netease') return [];
      if (!this.ready()) throw new Error('尚未配置自有 NCM 地址，请在右上角设置中填写。');
      const url = this._url(`/search?keywords=${encodeURIComponent(keyword)}&limit=${encodeURIComponent(limit)}`);
      try {
        const json = await getJSON(url);
        const songs = json && json.result && Array.isArray(json.result.songs) ? json.result.songs : [];
        return songs.slice(0, limit).map((it, idx) => {
          const artists = (it.artists || it.ar || []).map(a => a.name).join(' / ');
          const album = (it.album || it.al) || {};
          return mkTrack({
            uid: `ncm-${it.id}`, source: 'netease', sourceType: 'ncm',
            displayIndex: idx + 1, keyword, songid: String(it.id),
            title: it.name || '', artist: artists, album: album.name || '',
            cover: album.picUrl || album.artistImgUrl || null,
            extra: { songId: it.id }
          });
        });
      } catch (e) {
        console.warn('[ncm] search', e);
        throw new Error('自有 NCM 请求失败：' + (e.message || '网络或跨域问题'));
      }
    },

    async resolve(track) {
      if (track.sourceType !== 'ncm') return;
      const id = track.extra.songId || track.songid;
      if (!id) return;

      const urlUrl = this._url(`/song/url/v1?id=${encodeURIComponent(id)}&level=${encodeURIComponent(this.level)}`);
      try {
        const uj = await getJSON(urlUrl);
        const d = uj && uj.data && Array.isArray(uj.data) ? uj.data[0] : (uj && uj.data);
        if (d && d.url) {
          track.audioUrl = d.url;
          if (d.type) {
            track.quality = 'ncm';
            track.qualityLabel = String(d.type).toUpperCase();
          }
        }
      } catch (e) { console.warn('[ncm] song/url', e); }

      const lrcUrl = this._url(`/lyric?id=${encodeURIComponent(id)}`);
      try {
        const lj = await getJSON(lrcUrl);
        track.lrc = lj && lj.lrc && lj.lrc.lyric || track.lrc;
      } catch (e) { console.warn('[ncm] lyric', e); }

      if (!track.cover) {
        try {
          const dj = await getJSON(this._url(`/song/detail?ids=${encodeURIComponent(id)}`));
          const s = dj && dj.songs && dj.songs[0];
          if (s && s.al && s.al.picUrl) track.cover = s.al.picUrl;
        } catch (e) { /* optional */ }
      }
      track.detailsLoaded = true;
    }
  };

  /* ================= 自建 musicdl 后端 =================
   * 部署在 Hugging Face Spaces / 任意服务器的 FastAPI 服务。
   * 前端同源部署时 base 为空字符串；跨域部署时填完整地址。
   */
  const backendApi = {
    name: 'musicdl 后端',
    base: '',
    configuredSources: null,

    configure(base) {
      this.base = (base || window.CAT_DEFAULT_BACKEND || '').replace(/\/+$/, '');
    },
    ready() { return true; },
    _url(path) { return (this.base || window.CAT_DEFAULT_BACKEND || '') + path; },

    async loadSources() {
      try {
        const j = await getJSON(this._url('/api/sources'));
        this.configuredSources = j && j.sources ? j.sources : [];
        return j;
      } catch (e) { return null; }
    },

    async search(keyword, sources, limit) {
      const body = { keyword, limit_per_source: limit };
      if (Array.isArray(sources) && sources.length) body.sources = sources;
      const res = await fetch(this._url('/api/search'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (!res.ok) {
        let msg = `后端返回 ${res.status}`;
        try { const j = await res.json(); msg = j.detail || msg; } catch (e) { /* ignore */ }
        throw new Error(msg);
      }
      const json = await res.json();
      return (json.songs || []).map((it, idx) => mkTrack({
        uid: it.uid,
        source: it.source,
        sourceType: 'backend',
        displayIndex: idx + 1,
        keyword,
        songid: it.uid,
        title: it.title,
        artist: it.artist,
        album: it.album,
        cover: it.cover,
        audioUrl: null,
        lrc: it.lyric || null,
        extra: {
          ext: it.ext,
          fileSize: it.file_size,
          duration: it.duration,
          protocol: it.protocol,
          hasUrl: it.has_url
        }
      }));
    },

    async resolve(track) {
      try {
        const res = await fetch(this._url('/api/resolve'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ uid: track.uid, source: track.source })
        });
        if (!res.ok) return;
        const j = await res.json();
        // 统一走后端代理流，前端不直接碰第三方链接（避免 CORS/HTTPS 混合内容）
        if (j.stream_url) {
          const base = this.base || location.origin;
          track.audioUrl = base + j.stream_url;
        } else if (j.url) {
          track.audioUrl = j.url;
        }
        if (j.lyric_url) {
          const base = this.base || location.origin;
          track.lrcUrl = base + j.lyric_url;
        }
        if (j.ext) track.extra.ext = j.ext;
        const tag = (j.ext || '').toUpperCase();
        if (tag) { track.quality = 'backend'; track.qualityLabel = tag; }
      } catch (e) { console.warn('[backend] resolve', e); }

      // 歌词：resolve 返回的 lyric_url 直接 fetch
      if (!track.lrc && track.lrcUrl) {
        try {
          const r = await fetch(track.lrcUrl);
          if (r.ok) track.lrc = await r.text();
        } catch (e) { /* ignore */ }
      }
      track.detailsLoaded = true;
    }
  };

  global.MusicAPI = { publicApi, ncmApi, backendApi, inferQuality, getJSON };
})(window);
