const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const { programs, featured, softwareCourses = [] } = require('../content/programs.json');

const esc = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const disciplineUrl = p => `/syllabus-${p.id}`;
const bullets = values => `<ul>${values.map(value => `<li>${esc(value)}</li>`).join('')}</ul>`;

const imgTag = (imageId, { cls = 'program-image', sizes = '(max-width: 767px) 100vw, 480px', alt = '', lazy = true, eager = false } = {}) => {
    const src600 = `/assets/images/programs/${esc(imageId)}-600.webp`;
    const src1200 = `/assets/images/programs/${esc(imageId)}-1200.webp`;
    const loadingAttr = lazy && !eager ? ' loading="lazy"' : '';
    const fetchAttr = eager ? ' fetchpriority="high"' : '';
    return `<img class="${cls}" src="${src1200}" srcset="${src600} 600w, ${src1200} 1200w" sizes="${sizes}" alt="${esc(alt)}" width="1200" height="800"${loadingAttr}${fetchAttr} decoding="async">`;
};

const menu = () => `<details class="program-menu"><summary>Programs <span aria-hidden="true">⌄</span></summary><div class="program-menu-panel"><a href="/explore" class="program-menu-all">Explore ${programs.length} programs + ${softwareCourses.length} software courses</a><div class="program-menu-group">Discipline Programs (${programs.length})</div>${programs.map(p => `<a href="${disciplineUrl(p)}">${esc(p.name)}<span>${p.courses.length} courses</span></a>`).join('')}<div class="program-menu-group">Software Courses (${softwareCourses.length})</div>${softwareCourses.map(c => `<a href="${c.route}">${esc(c.name)}<span>${esc(c.category)}</span></a>`).join('')}</div></details>`;

function disciplineCard(p, { eager = false, isHomepage = false } = {}) {
    return `<article class="program-card" data-program="${esc(p.id)}">
      <div class="program-media">${imgTag(p.image.id, { cls: 'program-image', sizes: isHomepage ? '(max-width: 1023px) 100vw, 380px' : '(max-width: 640px) 100vw, 560px', alt: '', lazy: !eager, eager })}</div>
      <div class="program-card-body"><span class="program-count">${p.courses.length} courses</span><h3>${esc(p.name)}</h3><p>${esc(p.description)}</p>
      <h4>Courses covered</h4><p class="program-software">${p.courses.map(c => esc(c.name)).join(' · ')}</p>
      <h4>Key topics</h4>${bullets(p.highlights)}<a class="btn-secondary" href="${disciplineUrl(p)}" aria-label="Explore ${esc(p.name)} program">Explore program</a></div></article>`;
}

function softwareCard(c) {
    const sharedBadge = c.isSharedSyllabus ? `<p class="course-topic-note">Shared syllabus covering SolidWorks, Creo, Inventor &amp; Fusion 360.</p>` : '';
    const summaryText = c.description ? `<p style="color: var(--muted); font-size: .9375rem; margin-bottom: .85rem;">${esc(c.description)}</p>` : '';
    return `<article data-course="${esc(c.slug)}" class="course-topic">
      <div class="course-topic-media">${imgTag(c.image.id, { cls: 'course-topic-image', sizes: '(max-width: 640px) 100vw, 560px', alt: '', lazy: true })}</div>
      <span class="course-topic-meta">${esc(c.category)}</span>
      <h3>${esc(c.name)}</h3>
      ${sharedBadge}${summaryText}${bullets(c.highlights)}
      <div class="course-topic-actions"><a class="btn-secondary" href="${c.route}" aria-label="View full ${esc(c.name)} course and syllabus">View syllabus</a></div>
    </article>`;
}

function renderSectionGroups(groups) {
    return groups.map(g => {
        if (g.kind === 'subheading') return `<h4>${esc(g.text)}</h4>`;
        if (g.kind === 'list') return bullets(g.items);
        return `<p>${esc(g.text)}</p>`;
    }).join('');
}

function renderSchedule(schedule) {
    if (!schedule || !schedule.weeks || !schedule.weeks.length) return '';
    const weeksHtml = schedule.weeks.map((week, idx) => {
        const introHtml = week.intro ? `<p style="grid-column: 1 / -1; color: var(--muted);">${esc(week.intro)}</p>` : '';
        const daysHtml = week.days.map(day => {
            const topicsHtml = day.topics.length ? bullets(day.topics) : '';
            return `<div class="schedule-day"><h4>${esc(day.title)}</h4>${topicsHtml}</div>`;
        }).join('');
        return `<details class="schedule-week"${idx === 0 ? ' open' : ''}>
          <summary><span>${esc(week.title)}</span><span class="schedule-chevron" aria-hidden="true">${week.days.length} modules ⌄</span></summary>
          <div class="schedule-week-body">${introHtml}${daysHtml}</div>
        </details>`;
    }).join('\n');

    return `<div id="curriculum-schedule" class="program-overview">
      <div class="schedule-header">
        <div>
          <h2>${esc(schedule.title)}</h2>
          ${schedule.intro ? `<p style="color: var(--muted); max-width: 72ch; margin-top: .4rem;">${esc(schedule.intro)}</p>` : ''}
        </div>
        <button type="button" class="schedule-toggle-all" aria-expanded="false">Expand all weeks</button>
      </div>
      ${weeksHtml}
    </div>`;
}

function replaceRegion(html, name, content) {
    const pattern = new RegExp(`<!-- ${name}:start -->[\\s\\S]*?<!-- ${name}:end -->`, 'g');
    if (!pattern.test(html)) throw new Error(`Missing generated region: ${name}`);
    return html.replace(pattern, `<!-- ${name}:start -->\n${content}\n<!-- ${name}:end -->`);
}

const publicRoot = path.join(root, 'public');
const coursesDir = path.join(publicRoot, 'courses');
fs.mkdirSync(coursesDir, { recursive: true });

// 1. Update index.html & explore.html
for (const filename of ['index.html', 'explore.html']) {
    const file = path.join(publicRoot, filename);
    let html = fs.readFileSync(file, 'utf8');
    html = replaceRegion(html, 'program-menu', menu());
    if (filename === 'index.html') {
        const selected = featured.map(id => programs.find(p => p.id === id));
        if (selected.length !== 3 || selected.some(p => !p)) throw new Error('Exactly three valid featured programs are required');
        html = replaceRegion(html, 'featured-programs', `<div class="program-grid" id="course-grid">${selected.map(p => disciplineCard(p, { isHomepage: true })).join('\n')}</div>`);
        html = replaceRegion(html, 'mobile-programs', `<details class="mobile-program-list"><summary>Programs</summary><div class="mobile-program-group">Discipline Programs (${programs.length})</div>${programs.map(p => `<a class="mobile-link" href="${disciplineUrl(p)}">${esc(p.name)}</a>`).join('')}<div class="mobile-program-group">Software Courses (${softwareCourses.length})</div>${softwareCourses.map(c => `<a class="mobile-link" href="${c.route}">${esc(c.name)}</a>`).join('')}<a href="/explore">Explore ${programs.length} programs + ${softwareCourses.length} software courses</a></details>`);
        html = replaceRegion(html, 'footer-programs', programs.map(p => `<li><a href="${disciplineUrl(p)}">${esc(p.name)}</a></li>`).join('') + `<li><a href="/explore#software-courses">17 Software Training Courses</a></li><li><a href="/explore">View all programs</a></li>`);
    } else {
        const softwareSection = `\n<div id="software-courses" class="program-overview" style="margin-top: 3rem;">
          <h2>Software Training Courses (${softwareCourses.length})</h2>
          <p style="color: var(--muted); margin-bottom: 1.5rem;">Focused training across CAD, BIM, visualization, structural and engineering simulation tools. Solidworks Training shares a combined curriculum for SolidWorks, Creo, Inventor &amp; Fusion 360.</p>
          <div class="course-topic-grid">${softwareCourses.map(softwareCard).join('\n')}</div>
        </div>`;
        html = replaceRegion(html, 'catalog-programs', `<div id="discipline-programs" class="program-grid catalog-grid">${programs.map((p, idx) => disciplineCard(p, { eager: idx < 2 })).join('\n')}</div>${softwareSection}`);
    }
    fs.writeFileSync(file, html);
}

// 2. Build the 5 Discipline Pages (/syllabus-*.html)
const template = fs.readFileSync(path.join(root, 'content/program-page.html'), 'utf8');
for (const p of programs) {
    const overviewLead = p.detail?.leadHeading ? `<p class="program-intro-lead">${esc(p.detail.leadHeading)}</p>` : '';
    const extraIntro = p.detail?.intro?.length ? `<p>${esc(p.detail.intro[0])}</p>` : '';
    const disciplineSectionsHtml = (p.detail?.sections || []).length
        ? `<div class="program-overview">
             <h2>Program Overview &amp; Scope</h2>
             <div class="detail-section-grid">
               ${p.detail.sections.map(sec => `<article class="detail-section-card"><h3>${esc(sec.title)}</h3>${renderSectionGroups(sec.groups)}</article>`).join('')}
             </div>
           </div>`
        : '';

    const nestedCourseCards = p.courses.map(c => {
        const thumbHtml = c.image ? `<div class="course-topic-media">${imgTag(c.image.id, { cls: 'course-topic-image', sizes: '(max-width: 640px) 100vw, 560px', alt: '', lazy: true })}</div>` : '';
        const noteHtml = c.note ? `<p class="course-topic-note">${esc(c.note)}</p>` : '';
        const actionHtml = c.courseRoute
            ? `<div class="course-topic-actions"><a class="btn-secondary" href="${c.courseRoute}" aria-label="View full ${esc(c.name)} syllabus and schedule">View full course syllabus</a></div>`
            : `<div class="course-topic-actions"><a class="btn-secondary" href="/#book-appointment" aria-label="Inquire about Interior Design training with ${esc(c.name)}">Inquire about Interior Design</a></div>`;
        return `<article id="${esc(c.id)}" class="course-topic">${thumbHtml}<h3>${esc(c.name)}</h3>${noteHtml}${bullets(c.topics)}${actionHtml}</article>`;
    }).join('');

    const content = `<section class="program-intro">
      <a class="program-back" href="/explore">All programs &amp; courses</a>
      <div class="program-intro-split">
        <div>
          <span class="program-count">Discipline Program · ${p.courses.length} courses covered</span>
          <h1>${esc(p.name)}</h1>
          ${overviewLead}<p>${esc(p.description)}</p>${extraIntro}
          <div class="program-intro-actions">
            <a class="btn-primary" href="/#book-appointment">Discuss this program</a>
            <a class="btn-secondary" href="#courses-covered">View ${p.courses.length} courses</a>
          </div>
        </div>
        <div class="program-intro-media">
          ${imgTag(p.image.id, { cls: 'detail-hero-image', sizes: '(max-width: 900px) 100vw, 480px', alt: p.image.alt, lazy: false, eager: true })}
        </div>
      </div>
    </section>
    <section class="program-detail">
      <div class="program-overview"><h2>What you’ll learn</h2>${bullets(p.highlights)}</div>
      <div id="courses-covered" class="course-index">
        <h2>Courses covered (${p.courses.length})</h2>
        <p>Select a course below for its contextual focus in ${esc(p.name)}, or open its dedicated course page and schedule.</p>
        <div>${p.courses.map(c => `<a href="#${esc(c.id)}">${esc(c.name)}</a>`).join('')}</div>
      </div>
      <div class="course-topic-grid">${nestedCourseCards}</div>
      ${disciplineSectionsHtml}
      <div class="course-advice">
        <h2>Find the right course for your goals</h2>
        <p>Contact our team for current fees, duration, batch schedules and course availability.</p>
        <a class="btn-primary" href="/#book-appointment">Book a consultation</a>
      </div>
    </section>`;

    const html = template
        .replaceAll('{{TITLE}}', esc(p.name))
        .replaceAll('{{DESCRIPTION}}', esc(p.description))
        .replace('{{MENU}}', menu())
        .replace('{{CONTENT}}', content);
    fs.writeFileSync(path.join(publicRoot, `syllabus-${p.id}.html`), html);
}

// 3. Build the 17 Software Course Detail Pages (/courses/<slug>.html)
for (const c of softwareCourses) {
    const sharedBanner = c.isSharedSyllabus
        ? `<div class="program-shared-banner"><strong>Shared Syllabus:</strong> ${esc(c.subtitle)}. Covers SolidWorks, Creo, Inventor &amp; Fusion 360 in one combined training curriculum.</div>`
        : '';

    const introParagraphs = (c.intro || []).map(p => `<p>${esc(p)}</p>`).join('');
    const scheduleBtn = c.schedule ? `<a class="btn-secondary" href="#curriculum-schedule">View published schedule</a>` : '';

    const sectionsHtml = (c.sections || []).length
        ? `<div class="program-overview">
             <div class="detail-section-grid">
               ${c.sections.map(sec => `<article class="detail-section-card"><h2>${esc(sec.title)}</h2>${renderSectionGroups(sec.groups)}</article>`).join('')}
             </div>
           </div>`
        : '';

    const scheduleHtml = renderSchedule(c.schedule);
    const conclusionHtml = c.conclusion ? `<p style="color: var(--ink); font-weight: 500; margin-top: 1.25rem;">${esc(c.conclusion)}</p>` : '';
    const conditionHtml = c.conditionNote ? `<p class="source-condition-note">${esc(c.conditionNote)}</p>` : '';

    const relatedLinks = (c.relatedDisciplines || []).map(dId => {
        const dp = programs.find(x => x.id === dId);
        return dp ? `<a href="${disciplineUrl(dp)}">${esc(dp.name)}</a>` : '';
    }).filter(Boolean).join('');

    const content = `<section class="program-intro">
      <a class="program-back" href="/explore#software-courses">All 17 software courses</a>
      <div class="program-intro-split">
        <div>
          <span class="program-count">Software Course · ${esc(c.category)}</span>
          <h1>${esc(c.name)}</h1>
          ${c.subtitle && !c.isSharedSyllabus ? `<p class="program-intro-lead">${esc(c.subtitle)}</p>` : ''}
          ${sharedBanner}
          ${introParagraphs}
          <div class="program-intro-actions">
            <a class="btn-primary" href="/#book-appointment">Book Counseling / Demo</a>
            ${scheduleBtn}
          </div>
        </div>
        <div class="program-intro-media">
          ${imgTag(c.image.id, { cls: 'detail-hero-image', sizes: '(max-width: 900px) 100vw, 480px', alt: c.image.alt, lazy: false, eager: true })}
        </div>
      </div>
    </section>
    <section class="program-detail">
      ${sectionsHtml}
      ${scheduleHtml}
      ${conclusionHtml}
      ${conditionHtml}
      ${relatedLinks ? `<div class="course-index" style="margin-top: 2rem;"><h2>Included in Discipline Programs</h2><p>Explore broader multi-tool discipline tracks that include ${esc(c.name)}:</p><div>${relatedLinks}</div></div>` : ''}
      <div class="course-advice">
        <h2>Find the right course for your goals</h2>
        <p>Contact our team for current fees, batch timings, classroom availability and demo scheduling.</p>
        <a class="btn-primary" href="/#book-appointment">Book a consultation</a>
      </div>
    </section>`;

    const metaDesc = c.intro?.[0] || `${c.name} at Cube Cad Center, Ahmedabad.`;
    const html = template
        .replaceAll('{{TITLE}}', esc(c.name))
        .replaceAll('{{DESCRIPTION}}', esc(metaDesc.slice(0, 160)))
        .replace('{{MENU}}', menu())
        .replace('{{CONTENT}}', content);
    fs.writeFileSync(path.join(coursesDir, `${c.slug}.html`), html);
}

console.log(`Built 3 featured homepage cards, 22-entry Explore catalog (${programs.length} disciplines + ${softwareCourses.length} software courses), ${programs.length} discipline pages, and ${softwareCourses.length} software course pages.`);
