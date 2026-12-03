/* Accessible modal lifecycle, program navigation (hover + click + keyboard), and curriculum helpers. */
window.SiteDialog = (() => {
    let active = null;
    let opener = null;
    let previousOverflow = '';
    const inertState = new Map();
    const focusable = () => [...active.querySelectorAll('a[href],button,input,select,textarea,[tabindex]')]
        .filter(el => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length);
    function close() {
        if (!active) return;
        active.classList.add('hidden');
        active.classList.remove('flex');
        for (const [el, wasInert] of inertState) el.inert = wasInert;
        inertState.clear();
        document.body.style.overflow = previousOverflow;
        active = null;
        const target = opener?.getClientRects().length ? opener : document.getElementById('mobile-menu-btn');
        target?.focus();
    }
    function open(modal) {
        if (active === modal) return;
        if (active) close();
        opener = document.activeElement;
        active = modal;
        previousOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        for (const el of document.body.children) {
            if (el === modal || ['SCRIPT', 'STYLE'].includes(el.tagName)) continue;
            inertState.set(el, el.inert);
            el.inert = true;
        }
        (focusable()[0] || modal).focus();
    }
    document.addEventListener('keydown', event => {
        if (!active) return;
        if (event.key === 'Escape') { event.preventDefault(); close(); return; }
        if (event.key !== 'Tab') return;
        const items = focusable();
        const first = items[0], last = items.at(-1);
        if (!first) { event.preventDefault(); active.focus(); return; }
        if (event.shiftKey && (document.activeElement === first || !active.contains(document.activeElement))) {
            event.preventDefault(); last.focus();
        } else if (!event.shiftKey && (document.activeElement === last || !active.contains(document.activeElement))) {
            event.preventDefault(); first.focus();
        }
    });
    document.addEventListener('click', event => { if (event.target === active) close(); });
    return { open, close };
})();

document.addEventListener('DOMContentLoaded', () => {
    const programMenus = [...document.querySelectorAll('.program-menu')];
    const finePointerQuery = typeof matchMedia === 'function' ? matchMedia('(hover: hover) and (pointer: fine)') : null;

    programMenus.forEach(menu => {
        const summary = menu.querySelector('summary');
        let closeTimer = null;
        let pinnedByClick = false;
        let lastHoverOpenedAt = 0;

        const clearClose = () => {
            if (closeTimer) {
                clearTimeout(closeTimer);
                closeTimer = null;
            }
        };

        menu.addEventListener('mouseenter', () => {
            if (!finePointerQuery || !finePointerQuery.matches) return;
            clearClose();
            if (!menu.open) {
                menu.open = true;
                lastHoverOpenedAt = Date.now();
            }
        });

        menu.addEventListener('mouseleave', () => {
            if (!finePointerQuery || !finePointerQuery.matches) return;
            clearClose();
            closeTimer = setTimeout(() => {
                if (!pinnedByClick && !menu.matches(':focus-within')) {
                    menu.open = false;
                }
            }, 140);
        });

        menu.addEventListener('focusout', () => {
            setTimeout(() => {
                if (menu.open && !pinnedByClick && !menu.matches(':focus-within') && !menu.matches(':hover')) {
                    menu.open = false;
                }
            }, 60);
        });

        if (summary) {
            summary.addEventListener('click', event => {
                // Keep menu open if pointer just hovered onto summary and clicked immediately
                if (finePointerQuery && finePointerQuery.matches && menu.open && (Date.now() - lastHoverOpenedAt < 350)) {
                    event.preventDefault();
                    pinnedByClick = true;
                    return;
                }
                pinnedByClick = !menu.open;
            });
        }

        menu.addEventListener('toggle', () => {
            if (!menu.open) {
                pinnedByClick = false;
            }
        });
    });

    document.addEventListener('click', event => {
        programMenus.forEach(menu => { if (!menu.contains(event.target)) menu.open = false; });
    });

    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') return;
        programMenus.forEach(menu => {
            if (menu.open) { menu.open = false; menu.querySelector('summary')?.focus(); }
        });
    });

    // Optional Expand/Collapse all weeks button on curriculum schedules
    const toggleAllBtn = document.querySelector('.schedule-toggle-all');
    if (toggleAllBtn) {
        const weeks = [...document.querySelectorAll('details.schedule-week')];
        const syncLabel = () => {
            const allOpen = weeks.length > 0 && weeks.every(w => w.open);
            toggleAllBtn.textContent = allOpen ? 'Collapse all weeks' : 'Expand all weeks';
            toggleAllBtn.setAttribute('aria-expanded', String(allOpen));
        };
        syncLabel();
        toggleAllBtn.addEventListener('click', () => {
            const shouldOpen = !weeks.every(w => w.open);
            weeks.forEach(w => { w.open = shouldOpen; });
            syncLabel();
        });
        weeks.forEach(w => w.addEventListener('toggle', syncLabel));
    }

    document.querySelectorAll('.material-symbols-outlined').forEach(icon => icon.setAttribute('aria-hidden', 'true'));
    const menu = document.getElementById('mobile-menu');
    const toggle = document.getElementById('mobile-menu-btn');
    if (menu && toggle) {
        const sync = () => toggle.setAttribute('aria-expanded', String(!menu.classList.contains('hidden')));
        sync();
        new MutationObserver(sync).observe(menu, { attributes: true, attributeFilter: ['class'] });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape' && !menu.classList.contains('hidden')) { closeMobileMenu(); toggle.focus(); }
        });
        document.addEventListener('click', event => {
            if (!menu.contains(event.target) && !toggle.contains(event.target)) closeMobileMenu();
        });
        matchMedia('(min-width: 1024px)').addEventListener('change', event => { if (event.matches) closeMobileMenu(); });
    }

    initRevealMotion();
});

function initRevealMotion() {
    const prefersReduced = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced || !('IntersectionObserver' in window)) return;

    const selectors = [
        'main .program-card',
        'main .course-topic',
        'main .detail-section-card',
        'main .course-advice',
        '#why-choose-us .surface-card',
        '#projects .group',
        '#about > div > div',
        '#faq .accordion-item',
        '#appt-form-view',
        'main > section:not(#hero):not(.program-detail):not(.program-intro) > div:first-child'
    ];

    const targets = [...new Set([...document.querySelectorAll(selectors.join(','))])]
        .filter(el => !el.querySelector('#stat-programs-val') && !el.closest('.hidden'));
    if (!targets.length) return;

    const viewBottom = (window.innerHeight || document.documentElement.clientHeight) * 0.96;
    const pending = [];

    targets.forEach(el => {
        const rect = el.getBoundingClientRect();
        if (rect.top < viewBottom) {
            el.setAttribute('data-reveal', 'visible');
        } else {
            el.setAttribute('data-reveal', 'pending');
            pending.push(el);
        }
    });

    if (!pending.length) return;
    document.documentElement.classList.add('motion-ready');

    let ioAlive = false;
    let remaining = new Set(pending);
    let scrollTicking = false;

    const revealElement = (el, delayMs = 0) => {
        if (!remaining.has(el)) return;
        remaining.delete(el);
        if (delayMs > 0) el.style.setProperty('--reveal-delay', `${delayMs}ms`);
        el.setAttribute('data-reveal', 'visible');
        if (delayMs > 0) {
            setTimeout(() => { el.style.removeProperty('--reveal-delay'); }, delayMs + 480);
        }
    };

    const revealInViewport = () => {
        const thresholdY = (window.innerHeight || document.documentElement.clientHeight) * 0.98;
        let batchIdx = 0;
        for (const el of [...remaining]) {
            const rect = el.getBoundingClientRect();
            if (rect.top <= thresholdY) {
                revealElement(el, Math.min(batchIdx++, 5) * 55);
            }
        }
        if (remaining.size === 0) {
            window.removeEventListener('scroll', onScroll);
        }
    };

    const onScroll = () => {
        if (scrollTicking || remaining.size === 0) return;
        scrollTicking = true;
        requestAnimationFrame(() => {
            scrollTicking = false;
            revealInViewport();
        });
    };

    const io = new IntersectionObserver((entries) => {
        ioAlive = true;
        let batchIdx = 0;
        entries.forEach(entry => {
            if (entry.target === probe) {
                io.unobserve(probe);
                probe.remove();
                return;
            }
            if (entry.isIntersecting) {
                revealElement(entry.target, Math.min(batchIdx++, 5) * 55);
                io.unobserve(entry.target);
            }
        });
        if (remaining.size === 0) {
            io.disconnect();
            window.removeEventListener('scroll', onScroll);
        }
    }, { threshold: 0, rootMargin: '0px 0px -20px 0px' });

    const probe = document.createElement('span');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none;';
    document.body.appendChild(probe);
    io.observe(probe);

    pending.forEach(el => io.observe(el));
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('hashchange', () => setTimeout(revealInViewport, 40));
    document.addEventListener('focusin', event => {
        const node = event.target?.closest?.('[data-reveal="pending"]');
        if (node) revealElement(node, 0);
    });
    if (window.location.hash) setTimeout(revealInViewport, 60);

    // If IntersectionObserver is stubbed/stalled and never fires, reveal immediately
    setTimeout(() => {
        if (!ioAlive) {
            probe.remove();
            for (const el of [...remaining]) revealElement(el, 0);
            io.disconnect();
            window.removeEventListener('scroll', onScroll);
        }
    }, 500);
}
