/* Pixel-art ants of the colony, drawn on a 16 × 16 grid seen from above.
 * One half is written below and mirrored, so every ant is exactly symmetrical.
 * A running ant walks: the two halves swap their leg frames (tripod gait). */
(() => {
    'use strict';
    // Body: b = shell, h = highlight, s = shade, e = eye, m = mandible.
    // Head, thorax and abdomen are separated by one-pixel waists.
    const BODY = [
        '........',
        '........',
        '......m.',
        '......bb',
        '.....bhb',
        '.....ebb',
        '......bb',
        '.......s',
        '......hb',
        '......bb',
        '.......s',
        '......bb',
        '.....bhb',
        '.....hbb',
        '.....sbb',
        '......ss',
    ];
    // Curved antennae (still) and the two leg positions.
    const ANTENNAE = [
        '...a....',
        '..a.....',
        '...aa...',
        '.....a..',
    ];
    const LEGS = [
        ['........', '........', '........', '........', '........', '.a......', '..aa....', '....a...',
            '.....a..', '...aaa..', '..a..a..', '.a..a...', '...a....', '...a....', '..a.....', '.a......'],
        ['........', '........', '........', '........', '........', '........', '.a......', '..aa....',
            '....aa..', '.....a..', '.aaaaa..', 'a...a...', '...a....', '..a.....', '..a.....', '........'],
    ];
    // Only the queen has wings, folded along her abdomen.
    const WINGS = [
        '........', '........', '........', '........', '........', '........', '........', '........',
        '........', '........', '.....w..', '....ww..', '...ww...', '...ww...', '..ww....', '..w.....',
    ];
    const COLORS = { amber: '#e2b05e', mint: '#72d2ad', lilac: '#b79cf0', coral: '#ea8b72', sky: '#6fb6ea', rose: '#e78cb5' };
    const WORKERS = ['mint', 'lilac', 'coral', 'sky', 'rose'];

    // One path per letter: far lighter than one element per pixel.
    function paths(rows, side) {
        const found = {};
        rows.forEach((row, y) => {
            for (let x = 0; x < row.length; x++) {
                const key = row[x];
                if (key === '.') continue;
                found[key] = (found[key] || '') + `M${side === 'left' ? x : 15 - x} ${y}h1v1h-1z`;
            }
        });
        return Object.entries(found).map(([key, d]) => `<path class="zant-${key}" d="${d}"/>`).join('');
    }
    const half = side => paths(BODY, side) + paths(ANTENNAE, side);
    const frame = (left, right) => paths(LEGS[left], 'left') + paths(LEGS[right], 'right');
    const still = half('left') + half('right');
    const walkA = frame(0, 1), walkB = frame(1, 0), standing = frame(0, 0);
    const wings = paths(WINGS, 'left') + paths(WINGS, 'right');

    function hash(value) {
        let total = 0;
        for (const character of String(value || '')) total = (total * 31 + character.charCodeAt(0)) >>> 0;
        return total;
    }
    // The coordinator is the amber queen (with wings); workers keep one colour each.
    const colorFor = (id, lead) => lead ? 'amber' : WORKERS[hash(id) % WORKERS.length];

    function markup({ lead = false, running = false } = {}) {
        const legs = running
            ? `<g class="zant-walk-a">${walkA}</g><g class="zant-walk-b">${walkB}</g>`
            : `<g>${standing}</g>`;
        return `<svg viewBox="0 0 16 16" shape-rendering="crispEdges" aria-hidden="true">${lead ? wings : ''}${legs}${still}</svg>`;
    }
    function icon({ id = '', lead = false, running = false, color, size = 32, className = '' } = {}) {
        const span = document.createElement('span');
        span.className = 'zant' + (running ? ' is-walking' : '') + (className ? ' ' + className : '');
        // As an attribute too: a saved conversation keeps no inline style.
        span.dataset.zant = COLORS[color] ? color : colorFor(id, lead);
        span.style.setProperty('--zant-size', size + 'px');
        span.setAttribute('aria-hidden', 'true');
        span.innerHTML = markup({ lead, running });
        return span;
    }
    window.ZaalisAnts = { icon, markup, colorFor, COLORS };
})();
