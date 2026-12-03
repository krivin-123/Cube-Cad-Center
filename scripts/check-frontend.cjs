const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../public');
const collectHtml = (dir, base = '') => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = base ? `${base}/${entry.name}` : entry.name;
        if (entry.isDirectory()) out.push(...collectHtml(path.join(dir, entry.name), rel));
        else if (entry.name.endsWith('.html')) out.push(rel);
    }
    return out;
};

const files = collectHtml(root);
const errors = [];

for (const name of files) {
    const html = fs.readFileSync(path.join(root, name), 'utf8');
    let index = 0;
    for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        if (/src=|application\/ld\+json|type=["']module/.test(script[1])) continue;
        try { new vm.Script(script[2], { filename: `${name}:script-${++index}` }); }
        catch (error) { errors.push(error.message); }
    }

    const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');

    // Check duplicate element IDs
    const seenIds = new Set();
    for (const idMatch of markup.matchAll(/\bid=["']([^"']+)["']/g)) {
        if (seenIds.has(idMatch[1])) errors.push(`${name}: duplicate id "${idMatch[1]}"`);
        seenIds.add(idMatch[1]);
    }

    // Validate href/src URLs
    for (const match of markup.matchAll(/\b(?:href|src)=["']([^"']+)["']/g)) {
        const value = match[1];
        if (/^(?:https?:|tel:|mailto:|data:|javascript:)/.test(value) || value.includes('${')) continue;
        const url = new URL(value, `https://local.test/${name}`);
        if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/admin/')) continue;
        let target = path.join(root, decodeURIComponent(url.pathname));
        if (url.pathname === '/') target = path.join(root, 'index.html');
        else if (!path.extname(target)) target += '.html';
        if (!fs.existsSync(target)) { errors.push(`${name}: missing ${value}`); continue; }
        if (url.hash && target.endsWith('.html')) {
            const destination = fs.readFileSync(target, 'utf8');
            const id = decodeURIComponent(url.hash.slice(1));
            if (!destination.includes(`id="${id}"`) && !destination.includes(`id='${id}'`)) errors.push(`${name}: missing anchor ${value}`);
        }
    }

    // Validate comma-separated srcset assets
    for (const match of markup.matchAll(/\bsrcset=["']([^"']+)["']/g)) {
        for (const candidate of match[1].split(',')) {
            const urlPart = candidate.trim().split(/\s+/)[0];
            if (!urlPart || /^(?:https?:|data:)/.test(urlPart)) continue;
            const url = new URL(urlPart, `https://local.test/${name}`);
            const target = path.join(root, decodeURIComponent(url.pathname));
            if (!fs.existsSync(target)) errors.push(`${name}: missing srcset asset ${urlPart}`);
        }
    }
}

new vm.Script(fs.readFileSync(path.join(root, 'assets/js/ux.js'), 'utf8'));
if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
console.log(`Validated scripts, IDs, and local links/assets in ${files.length} HTML pages.`);
