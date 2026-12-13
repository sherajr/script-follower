/* Script Follower: core logic.
   - Parses scripts (.sss sound scripts, .docx, markdown, plain text, PDF text) into typed lines.
   - Follower: matches live speech-recognition text against the script and reports the position.
   Runs in the browser (window.SF) and in Node (module.exports) so it can be tested headless. */
(function (root) {
  'use strict';

  /* ============================== words ============================== */

  const SMALL = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
    'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
  const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

  function numberWords(n) {
    if (n < 20) return [SMALL[n]];
    if (n < 100) return n % 10 ? [TENS[Math.floor(n / 10)], SMALL[n % 10]] : [TENS[n / 10]];
    if (n < 1000) {
      const rest = n % 100;
      return [SMALL[Math.floor(n / 100)], 'hundred'].concat(rest ? numberWords(rest) : []);
    }
    const hi = Math.floor(n / 100), lo = n % 100;
    if (n >= 1100 && n < 2000 && n % 1000 >= 100) {          // years: 1899 -> eighteen ninety nine
      return numberWords(hi).concat(lo === 0 ? ['hundred'] : lo < 10 ? ['oh', SMALL[lo]] : numberWords(lo));
    }
    const rest = n % 1000;
    return numberWords(Math.floor(n / 1000)).concat(['thousand'], rest ? numberWords(rest) : []);
  }

  // Spellings that speech recognition and scripts disagree on. Applied to both sides.
  const CANON = {
    too: 'to', two: 'to', four: 'for', fore: 'for', their: 'there', theyre: 'there', youre: 'your',
    ya: 'you', yer: 'your', em: 'them', cause: 'because', cuz: 'because', coz: 'because',
    gonna: 'going', wanna: 'want', gotta: 'got', ok: 'okay', yeah: 'yes', yep: 'yes', yup: 'yes',
    nothin: 'nothing', somethin: 'something', anythin: 'anything', everythin: 'everything',
    dat: 'that', dem: 'them', dis: 'this', dese: 'these', dose: 'those', da: 'the', n: 'and',
    mr: 'mister', mrs: 'missus', dr: 'doctor', alright: 'all', allright: 'all',
  };

  // One display word -> zero or more normalized tokens.
  function wordTokens(raw) {
    const w = String(raw).normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase()
      .replace(/['’‘`´]/g, '')
      .replace(/(\p{L})[-‐‑](?=\p{L})/gu, '$1');            // in-gen-u-ity -> ingenuity
    const out = [];
    for (const p of w.split(/[^\p{L}\p{N}]+/u)) {
      if (!p) continue;
      if (/^\d{1,4}$/.test(p)) for (const n of numberWords(+p)) out.push(CANON[n] || n);
      else out.push(CANON[p] || p);
    }
    return out;
  }

  function tokenize(text) {
    const out = [];
    for (const w of String(text).split(/\s+/)) for (const t of wordTokens(w)) out.push(t);
    return out;
  }

  /* --------------------------- similarity --------------------------- */

  function lev(a, b) {
    const la = a.length, lb = b.length;
    let prev = new Array(lb + 1), cur = new Array(lb + 1);
    for (let j = 0; j <= lb; j++) prev[j] = j;
    for (let i = 1; i <= la; i++) {
      cur[0] = i;
      const ca = a.charCodeAt(i - 1);
      for (let j = 1; j <= lb; j++) {
        const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      }
      [prev, cur] = [cur, prev];
    }
    return prev[lb];
  }

  // Coarse sound-alike key (soundex classes, no truncation).
  const SX = { b: 1, f: 1, p: 1, v: 1, c: 2, g: 2, j: 2, k: 2, q: 2, s: 2, x: 2, z: 2, d: 3, t: 3, l: 4, m: 5, n: 5, r: 6 };
  function soundKey(w) {
    let out = String(SX[w[0]] || 'V'), prev = SX[w[0]] || 0;
    for (let i = 1; i < w.length; i++) {
      const c = SX[w[i]] || 0;
      if (c && c !== prev) out += c;
      if (w[i] !== 'h' && w[i] !== 'w') prev = c;
    }
    return out;
  }

  const simCache = new Map();
  function wordSim(a, b) {
    if (a === b) return 1;
    const key = a < b ? a + '|' + b : b + '|' + a;
    let s = simCache.get(key);
    if (s !== undefined) return s;
    s = 0;
    const la = a.length, lb = b.length, mx = Math.max(la, lb);
    if (la >= 3 && lb >= 3) {
      if (Math.abs(la - lb) <= mx * 0.5) {
        const r = 1 - lev(a, b) / mx;
        if (r >= 0.8) s = r;
        else if (r >= 0.6) s = r * 0.8;
      }
      if (s < 0.6 && mx >= 4 && soundKey(a) === soundKey(b)) s = 0.6;
    }
    if (simCache.size > 300000) simCache.clear();
    simCache.set(key, s);
    return s;
  }

  /* ============================== parsing ============================== */
  // A parsed script is { meta, lines, format }. Each line: { type, text, speaker?, sung?, simul?, col? }.
  // Types: dialogue (the only type matched against speech), speaker, music, sfx, dca, scene, heading,
  //        direction, tech, note, title, page.

  const hasLower = (t) => /\p{Ll}/u.test(t);
  const isSung = (t) => /\p{Lu}/u.test(t) && !hasLower(t);

  /* ---------- .sss sound scripts (same tags as build_sound_script.py) ---------- */
  const SSS = {
    scene: /^(ACT [IVX\d]+\b.*|ACT (ONE|TWO|THREE)\b.*|SCENE [A-Z\d]+:.*|PROLOGUE:.*|HOUSE OPEN|TOP OF SHOW|INTERMISSION|THE END)$/,
    music: /^(M\d+[A-Za-z]?|#\s*\d+[A-Za-z]?)\s+—\s+\S/,
    dca: /^CUE \d/,
    page: /^page \d+$/i,
    sfx: /^(SFX|MIC|S\d+(\.\d+)?):/,
  };

  function sssLine(t) {
    if (SSS.scene.test(t)) return { type: 'scene', text: t };
    if (SSS.music.test(t)) return { type: 'music', text: t };
    if (SSS.dca.test(t)) return { type: 'dca', text: t };
    if (SSS.page.test(t)) return { type: 'page', text: t };
    if (SSS.sfx.test(t)) return { type: 'sfx', text: t };
    if (t.startsWith('@ ')) return { type: 'speaker', text: t.slice(2).trim() };
    if (t.startsWith('(')) return { type: 'direction', text: t };
    if (t.startsWith('[')) return { type: 'note', text: t };
    return { type: 'dialogue', text: t, sung: isSung(t) };
  }

  function looksLikeSSS(text) {
    if (/^\s*#META\b/i.test(text)) return true;
    const m = text.match(/^@ \S/gm);
    return !!m && m.length >= 5;
  }

  function parseSSS(text) {
    const src = String(text).replace(/\r\n?/g, '\n').split('\n');
    const meta = {};
    let i = 0;
    if (src.length && src[0].trim().toUpperCase() === '#META') {
      for (i = 1; i < src.length && src[i].trim().toUpperCase() !== '#ENDMETA'; i++) {
        const ln = src[i].trim(), k = ln.indexOf(':');
        if (k > 0) meta[ln.slice(0, k).trim().toLowerCase()] = ln.slice(k + 1).trim();
      }
      i++;
    }
    const lines = [];
    let started = false, group = 0;
    const add = (o) => {
      if (o.type !== 'dialogue' && o.type !== 'title') started = true;
      else if (!started) o = { type: 'title', text: o.text };
      lines.push(o);
    };
    for (; i < src.length; i++) {
      const t = src[i].trim();
      if (!t) continue;
      if (t.toUpperCase() === '[SIMUL]') {
        group++;
        let col = 0;
        for (i++; i < src.length && src[i].trim().toUpperCase() !== '[/SIMUL]'; i++) {
          const u = src[i].trim();
          if (!u) continue;
          if (u.toUpperCase() === '[COL]') { col++; continue; }
          const o = started ? sssLine(u) : { type: 'title', text: u };
          o.simul = group; o.col = col;
          lines.push(o);
        }
        continue;
      }
      add(sssLine(t));
    }
    if (!meta.show) {
      const t = lines.find((l) => l.type === 'title' && !/^sound script$/i.test(l.text));
      if (t) meta.show = t.text;
    }
    return { meta, lines, format: 'sound script' };
  }

  /* ---------- generic scripts (markdown, text, PDF, other .docx) ---------- */

  // Sung lines in rehearsal scripts are often split into syllables: "CAR - RY-ING THE BAN-NER".
  function joinSyllables(t) {
    return t.replace(/(\p{L})\s*[-‐‑–]\s+(?=\p{L})|(\p{L})\s+[-‐‑–]\s*(?=\p{L})/gu, '$1$2')
      .replace(/(^|\s)_+(?=\s|$)/g, '$1').replace(/\s{2,}/g, ' ').trim();
  }

  const NOT_NAMES = new Set(['NOTE', 'NOTES', 'TIME', 'PLACE', 'SETTING', 'AT RISE', 'CAST', 'ACT', 'SCENE',
    'PAGE', 'LX', 'SFX', 'MIC', 'CUE', 'TRACK', 'SOUND', 'LIGHTS', 'SET', 'PROPS', 'COSTUME', 'TOP', 'END', 'BLACKOUT']);

  const RX = {
    music: /^(?:SFX\b[\s:–-]*)?M\d+[A-Za-z]?(?=$|[\s.:–—-])|\bMUSIC CUE\b|^(?:MUSIC\s*)?#\s?\d+[A-Za-z]?(?=$|[\s.:–—-])|^No\.\s?\d+[A-Za-z]?\b/i,
    sfx: /^(SFX|SOUND|MIC|MICS)\b|^S\d+(\.\d+)?\b|(^|\s)S\d+(\.\d+)?\s*[-–—:]\s*\S/,
    tech: /^\(?\s*(LX\s?\d|LX\b|P\d+(\.\d+)?\b|SPOTS?\b|FOLLOW ?SPOTS?\b|PROJECTOR\b|BLACKOUT\b|BO\b|LIGHTS?\b|LIGHTING\b|STAGE CREW\b|STAGE SET\b|CREW\b|(OPEN |CLOSE )?CURTAIN\b|SET CHANGE\b|TRANSITION\b)/,
    scene: /^(ACT|SCENE|PROLOGUE|EPILOGUE|ENTR'?ACTE|INTERMISSION|FINALE)\b/i,
  };

  const normName = (s) => s.replace(/^\+/, '').replace(/[\s]+/g, ' ').replace(/[\s,.:;]+$/, '').trim().toUpperCase();
  const nameish = (s) => /\p{Lu}/u.test(s) && !hasLower(s) && s.length <= 40 && s.split(/\s+/).length <= 5;

  const COLON = /^\+?\s*(\p{Lu}[\p{Lu}\d .'’&,\/#()+-]{0,40}?)\s*:\s*(.*)$/u;
  const PERIOD = /^\+?\s*(\p{Lu}[\p{Lu} .'’&-]{0,30}?\p{Lu})\.\s+(\S.*)$/u;
  const ALONE = /^\+?\s*(\p{Lu}[\p{Lu}\d .'’&,-]{0,30}?)\s*[.:]?\s*(\([^)]*\))?\s*$/u;

  function parseGeneric(items, format) {
    // Pass 1: learn character names from "NAME: text", "NAME. text" and names alone on a line.
    const colonCount = new Map(), periodCount = new Map(), aloneCount = new Map();
    const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
    for (const it of items) {
      if (it.heading || it.table) continue;
      const t = it.text.trim();
      let m;
      if ((m = t.match(COLON)) && nameish(m[1])) bump(colonCount, normName(m[1]));
      else if ((m = t.match(PERIOD)) && nameish(m[1]) && hasLower(m[2])) bump(periodCount, normName(m[1]));
      else if ((m = t.match(ALONE)) && nameish(m[1]) && !/[!?]$/.test(m[1])) bump(aloneCount, normName(m[1]));
    }
    const known = new Set();
    for (const [k, n] of colonCount) if (n >= 2 && !NOT_NAMES.has(k)) known.add(k);
    for (const [k, n] of periodCount) if (n >= 3 && !NOT_NAMES.has(k)) known.add(k);
    for (const [k, n] of aloneCount) if ((n >= 3 || known.has(k)) && !NOT_NAMES.has(k)) known.add(k);
    // Individual names inside groups ("JACK, CRUTCHIE") count too.
    for (const k of [...known]) for (const part of k.split(/\s*(?:,|&|\bAND\b)\s*/)) if (part) known.add(part);

    const lines = [];
    let started = false;
    const push = (o) => {
      if (o.type === 'dialogue') {
        o.text = o.sung ? joinSyllables(o.text) : o.text;
        if (!o.text) return;
      }
      lines.push(o);
    };

    for (const it of items) {
      if (it.page) { push({ type: 'page', text: 'page ' + it.page }); continue; }
      let t = it.text.replace(/\s+/g, ' ').trim();
      if (!t) continue;
      if (it.table) { push({ type: 'note', text: t }); continue; }
      if (it.heading) {
        push({ type: RX.scene.test(t) ? 'scene' : 'heading', text: t });
        started = true;
        continue;
      }
      if (RX.music.test(t)) { push({ type: 'music', text: t }); started = true; continue; }
      if (RX.sfx.test(t)) { push({ type: 'sfx', text: t }); continue; }
      if (RX.tech.test(t)) { push({ type: 'tech', text: t }); continue; }
      if (/^[(\[]/.test(t) || /^PAUSE\b/.test(t)) { push({ type: 'direction', text: t }); continue; }
      if (/^NOTES?\b\s*[:-]/i.test(t)) { push({ type: 'note', text: t }); continue; }
      if (it.italic && hasLower(t)) { push({ type: 'direction', text: t }); continue; }
      if (RX.scene.test(t) && t.length < 60 && !hasLower(t.replace(/^\w+/, ''))) {
        push({ type: 'scene', text: t }); started = true; continue;
      }

      // Speaker forms
      let m = t.match(COLON);
      if (m && nameish(m[1]) && !NOT_NAMES.has(normName(m[1])) &&
          (known.has(normName(m[1])) || normName(m[1]).split(' ').length <= 3)) {
        const speaker = normName(m[1]), rest = m[2].trim();
        started = true;
        if (rest) push({ type: 'dialogue', speaker, text: rest, sung: isSung(rest) });
        else push({ type: 'speaker', text: speaker });
        continue;
      }
      m = t.match(PERIOD);
      if (m && known.has(normName(m[1]))) {
        started = true;
        push({ type: 'dialogue', speaker: normName(m[1]), text: m[2], sung: isSung(m[2]) });
        continue;
      }
      m = t.match(ALONE);
      if (m && known.has(normName(m[1]))) {
        started = true;
        push({ type: 'speaker', text: normName(m[1]) + (m[2] ? ' ' + m[2] : '') });
        continue;
      }
      // "JACK Hey, time for..." / "+ALL NEWSIES AIN'T IT A FINE LIFE" (name without punctuation)
      const words = t.split(' ');
      let split = null;
      for (let k = Math.min(5, words.length - 1); k >= 1 && !split; k--) {
        const cand = normName(words.slice(0, k).join(' '));
        if (!cand || hasLower(words.slice(0, k).join(' ')) || !known.has(cand)) continue;
        const rest = words.slice(k).join(' ');
        const prev = lines[lines.length - 1];
        const afterBreak = !prev || prev.type !== 'dialogue';   // a new speech, not a lyric continuing
        if (hasLower(rest) || k >= 2 || t.startsWith('+') || afterBreak) split = { speaker: cand, text: rest };
      }
      if (split) {
        started = true;
        push({ type: 'dialogue', speaker: split.speaker, text: split.text, sung: isSung(split.text) });
        continue;
      }
      push(started ? { type: 'dialogue', text: t.replace(/^\+\s*/, ''), sung: isSung(t) } : { type: 'title', text: t });
    }

    const meta = {};
    const firstTitle = lines.find((l) => l.type === 'title' || l.type === 'heading');
    if (firstTitle) meta.show = firstTitle.text;
    return { meta, lines, format: format || 'text' };
  }

  /* ---------- markdown / text -> items ---------- */

  function mdClean(s) {
    return s
      .replace(/\\([^\w\s])/g, (m, c) => '' + c)            // protect escaped characters
      .replace(/!\[[^\]]*\](\[[^\]]*\]|\([^)]*\))/g, '')           // images
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')                     // links
      .replace(/<[^>]+>/g, ' ')
      .replace(/~~[^~]*~~/g, '')                                    // struck-through (cut) text
      .replace(/\*+/g, '')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/(.)/g, '$1')
      .replace(/\s+/g, ' ').trim();
  }

  function markdownItems(text) {
    const items = [];
    for (const raw of String(text).replace(/\r\n?/g, '\n').split('\n')) {
      if (/^\s*\[[^\]]+\]:\s*<?(data:|https?:)/.test(raw)) continue;   // image/link definitions
      let t = raw, heading = 0;
      const h = t.match(/^\s*(#{1,6})\s+(.*)$/);
      if (h) { heading = h[1].length; t = h[2]; }
      if (/^\s*\|/.test(t)) {
        if (/^\s*\|?[\s:|-]*-{3,}[\s:|-]*$/.test(t)) continue;
        const cells = t.split('|').map(mdClean).filter(Boolean);
        if (cells.length) items.push({ text: cells.join('  ·  '), table: true });
        continue;
      }
      const tt = t.trim();
      const italic = (/^\*[^*]/.test(tt) && /[^*]\*$/.test(tt)) || /^\*\*\*.*\*\*\*$/.test(tt);
      const clean = mdClean(t);
      if (clean) items.push({ text: clean, heading, italic });
    }
    return items;
  }

  function textItems(text) {
    return String(text).replace(/\r\n?/g, '\n').split('\n').map((t) => ({ text: t }));
  }

  function parseText(text, filename) {
    const name = String(filename || '').toLowerCase();
    if (name.endsWith('.sss') || looksLikeSSS(text)) return parseSSS(text);
    if (/\.(md|markdown)$/.test(name)) return parseGeneric(markdownItems(text), 'markdown');
    return parseGeneric(textItems(text), 'text');
  }

  /* ---------- .docx ---------- */

  // Raw DEFLATE decoder (RFC 1951), for browsers without DecompressionStream
  // (Safari before 16.4, i.e. iPads on iPadOS 15). Small and plain, not fast.
  const inflateRaw = (() => {
    const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
    const LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
    const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073,
      4097, 6145, 8193, 12289, 16385, 24577];
    const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
    const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
    const bad = () => new Error('That .docx looks damaged (its compressed text could not be read).');
    // Canonical Huffman code: how many codes of each length, and the symbols in code order.
    function build(lengths, n) {
      const count = new Uint16Array(16), offs = new Uint16Array(16), sym = new Uint16Array(n);
      for (let i = 0; i < n; i++) count[lengths[i]]++;
      count[0] = 0;
      for (let i = 1; i < 16; i++) offs[i] = offs[i - 1] + count[i - 1];
      for (let i = 0; i < n; i++) if (lengths[i]) sym[offs[lengths[i]]++] = i;
      return { count, sym };
    }
    const fixedLit = (() => {
      const l = new Uint8Array(288);
      l.fill(8, 0, 144); l.fill(9, 144, 256); l.fill(7, 256, 280); l.fill(8, 280, 288);
      return build(l, 288);
    })();
    const fixedDist = build(new Uint8Array(30).fill(5), 30);

    return function inflateRaw(src) {
      let pos = 0, buf = 0, cnt = 0, outLen = 0;
      let out = new Uint8Array(Math.max(4096, src.length * 4));
      const room = (n) => {
        if (outLen + n <= out.length) return;
        let size = out.length * 2;
        while (size < outLen + n) size *= 2;
        const o = new Uint8Array(size);
        o.set(out.subarray(0, outLen));
        out = o;
      };
      const bits = (n) => {
        while (cnt < n) {
          if (pos >= src.length) throw bad();
          buf |= src[pos++] << cnt;
          cnt += 8;
        }
        const v = buf & ((1 << n) - 1);
        buf >>>= n;
        cnt -= n;
        return v;
      };
      const decode = (h) => {
        let code = 0, first = 0, index = 0;
        for (let len = 1; len < 16; len++) {
          code |= bits(1);
          const c = h.count[len];
          if (code - c < first) return h.sym[index + (code - first)];
          index += c;
          first = (first + c) << 1;
          code <<= 1;
        }
        throw bad();
      };
      let last;
      do {
        last = bits(1);
        const type = bits(2);
        if (type === 0) {                       // stored block
          buf = 0; cnt = 0;                     // skip to the next byte boundary
          if (pos + 4 > src.length) throw bad();
          const len = src[pos] | (src[pos + 1] << 8);
          pos += 4;
          if (pos + len > src.length) throw bad();
          room(len);
          out.set(src.subarray(pos, pos + len), outLen);
          outLen += len;
          pos += len;
        } else if (type === 1 || type === 2) {  // Huffman-coded block
          let lit = fixedLit, dist = fixedDist;
          if (type === 2) {
            const nlen = bits(5) + 257, ndist = bits(5) + 1, ncode = bits(4) + 4;
            const cl = new Uint8Array(19);
            for (let i = 0; i < ncode; i++) cl[ORDER[i]] = bits(3);
            const clh = build(cl, 19);
            const lens = new Uint8Array(nlen + ndist);
            for (let i = 0; i < nlen + ndist;) {
              const s = decode(clh);
              if (s < 16) { lens[i++] = s; continue; }
              let rep, v = 0;
              if (s === 16) { if (!i) throw bad(); v = lens[i - 1]; rep = 3 + bits(2); }
              else if (s === 17) rep = 3 + bits(3);
              else rep = 11 + bits(7);
              if (i + rep > nlen + ndist) throw bad();
              while (rep--) lens[i++] = v;
            }
            lit = build(lens.subarray(0, nlen), nlen);
            dist = build(lens.subarray(nlen), ndist);
          }
          for (;;) {
            let s = decode(lit);
            if (s < 256) { room(1); out[outLen++] = s; continue; }
            if (s === 256) break;
            s -= 257;
            if (s >= 29) throw bad();
            const len = LBASE[s] + bits(LEXT[s]);
            const ds = decode(dist);
            if (ds >= 30) throw bad();
            const d = DBASE[ds] + bits(DEXT[ds]);
            if (d > outLen) throw bad();
            room(len);
            for (let k = 0; k < len; k++, outLen++) out[outLen] = out[outLen - d];
          }
        } else {
          throw bad();
        }
      } while (!last);
      return out.subarray(0, outLen);
    };
  })();

  async function unzipEntry(buf, wanted) {
    const u8 = new Uint8Array(buf);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('That file is not a valid .docx.');
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const dec = new TextDecoder();
    for (let k = 0; k < count; k++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
      const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
      const lho = dv.getUint32(p + 42, true);
      const name = dec.decode(u8.subarray(p + 46, p + 46 + nlen));
      if (name === wanted) {
        const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
        const data = u8.subarray(start, start + csize);
        if (method === 0) return dec.decode(data);
        if (method === 8) {
          if (typeof DecompressionStream === 'function') {
            try {
              const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
              return dec.decode(await new Response(stream).arrayBuffer());
            } catch { /* older browser without 'deflate-raw': use the decoder below */ }
          }
          return dec.decode(inflateRaw(data));
        }
        throw new Error('Unsupported compression in .docx.');
      }
      p += 46 + nlen + xlen + clen;
    }
    throw new Error('No document text found in that .docx.');
  }

  function decodeXml(s) {
    return s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (m, e) => {
      const l = e.toLowerCase();
      if (l === 'lt') return '<'; if (l === 'gt') return '>'; if (l === 'amp') return '&';
      if (l === 'quot') return '"'; if (l === 'apos') return "'";
      return String.fromCodePoint(l[1] === 'x' ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10));
    });
  }

  // document.xml -> [{kind:'p', text, style} | {kind:'table', rows:[[cellParagraphs...]]}]
  function docxBlocks(xml) {
    const out = [];
    const re = /<(\/?)(w:p|w:tbl|w:tr|w:tc|w:t|w:tab|w:br|w:cr|w:pStyle)\b([^>]*?)(\/?)>/g;
    const tables = [];           // stack of {rows}
    let para = null, m;
    const target = () => (tables.length ? tables[tables.length - 1].cell : out);
    while ((m = re.exec(xml))) {
      const [, close, tag, attrs, self] = m;
      if (tag === 'w:t') {
        if (close || self) continue;
        const end = xml.indexOf('<', re.lastIndex);
        if (para) para.text += decodeXml(xml.slice(re.lastIndex, end));
        re.lastIndex = end;
        continue;
      }
      switch (tag) {
        case 'w:p':
          if (!close) para = { kind: 'p', text: '', style: '' };
          if (close || self) { if (para) { const tg = target(); if (tg) tg.push(para); } para = null; }
          break;
        case 'w:pStyle': {
          const v = attrs.match(/w:val="([^"]*)"/);
          if (para && v) para.style = v[1];
          break;
        }
        case 'w:tab': if (para && !close) para.text += ' '; break;
        case 'w:br': case 'w:cr': if (para && !close) para.text += '\n'; break;
        case 'w:tbl':
          if (!close) tables.push({ kind: 'table', rows: [], row: null, cell: null });
          else {
            const t = tables.pop();
            const tg = target();
            if (tg) tg.push(t);
          }
          break;
        case 'w:tr':
          if (!close && tables.length) { const t = tables[tables.length - 1]; t.row = []; t.rows.push(t.row); }
          break;
        case 'w:tc':
          if (!close && tables.length) { const t = tables[tables.length - 1]; t.cell = []; if (t.row) t.row.push(t.cell); }
          break;
      }
    }
    return out;
  }

  const cellText = (cell) => cell.map((b) => (b.kind === 'p' ? b.text : '')).join('\n');

  async function parseDocx(buf) {
    const xml = await unzipEntry(buf, 'word/document.xml');
    const blocks = docxBlocks(xml);
    const paras = blocks.filter((b) => b.kind === 'p');
    const isSound = paras.filter((p) => /^@\s*\S/.test(p.text.trim())).length >= 5;
    if (isSound) {
      // Rebuild the .sss text (tables are [SIMUL] side-by-side blocks) and reuse the .sss parser.
      const src = [];
      for (const b of blocks) {
        if (b.kind === 'p') { for (const l of b.text.split('\n')) src.push(l.replace(/^@\s*/, '@ ')); continue; }
        if (b.rows.length === 1 && b.rows[0].length > 1) {
          src.push('[SIMUL]');
          b.rows[0].forEach((cell, ci) => {
            if (ci) src.push('[COL]');
            for (const l of cellText(cell).split('\n')) src.push(l.replace(/^@\s*/, '@ '));
          });
          src.push('[/SIMUL]');
        } else {
          for (const r of b.rows) src.push('[' + r.map(cellText).join(' · ').replace(/\n/g, ' ') + ']');
        }
      }
      const res = parseSSS(src.join('\n'));
      res.format = 'sound script (.docx)';
      return res;
    }
    const items = [];
    for (const b of blocks) {
      if (b.kind === 'p') {
        const h = b.style.match(/^(?:Heading|heading)\s*(\d)/) || (/^Title$/i.test(b.style) ? [0, 1] : null);
        for (const l of b.text.split('\n')) items.push({ text: l, heading: h ? +h[1] : 0 });
      } else {
        for (const r of b.rows) items.push({ text: r.map(cellText).join('  ·  ').replace(/\n/g, ' '), table: true });
      }
    }
    return parseGeneric(items, 'docx');
  }

  /* ---------- PDF (text items from pdf.js) ---------- */
  // pages: [[{str, x, y, w, h}]] in PDF coordinates (y grows upward).
  function pdfItems(pages) {
    const pageLines = pages.map((items) => {
      const its = items.filter((i) => i.str && i.str.trim()).sort((a, b) => b.y - a.y || a.x - b.x);
      const lines = [];
      let cur = null;
      for (const it of its) {
        const h = it.h || 10;
        if (cur && Math.abs(cur.y - it.y) <= Math.max(h, cur.h) * 0.45) cur.parts.push(it);
        else { cur = { y: it.y, h, parts: [it] }; lines.push(cur); }
      }
      return lines.map((l) => {
        l.parts.sort((a, b) => a.x - b.x);
        let s = '', end = null;
        for (const p of l.parts) {
          if (end !== null && p.x - end > (p.h || l.h) * 0.15 && !/\s$/.test(s) && !/^\s/.test(p.str)) s += ' ';
          s += p.str;
          end = p.x + (p.w || 0);
        }
        return s.replace(/\s+/g, ' ').trim();
      }).filter(Boolean);
    });

    // Running headers/footers: the same text (digits ignored) at the top/bottom of many pages.
    const key = (t) => t.replace(/\d+/g, '#').toUpperCase();
    const edgeCount = new Map();
    for (const ls of pageLines) {
      const edge = new Set([...ls.slice(0, 2), ...ls.slice(-2)].map(key));
      for (const k of edge) edgeCount.set(k, (edgeCount.get(k) || 0) + 1);
    }
    const minPages = Math.max(3, pages.length * 0.3);
    const items = [];
    pageLines.forEach((ls, pi) => {
      items.push({ page: pi + 1, text: '' });
      ls.forEach((t, li) => {
        const atEdge = li < 2 || li >= ls.length - 2;
        if (atEdge && edgeCount.get(key(t)) >= minPages) return;
        if (/^(page\s*)?[-–—\s]*\d{1,4}[-–—\s]*$/i.test(t)) return;
        items.push({ text: t });
      });
    });
    return items;
  }

  function parsePdfPages(pages) {
    const res = parseGeneric(pdfItems(pages), 'pdf');
    return res;
  }

  /* ============================== script index ============================== */

  function buildScript(lines, meta) {
    const tokW = [], tokLine = [], tokWord = [];
    lines.forEach((ln, li) => {
      ln.first = tokW.length;
      if (ln.type === 'dialogue') {
        ln.words = ln.text.split(/\s+/).filter(Boolean);
        let paren = 0;                       // words inside (...) are directions, not spoken
        ln.words.forEach((wd, wi) => {
          const opens = (wd.match(/\(/g) || []).length, closes = (wd.match(/\)/g) || []).length;
          const inside = paren > 0 || opens > 0;
          paren = Math.max(0, paren + opens - closes);
          if (inside) return;
          for (const t of wordTokens(wd)) { tokW.push(t); tokLine.push(li); tokWord.push(wi); }
        });
      }
      ln.last = tokW.length - 1;
    });
    const N = tokW.length, freq = new Map();
    for (const w of tokW) freq.set(w, (freq.get(w) || 0) + 1);
    const weight = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const idf = Math.log((N + 1) / (freq.get(tokW[i]) + 1));
      weight[i] = Math.min(1.2, Math.max(0.3, (idf - 1.5) / 4));
    }
    return { meta: meta || {}, lines, tokW, tokLine: Int32Array.from(tokLine), tokWord: Int32Array.from(tokWord), weight };
  }

  /* ============================== follower ============================== */

  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  class Follower {
    constructor(script, opts) {
      this.s = script;
      this.opts = Object.assign({ ahead: 400, behind: 60, minWords: 3, window: 12, nearTokens: 40, nearFactor: 0.5, lostAfterMs: 15000, now: null }, opts || {});
      this.clock = this.opts.now || now;   // ms; injectable for tests
      this.pos = -1;        // index of the last token matched (-1 = before the start)
      this.buffer = [];     // recent final tokens
      this.lost = false;
      this.lastGood = this.clock();
      this.noBackUntil = 0;
      this.pending = null;  // a long move waiting for a second transcript to agree
    }

    setOptions(o) { Object.assign(this.opts, o); }

    // Manual move: put the position just before token `pos + 1`.
    jump(pos) {
      this.pos = Math.max(-1, Math.min(pos, this.s.tokW.length - 1));
      this.buffer = [];
      this.lost = false;
      this.lastGood = this.clock();
      this.noBackUntil = this.clock() + 6000;
      this.pending = null;
    }

    // Feed recognized text. Returns null (nothing usable) or
    // { pos, moved, score, words, lost, spoken }.
    // Streaming engines (Chrome) send interim text then a final per phrase.
    // Window engines (local Whisper) send { snapshot: true }: a full transcript of the last few seconds.
    heard(text, isFinal, o) {
      const snapshot = !!(o && o.snapshot);
      const toks = tokenize(text);
      let spoken;
      if (snapshot) {
        spoken = toks.slice(-this.opts.window);
      } else if (isFinal) {
        this.buffer.push(...toks);
        if (this.buffer.length > 40) this.buffer.splice(0, this.buffer.length - 40);
        spoken = this.buffer.slice(-this.opts.window);
      } else {
        spoken = this.buffer.concat(toks).slice(-this.opts.window);
      }
      if (spoken.length < 2 || !this.s.tokW.length) return null;

      const thr = this.opts.minWords * 1.6;
      const decisive = isFinal || snapshot;
      // Search near the current position first; when lost, fall back to the whole script (stricter).
      let best = this._align(spoken, false, thr, Math.min(2, this.opts.minWords));
      let global = false;
      if (!best && decisive && this.lost) {
        best = this._align(spoken, true, Math.max(thr * 1.6, 7.7), Math.max(4, this.opts.minWords + 1));
        global = !!best;
      }
      const res = { pos: this.pos, moved: false, score: best ? best.sc : 0, words: best ? best.cnt : 0, lost: this.lost, spoken };

      if (!best) {
        // Lost = words keep arriving but nothing has matched for a while.
        if (decisive && toks.length >= 3 && this.clock() - this.lastGood > this.opts.lostAfterMs) this.lost = true;
        res.lost = this.lost;
        return res;
      }

      let accept = best.j !== this.pos;
      if (best.j < this.pos && !global) {
        const back = this.pos - best.j;
        if (back <= 3 || this.clock() < this.noBackUntil || best.sc < thr * 1.8) accept = false;
      } else if (!decisive && best.j - this.pos > 60 && best.sc < thr * 1.5) {
        accept = false;   // big jumps on half-heard words wait for the final transcript
      } else if (snapshot && !global && best.j > this.pos && this._skipsLine(best.j)) {
        // Moving past the next line on one transcript is how stray words (a phrase that
        // recurs later, or Whisper guessing ahead from its prompt) cause jumps. Wait for
        // the next transcript to land in the same place before going.
        const p = this.pending, t = this.clock();
        if (p && t - p.at < 2500 && best.j >= p.j - 4 && best.j <= p.j + 30) {
          this.pending = null;
        } else {
          this.pending = { j: best.j, at: t };
          accept = false;
          res.pending = true;
        }
      }
      if (accept) this.pending = null;
      this.lastGood = this.clock();
      this.lost = false;
      res.lost = false;
      if (accept) {
        this.pos = best.j;
        res.pos = best.j;
        res.moved = true;
      }
      return res;
    }

    // Would moving to token j skip over a whole line (beyond the line after the current one)?
    // Skipping only short interjections ("Oh!", "Wait.") that went unheard doesn't count.
    _skipsLine(j) {
      const TL = this.s.tokLine, cur = this.pos >= 0 ? TL[this.pos] : -1;
      let k = this.pos + 1;
      while (k < TL.length && TL[k] === cur) k++;           // first token of the next line
      if (k >= TL.length || TL[j] <= TL[k]) return false;
      return this.s.lines[TL[j]].first - k >= 4;            // words in the lines skipped over
    }

    // Local alignment (Smith-Waterman) of the spoken words against a window of the script,
    // scoring only alignments that run through the latest spoken word. Returns the best
    // candidate that clears minScore/minCount, preferring spots close to the current position.
    _align(spoken, global, minScore, minCount) {
      const s = this.s, N = s.tokW.length, m = spoken.length;
      const pos = this.pos;
      const lo = global ? 0 : Math.max(0, pos - this.opts.behind);
      const hi = global ? N : Math.min(N, pos + 1 + this.opts.ahead);
      const MIS = 0.9, INS = 0.7;
      let Hp = new Float32Array(m + 1), Cp = new Uint16Array(m + 1);
      let Hc = new Float32Array(m + 1), Cc = new Uint16Array(m + 1);
      let best = null;
      for (let j = lo; j < hi; j++) {
        const w = s.tokW[j], wt = s.weight[j], skip = 0.35 + 0.4 * wt;
        Hc[0] = 0; Cc[0] = 0;
        for (let i = 1; i <= m; i++) {
          const sim = wordSim(spoken[i - 1], w);
          let h = 0, c = 0;
          const d = Hp[i - 1] + (sim > 0 ? 2 * sim * wt : -MIS);
          if (d > h) { h = d; c = Cp[i - 1] + (sim > 0 ? 1 : 0); }
          const up = Hc[i - 1] - INS;                 // extra spoken word
          if (up > h) { h = up; c = Cc[i - 1]; }
          const left = Hp[i] - skip;                  // script word not heard
          if (left > h) { h = left; c = Cp[i]; }
          Hc[i] = h; Cc[i] = c;
        }
        const sc = Hc[m];
        const dist = j - pos;
        // Stepping a line or two ahead is low-risk, so it needs less evidence than a long jump.
        const need = !global && dist >= 0 && dist <= this.opts.nearTokens ? minScore * this.opts.nearFactor : minScore;
        if (sc >= need && Cc[m] >= minCount) {
          const pen = global ? (dist >= 0 ? dist : -2 * dist) * 0.002
            : dist >= 0 ? dist * 0.012 : 0.8 + -dist * 0.04;
          const adj = sc - pen;
          if (!best || adj > best.adj) best = { j, sc, cnt: Cc[m], adj };
        }
        let t = Hp; Hp = Hc; Hc = t;
        let u = Cp; Cp = Cc; Cc = u;
      }
      return best;
    }
  }

  const SF = {
    tokenize, wordTokens, wordSim, numberWords, joinSyllables,
    parseText, parseSSS, parseGeneric, markdownItems, parseDocx, parsePdfPages, pdfItems, docxBlocks,
    buildScript, Follower, inflateRaw,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = SF;
  else root.SF = SF;
})(typeof window !== 'undefined' ? window : globalThis);
