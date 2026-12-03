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
});
