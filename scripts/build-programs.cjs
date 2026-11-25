const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const { programs, featured } = require('../content/programs.json');
const esc = value => String(value).replace(/[&<>"']/g, char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const url = p => `/syllabus-${p.id}`;
const bullets = values => `<ul>${values.map(value => `<li>${esc(value)}</li>`).join('')}</ul>`;
const menu = () => `<details class="program-menu"><summary>Programs <span aria-hidden="true">⌄</span></summary><div class="program-menu-panel"><a href="/explore" class="program-menu-all">Explore all programs</a>${programs.map(p=>`<a href="${url(p)}">${esc(p.name)}<span>${p.courses.length} courses</span></a>`).join('')}</div></details>`;
function card(p) {
    return `<article class="program-card" data-program="${p.id}">
      ${p.image ? `<img class="program-image" src="/assets/images/${p.image}" alt="" width="600" height="320" loading="lazy">` : '<div class="program-image program-illustration" aria-hidden="true"><span class="material-symbols-outlined">precision_manufacturing</span><span>DESIGN · MODEL · ANALYZE</span></div>'}
      <div class="program-card-body"><span class="program-count">${p.courses.length} courses</span><h3>${esc(p.name)}</h3><p>${esc(p.description)}</p>
      <h4>Courses covered</h4><p class="program-software">${p.courses.map(c=>esc(c.name)).join(' · ')}</p>
      <h4>Key topics</h4>${bullets(p.highlights)}<a class="btn-secondary" href="${url(p)}" aria-label="Explore ${esc(p.name)} courses">Explore program</a></div></article>`;
}
function replaceRegion(html, name, content) {
    const pattern = new RegExp(`<!-- ${name}:start -->[\\s\\S]*?<!-- ${name}:end -->`, 'g');
    if (!pattern.test(html)) throw new Error(`Missing generated region: ${name}`);
    return html.replace(pattern, `<!-- ${name}:start -->\n${content}\n<!-- ${name}:end -->`);
}
const publicRoot = path.join(root, 'public');
for (const filename of ['index.html','explore.html']) {
    const file = path.join(publicRoot, filename);
    let html = fs.readFileSync(file,'utf8');
    html = replaceRegion(html, 'program-menu', menu());
    if (filename === 'index.html') {
        const selected = featured.map(id => programs.find(p => p.id === id));
        if (selected.length !== 3 || selected.some(p => !p)) throw new Error('Exactly three valid featured programs are required');
        html = replaceRegion(html, 'featured-programs', `<div class="program-grid" id="course-grid">${selected.map(card).join('\n')}</div>`);
        html = replaceRegion(html, 'mobile-programs', `<details class="mobile-program-list"><summary>Programs</summary>${programs.map(p=>`<a class="mobile-link" href="${url(p)}">${esc(p.name)}</a>`).join('')}<a href="/explore">Explore all programs</a></details>`);
        html = replaceRegion(html, 'footer-programs', programs.map(p=>`<li><a href="${url(p)}">${esc(p.name)}</a></li>`).join('')+'<li><a href="/explore">View all programs</a></li>');
    } else {
        html = replaceRegion(html, 'catalog-programs', `<div class="program-grid catalog-grid">${programs.map(card).join('\n')}</div>`);
    }
    fs.writeFileSync(file, html);
}
const template = fs.readFileSync(path.join(root,'content/program-page.html'),'utf8');
for (const p of programs) {
    const content = `<section class="program-intro"><a class="program-back" href="/explore">All programs</a><span class="program-count">${p.courses.length} courses covered</span><h1>${esc(p.name)}</h1><p>${esc(p.description)}</p><a class="btn-primary" href="/#book-appointment">Discuss this program</a></section>
    <section class="program-detail"><div class="program-overview"><h2>What you’ll learn</h2>${bullets(p.highlights)}</div>
    <div class="course-index"><h2>Courses covered</h2><p>Select a course to see its important topics.</p><div>${p.courses.map(c=>`<a href="#${c.id}">${esc(c.name)}</a>`).join('')}</div></div>
    <div class="course-topic-grid">${p.courses.map(c=>`<article id="${c.id}" class="course-topic"><h3>${esc(c.name)}</h3>${bullets(c.topics)}</article>`).join('')}</div>
    <div class="course-advice"><h2>Find the right course for your goals</h2><p>Contact our team for current fees, duration, batch schedules and course availability.</p><a class="btn-primary" href="/#book-appointment">Book a consultation</a></div></section>`;
    const html = template.replaceAll('{{TITLE}}',esc(p.name)).replaceAll('{{DESCRIPTION}}',esc(p.description)).replace('{{MENU}}',menu()).replace('{{CONTENT}}',content);
    fs.writeFileSync(path.join(publicRoot,`syllabus-${p.id}.html`),html);
}
console.log('Built 3 featured programs, the 5-program catalog and all course topic pages.');
