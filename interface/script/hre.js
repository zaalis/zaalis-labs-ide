// Plain SVG survives saving and restoring a conversation.
(() => {
    'use strict';
    function preview(event, en) {
        const panel = document.createElement('details');
        panel.className = 'hre-preview';
        panel.open = true;
        const title = document.createElement('summary');
        const phase = event.phase === 'done' ? (en ? 'Completed' : 'Terminé')
            : event.phase === 'error' ? (en ? 'Failed' : 'Échec') : (en ? 'Running…' : 'En cours…');
        title.textContent = 'HRE  ·  ' + event.name + '  /  ' + phase;
        panel.append(title);
        function line(text) {
            const row = document.createElement('div');
            row.textContent = text;
            panel.append(row);
        }
        if (event.error) line(event.error);
        if (event.qe) {
            const q = event.qe;
            line(q.program + ' · H₂ · ' + q.distance + ' pm · ' + q.cell + ' bohr');
            line('E = ' + q.energy + ' Ry · ' + (en ? 'Cutoff ' : 'Coupure ') + q.cutoff + ' Ry');
        }
        const plot = event.plot;
        if (plot?.points?.length > 1) {
            const xs = plot.points.map(p => p[0]), ys = plot.points.map(p => p[1]);
            const xmin = Math.min(...xs), xmax = Math.max(...xs), ymin = Math.min(...ys), ymax = Math.max(...ys);
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('viewBox', '0 0 420 184');
            svg.setAttribute('role', 'img');
            svg.setAttribute('aria-label', plot.y + ' / ' + plot.x);
            function element(tag, attributes, text) {
                const child = document.createElementNS(svg.namespaceURI, tag);
                for (const [k,v] of Object.entries(attributes)) child.setAttribute(k, v);
                if (text) child.textContent = text;
                svg.append(child);
            }
            const fmt = n => Number(n.toPrecision(4)).toString();
            for (let i = 0; i <= 4; i++) {
                const y = 24 + i * 31;
                element('line', {x1: 60, x2: 390, y1: y, y2: y, stroke: 'currentColor', opacity: .16});
                element('text', {x: 54, y: y+4, 'text-anchor': 'end'}, fmt(ymax-i*(ymax-ymin)/4));
                element('text', {x: 60+i*82.5, y: 164, 'text-anchor': 'middle'}, fmt(xmin+i*(xmax-xmin)/4));
            }
            element('text', {x: 60, y: 14}, plot.y);
            element('text', {x: 225, y: 181, 'text-anchor': 'middle'}, plot.x);
            const coords = plot.points.map(([x,y]) => [60+330*(x-xmin)/(xmax-xmin || 1), 148-124*(y-ymin)/(ymax-ymin || 1)]);
            if (event.name === 'atom') {
                for (const [cx,cy] of coords) element('circle', {cx,cy,r:3, fill:'#29b6ab'});
            } else element('polyline', {points:coords.join(' '),fill:'none',stroke:'#29b6ab','stroke-width':2.3});
            panel.append(svg);
        }
        for (const [key,c] of Object.entries(event.checks || {})) {
            line((c.within_tolerance ? '✓ ' : '⚠ ') + key + ' · ' + c.value.toPrecision(8) + ' ' + c.unit + ' · Δ NIST ' + c.error_ppm.toFixed(2) + ' ppm / ' + c.tolerance_ppm);
        }
        if (event.sha256) line('ID  ' + event.id);
        return panel;
    }
    window.HrePreview = preview;
})();
