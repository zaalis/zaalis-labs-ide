/* Glyphes — publicité (1920×1080, 60 i/s, sans son).
 * Les écrans du téléphone sont un ENREGISTREMENT de la vraie app Glyphes
 * (record-demo.js → demo-phone.mp4, découpé en images par render-pub.js).
 * Les Glyphes de l'intro et de la fin sont rendus par le vrai glyph.js.
 * window.renderFrame(i) prépare l'image i ; render-pub.js la capture. */
(() => {
    'use strict';
    const FPS = 60;
    const params = new URLSearchParams(location.search);
    const DEMO = JSON.parse(params.get('demo') || '{"marks":{}}');
    const FRAMES = params.get('frames') || '';
    const CLOCK = DEMO.clock || '9:41';
    const M = DEMO.marks;
    const stage = document.getElementById('stage');

    // ---------------------------------------------------------------- outils
    const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
    const p = (t, a, b) => clamp((t - a) / (b - a));
    const lerp = (a, b, k) => a + (b - a) * k;
    const E = {
        lin: x => x,
        out: x => 1 - Math.pow(1 - x, 3),
        expo: x => (x >= 1 ? 1 : 1 - Math.pow(2, -10 * x)),
        inc: x => x * x * x,
        inout: x => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2),
        back: x => { const c1 = 1.5, c3 = c1 + 1; return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2); },
    };
    function keys(list) { let prev = {}; return list.map(([t, v, e]) => { prev = { ...prev, ...v }; return [t, prev, e]; }); }
    function track(t, k) {
        if (t <= k[0][0]) return k[0][1];
        for (let i = 1; i < k.length; i++) {
            const [t1, v1, e] = k[i], [t0, v0] = k[i - 1];
            if (t <= t1) { const x = (e || E.inout)(p(t, t0, t1)), o = {}; for (const key in v1) o[key] = lerp(v0[key] ?? v1[key], v1[key], x); return o; }
        }
        return k[k.length - 1][1];
    }
    const h = html => { const d = document.createElement('div'); d.innerHTML = html.trim(); return d.firstElementChild; };
    const add = (html, parent = stage) => parent.appendChild(h(html));
    const px = v => v.toFixed(2) + 'px';
    const LOGO = '<svg class="logo" viewBox="0 0 24 24"><polygon points="12 2 22 8.5 22 15.5 12 22 2 15.5 2 8.5 12 2"/><line x1="12" y1="22" x2="12" y2="15.5"/><polyline points="22 8.5 12 15.5 2 8.5"/></svg>';
    // Icônes de barre d'état dessinées comme sur iOS : barres de réseau pleines,
    // Wi-Fi en éventail (trois secteurs annulaires pleins), batterie avec borne.
    function wifiPath() {
        const cx = 9, cy = 12.2, a1 = -Math.PI * 3 / 4, a2 = -Math.PI / 4;
        const pt = (r, a) => `${(cx + r * Math.cos(a)).toFixed(3)} ${(cy + r * Math.sin(a)).toFixed(3)}`;
        const ring = (r1, r2) => `M${pt(r2, a1)}A${r2} ${r2} 0 0 1 ${pt(r2, a2)}L${pt(r1, a2)}A${r1} ${r1} 0 0 0 ${pt(r1, a1)}Z`;
        return `M${cx} ${cy}L${pt(3.3, a1)}A3.3 3.3 0 0 1 ${pt(3.3, a2)}Z` + ring(5.0, 7.6) + ring(9.3, 11.9);
    }
    const STATUS_R = `<span class="sb-r">
        <svg class="sb-cell" viewBox="0 0 18 12"><rect x="0" y="8" width="3" height="4" rx=".9"/><rect x="5" y="5.5" width="3" height="6.5" rx=".9"/><rect x="10" y="3" width="3" height="9" rx=".9"/><rect x="15" y="0" width="3" height="12" rx=".9"/></svg>
        <svg class="sb-wifi" viewBox="0 0 18 12.6"><path d="${wifiPath()}" style="stroke:#fff;stroke-width:.6;stroke-linejoin:round"/></svg>
        <svg class="sb-batt" viewBox="0 0 27.5 13"><rect x=".5" y=".5" width="24" height="12" rx="3.8" style="fill:none;stroke:#fff;stroke-opacity:.4;stroke-width:1"/><rect x="2.5" y="2.5" width="16" height="8" rx="2"/><path d="M25.8 4.4v4.2c.9-.3 1.4-1.1 1.4-2.1s-.5-1.8-1.4-2.1z" fill-opacity=".45"/></svg></span>`;

    // ---------------------------------------------------------------- le film
    // L'enregistrement de la vraie app est joué EN CONTINU (aucune coupe, donc aucun saut) ;
    // seuls les titres et la place du téléphone changent, calés sur les repères.
    const PHONE_START = 7.6;
    const C0 = Math.max(0, M['mails:type'] - 0.7), C1 = M['end'];
    const at = c => PHONE_START + (c - C0);
    const SEGMENTS = [
        { t0: at(C0), t1: at(M['reply:type'] - 0.25), side: 'R', head: 'A' },
        { t0: at(M['reply:type'] - 0.25), t1: at(M['agenda:type'] - 0.25), side: 'L', head: 'B' },
        { t0: at(M['agenda:type'] - 0.25), t1: at(M['drawer:open'] - 0.35), side: 'R', head: 'C' },
        { t0: at(M['drawer:open'] - 0.35), t1: at(C1), side: 'L', head: 'D' },
    ];
    const PHONE_END = at(C1);
    const OUT = PHONE_END + 0.25;          // début de la signature
    const DURATION = OUT + 5.6;
    const SIDE = { R: { x: 1370, ry: -11 }, L: { x: 550, ry: 11 } };

    // ---------------------------------------------------------------- décor
    add('<div id="bg"><i class="blob b1"></i><i class="blob b2"></i><i class="blob b3"></i></div>');
    const gl = (v, id) => `<span class="gl" data-glyph="${v}" id="${id}" style="width:100%;height:100%"></span>`;
    const ROW = ['iris', 'corail', 'nova', 'ambre', 'jade', 'azur'];
    const hero = add(`<div class="abs" style="width:360px;height:360px">${gl('nova', 'hero')}</div>`);
    const row = ROW.map((v, i) => i === 2 ? null : add(`<div class="abs" style="width:170px;height:170px">${gl(v, 'row' + i)}</div>`));

    const L = 'head left', R = 'head left" style="left:1000px;';
    const H = {
        a1: add('<h1 class="head" style="top:690px" data-split="Rencontrez *Nova.*"></h1>'),
        a2: add('<p class="head sub" style="top:830px" data-split="Votre premier Glyphe."></p>'),
        b1: add('<h1 class="head" style="top:640px" data-split="Des assistants qui travaillent *pour* *vous.*"></h1>'),
        b2: add('<p class="head sub" style="top:780px" data-split="Jour et nuit, même quand vous n’êtes pas là."></p>'),
        A1: add(`<h1 class="${L}" style="top:330px" data-split="Vos mails, | *triés.*"></h1>`),
        A2: add(`<p class="head sub left" style="top:590px" data-split="Résumés en quelques secondes."></p>`),
        B1: add(`<h1 class="${R}top:330px" data-split="Il prépare. | Vous *confirmez.*"></h1>`),
        B2: add(`<p class="head sub left" style="left:1000px;top:590px" data-split="Rien ne part sans votre accord."></p>`),
        C1: add(`<h1 class="${L}" style="top:330px" data-split="Votre agenda, | *organisé.*"></h1>`),
        C2: add(`<p class="head sub left" style="top:590px" data-split="Rendez-vous et rappels, sans y penser."></p>`),
        D1: add(`<h1 class="${R}top:300px" data-split="Toute une équipe | de *Glyphes.*"></h1>`),
        D2: add(`<p class="head sub left" style="left:1000px;top:560px" data-split="Chacun sa mission, 24 h/24."></p>`),
        D3: add(`<p class="head sub left" style="left:1000px;top:612px" data-split="Même quand votre ordinateur est éteint."></p>`),
        f1: add('<h1 class="head" style="top:640px;font-size:124px;letter-spacing:-4.5px" data-split="Glyphes"></h1>'),
        f2: add('<p class="head sub" style="top:810px" data-split="Des assistants qui travaillent pour vous."></p>'),
        f3: add('<p class="head sub" style="top:890px;font-size:22px;letter-spacing:3px;color:#6e6e78;font-weight:600" data-split="PAR ZAALIS · WEB · TÉLÉPHONE · ZAALIS LABS"></p>'),
    };
    const outroLogo = add(`<div class="abs" style="width:96px;height:96px;color:#c9cafc">${LOGO}</div>`);
    outroLogo.firstElementChild.style.cssText = 'width:100%;height:100%;stroke-width:1.6';

    // Téléphone : la capture réelle de l'app occupe TOUT l'écran (390×844, zones sûres iOS),
    // la barre d'état, la Dynamic Island et la barre d'accueil se superposent comme sur un vrai iPhone.
    const phone = add(`<div class="iphone">
        <i class="btn-action"></i><i class="btn-vol up"></i><i class="btn-vol down"></i><i class="btn-power"></i>
        <div class="bezel"><div class="screen">
          <img class="shot" alt="">
          <div class="sb"><span class="sb-time">${CLOCK}</span>${STATUS_R}</div>
          <div class="island"><i></i></div>
          <div class="home"></div>
          <div class="glass"></div>
        </div></div></div>`);
    const shot = phone.querySelector('.shot');

    const ORBIT = ['iris', 'corail', 'ambre', 'jade', 'azur'];
    const outroNova = add(`<div class="abs" style="width:280px;height:280px">${gl('nova', 'outroNova')}</div>`);
    const orbit = ORBIT.map((v, i) => add(`<div class="abs" style="width:96px;height:96px">${gl(v, 'orb' + i)}</div>`));
    add('<div id="vignette"></div>');
    const fade = add('<div id="fade"></div>');

    // ---------------------------------------------------------------- titres mot à mot
    for (const el of document.querySelectorAll('[data-split]')) {
        el.textContent = ''; el._w = [];
        for (const tok of el.dataset.split.split(/\s+/)) {
            if (tok === '|') { el.appendChild(document.createElement('br')); continue; }
            const o = document.createElement('span'), i = document.createElement('span');
            o.className = 'w' + (tok.startsWith('*') ? ' g' : ''); i.className = 'wi'; i.textContent = tok.replace(/\*/g, '');
            o.appendChild(i); el.appendChild(o); el.appendChild(document.createTextNode(' ')); el._w.push(i);
        }
    }
    function reveal(el, t, tin, tout, st = 0.07, dur = 1.0) {
        el._w.forEach((w, i) => {
            const a = E.expo(p(t, tin + i * st, tin + i * st + dur));
            const b = tout == null ? 0 : E.inout(p(t, tout + i * st * 0.45, tout + i * st * 0.45 + 0.55));
            const vis = a * (1 - b);
            w.style.opacity = vis.toFixed(3);
            w.style.transform = `translateY(${((1 - a) * 100 - b * 70).toFixed(2)}%)`;
            w.style.filter = vis > 0.995 ? 'none' : `blur(${((1 - a) * 10 + b * 10).toFixed(2)}px)`;
        });
    }

    // ---------------------------------------------------------------- Glyphes (vrai glyph.js, temps manuel)
    const glyphs = [], G = {};
    let seed = 3;
    for (const el of document.querySelectorAll('[data-glyph]')) {
        const g = Glyph.mount(el, { variant: el.dataset.glyph, manual: true, seed: (seed += 17) });
        glyphs.push(g); G[el.id] = g;
    }
    const script = [
        [0.0, () => { G.hero.lookAt(0, 0); G.hero.turnTo(0, 0); }],
        [1.1, () => G.hero.blink()],
        [1.7, () => { G.hero.lookAt(-0.85, -0.1); G.hero.turnTo(-0.75, -5); }],
        [2.4, () => { G.hero.lookAt(0.85, 0.15); G.hero.turnTo(0.75, 6); }],
        [3.0, () => { G.hero.lookAt(0, 0); G.hero.turnTo(0, 0); }],
        [3.2, () => G.hero.blink()],
        [4.2, () => { G.hero.lookAt(null); G.hero.turnTo(null); G.row4.setState('working'); G.row0.setState('working'); G.row3.setState('waiting'); }],
        [6.1, () => { for (const k of ['hero', 'row0', 'row1', 'row3', 'row4', 'row5']) { G[k].setState('idle'); G[k].lookAt(0, 0); G[k].turnTo(0, 0); } }],
        [6.3, () => { for (const k of ['hero', 'row1', 'row4']) G[k].blink(); }],
        [6.45, () => { for (const k of ['row0', 'row3', 'row5']) G[k].blink(); }],
        [OUT, () => { G.outroNova.lookAt(0, 0); G.outroNova.turnTo(0, 0); }],
        [OUT + 1.7, () => G.outroNova.blink()],
        [OUT + 2.7, () => G.outroNova.setState('done')],
        [OUT + 4.3, () => { G.outroNova.setState('idle'); G.outroNova.lookAt(0, 0); }],
    ];

    // ---------------------------------------------------------------- caméra du téléphone
    const pk = [[PHONE_START - 0.3, { x: 2150, y: 540, s: 1, ry: -32, op: 0, blur: 14 }], [PHONE_START + 1.1, { ...SIDE.R, op: 1, blur: 0 }, E.expo]];
    for (let i = 1; i < SEGMENTS.length; i++) {
        const a = SEGMENTS[i - 1], b = SEGMENTS[i];
        if (a.side === b.side) continue;
        pk.push([b.t0 - 0.55, { ...SIDE[a.side] }], [b.t0 + 0.55, { ...SIDE[b.side] }, E.inout]);
    }
    pk.push([PHONE_END - 0.6, {}], [PHONE_END + 0.25, { y: 790, s: 0.88, op: 0, blur: 16 }, E.inc]);
    const PHONE = keys(pk);

    // ---------------------------------------------------------------- une image
    let shown = -1;
    function clipFrame(t) {
        const c = clamp(C0 + (t - PHONE_START), C0, C1);
        return Math.min(DEMO.frames || 1e9, Math.max(1, Math.round(c * 60) + 1));   // ffmpeg numérote à partir de 1
    }
    function setShot(n) {
        if (!FRAMES || n === shown) return null;
        shown = n;
        shot.src = `${FRAMES}/p${String(n).padStart(5, '0')}.jpg`;
        return shot.decode().catch(() => {});
    }
    function glyphAt(el, x, y, s, op, blur = 0) {
        el.style.transform = `translate(${px(x)}, ${px(y)}) translate(-50%, -50%) scale(${s.toFixed(4)})`;
        el.style.opacity = clamp(op).toFixed(3);
        el.style.filter = blur > 0.05 ? `blur(${blur.toFixed(2)}px)` : 'none';
    }
    const blobs = document.querySelectorAll('.blob');

    function update(t) {
        [[560, 380, 0.17, 0], [1380, 700, 0.13, 2], [1200, 260, 0.11, 4]].forEach(([x, y, f, ph], i) => {
            const b = blobs[i];
            b.style.transform = `translate(${px(x + Math.sin(t * f * 2 + ph) * 140 - b.offsetWidth / 2)}, ${px(y + Math.cos(t * f * 1.6 + ph) * 90 - b.offsetHeight / 2)})`;
            b.style.opacity = ((i === 0 ? 0.9 : 0.75) * E.out(p(t, 0, 2.2))).toFixed(3);
        });

        // Intro : Nova puis la famille
        const slot = i => 960 + (i - 2.5) * 236;
        const move = E.inout(p(t, 3.6, 4.6));
        const exitOf = i => E.inout(p(t, 7.0 + i * 0.05, 7.75 + i * 0.05));
        {
            const kin = E.back(p(t, 0.25, 1.45)), x = lerp(960, slot(2), move), y = 420 + 10 * move + Math.sin(t * 1.5 + 2) * 6 * move;
            const s = lerp(lerp(0.45, 1, kin), 170 / 360, move), ex = exitOf(2);
            glyphAt(hero, x, y + ex * 60, s * (1 - ex * 0.35), E.out(p(t, 0.25, 0.9)) * (1 - ex), (1 - E.out(p(t, 0.25, 1.1))) * 18 + ex * 14);
        }
        row.forEach((el, i) => {
            if (!el) return;
            const d = Math.abs(i - 2), tin = 4.0 + d * 0.13, k = E.back(p(t, tin, tin + 0.75)), ex = exitOf(i);
            glyphAt(el, slot(i), 430 + (1 - k) * 40 + Math.sin(t * 1.5 + i) * 6 + ex * 60, Math.max(0, k) * (1 - ex * 0.35), E.out(p(t, tin, tin + 0.35)) * (1 - ex), ex * 14);
        });
        reveal(H.a1, t, 1.0, 3.3); reveal(H.a2, t, 1.5, 3.35);
        reveal(H.b1, t, 4.4, 6.9); reveal(H.b2, t, 5.0, 6.95);

        // Plans téléphone : titres calés sur chaque segment
        const span = k => { const list = SEGMENTS.filter(s => s.head === k); return [list[0].t0, list[list.length - 1].t1]; };
        for (const k of ['A', 'B', 'C', 'D']) {
            const [a, b] = span(k);
            reveal(H[k + '1'], t, a + 0.55, b - 0.75);
            reveal(H[k + '2'], t, a + 1.1, b - 0.7, 0.04);
            if (H[k + '3']) reveal(H[k + '3'], t, a + 1.5, b - 0.65, 0.04);
        }
        {
            const v = track(t, PHONE), bob = Math.sin(t * 1.1) * 7, rz = Math.sin(t * 0.7) * 1.0;
            phone.style.transform = `translate(${px(v.x)}, ${px(v.y + bob)}) translate(-50%, -50%) perspective(2000px) rotateY(${(v.ry + Math.sin(t * 0.45) * 2.5).toFixed(2)}deg) rotateZ(${rz.toFixed(2)}deg) scale(${v.s.toFixed(4)})`;
            phone.style.opacity = v.op.toFixed(3);
            phone.style.filter = v.blur > 0.05 ? `blur(${v.blur.toFixed(2)}px)` : 'none';
            phone.style.display = v.op < 0.002 ? 'none' : '';
        }

        // Signature
        {
            const k = E.back(p(t, OUT, OUT + 1.15)), y = 360 + Math.sin(t * 1.4) * 6;
            glyphAt(outroNova, 960, y + (1 - E.expo(p(t, OUT, OUT + 1.35))) * 50, lerp(0.4, 1, k), E.out(p(t, OUT, OUT + 0.55)), (1 - E.out(p(t, OUT, OUT + 0.85))) * 16);
            outroNova.style.zIndex = 40;
            orbit.forEach((el, i) => {
                const tin = OUT + 0.6 + i * 0.11, k2 = E.expo(p(t, tin, tin + 1.2));
                const a = -Math.PI / 2 + i * (2 * Math.PI / 5) + t * 0.32, r = lerp(80, 330, k2), depth = Math.sin(a);
                el.style.zIndex = depth > 0 ? 45 : 35;
                glyphAt(el, 960 + Math.cos(a) * r, 370 + depth * r * 0.24, (0.78 + depth * 0.22) * k2, E.out(p(t, tin, tin + 0.5)) * (0.55 + 0.45 * (depth + 1) / 2), (1 - depth) * 1.2 + (1 - k2) * 10);
            });
            reveal(H.f1, t, OUT + 0.85, null, 0.07, 1.2);
            reveal(H.f2, t, OUT + 1.5, null, 0.05);
            reveal(H.f3, t, OUT + 2.15, null, 0.03);
            const r = H.f1._w[0].parentElement.getBoundingClientRect(), lk = E.expo(p(t, OUT + 0.7, OUT + 1.75));
            outroLogo.style.transform = `translate(${px(r.left - 70 - (1 - lk) * 20)}, ${px(r.top + r.height / 2 - 8)}) translate(-50%, -50%) rotate(${((1 - lk) * -60).toFixed(2)}deg) scale(${(0.6 + 0.4 * lk).toFixed(3)})`;
            outroLogo.style.opacity = E.out(p(t, OUT + 0.7, OUT + 1.25)).toFixed(3);
        }
        fade.style.opacity = (1 - E.out(p(t, 0, 0.6)) + E.inout(p(t, DURATION - 0.9, DURATION))).toFixed(3);
        return setShot(clipFrame(t));
    }

    // ---------------------------------------------------------------- boucle
    let frame = 0, done = 0;
    async function advance(target) {
        let wait = null;
        while (frame <= target) {
            const t = frame / FPS;
            while (done < script.length && script[done][0] <= t) script[done++][1]();
            for (const g of glyphs) g.step(1 / FPS);
            if (frame === target) wait = update(t);
            frame++;
        }
        if (wait) await wait;
        return frame;
    }
    (document.fonts ? document.fonts.ready : Promise.resolve()).then(() => {
        window.renderFrame = advance;
        window.TOTAL_FRAMES = Math.round(DURATION * FPS);
        window.DURATION = DURATION;
        advance(0);
    });
})();
