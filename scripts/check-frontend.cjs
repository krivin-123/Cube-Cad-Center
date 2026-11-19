const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../public');
const files = fs.readdirSync(root).filter(name => name.endsWith('.html'));
const errors = [];
for (const name of files) {
    const html = fs.readFileSync(path.join(root, name), 'utf8');
    let index = 0;
    for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        if (/src=|application\/ld\+json|type=["']module/.test(script[1])) continue;
        try { new vm.Script(script[2], { filename: `${name}:script-${++index}` }); }
        catch (error) { errors.push(error.message); }
    }
    // Check actual HTML attributes, excluding JS templates and inline scripts.
    const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    for (const match of markup.matchAll(/\b(?:href|src|srcset)=["']([^"']+)["']/g)) {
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
}
new vm.Script(fs.readFileSync(path.join(root, 'assets/js/ux.js'), 'utf8'));
if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
console.log(`Validated scripts and local links/assets in ${files.length} HTML pages.`);
