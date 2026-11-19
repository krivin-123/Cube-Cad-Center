const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
const source = html.slice(html.indexOf('        let availabilityRequest = 0;'), html.indexOf('        function renderSlotsUI()'));
function fixture(fetch) {
    const elements = Object.fromEntries(['appt-time-slots', 'appt-slots-summary', 'appt-time'].map(id => [id, { innerHTML: '', textContent: '', value: '' }]));
    const context = vm.createContext({ fetch, AbortSignal, document: { getElementById: id => elements[id] }, registeredCenterHolidays: [], cachedSlotAvailability: [], selectedTimeSlot: null, API_URL: '/api', showApptAlert() {}, renderSlotsUI() {} });
    vm.runInContext(source, context);
    return { context, elements };
}
test('network failure never invents bookable slots and offers retry', async () => {
    const { context, elements } = fixture(async () => { throw new Error('offline'); });
    await context.loadSlotAvailability('2026-11-23');
    assert.equal(context.cachedSlotAvailability.length, 0);
    assert.match(elements['appt-time-slots'].innerHTML, /Retry availability/);
});
test('HTTP failure also offers recovery', async () => {
    const { context, elements } = fixture(async () => ({ ok: false, json: async () => ({ success: false }) }));
    await context.loadSlotAvailability('2026-11-23');
    assert.match(elements['appt-time-slots'].innerHTML, /Retry availability/);
});
test('a slow older response cannot replace the latest selected date', async () => {
    const pending = [];
    const { context } = fixture(() => new Promise(resolve => pending.push(resolve)));
    const old = context.loadSlotAvailability('2026-11-23');
    const current = context.loadSlotAvailability('2026-11-24');
    pending[1]({ ok: true, json: async () => ({ success: true, slots: [{ slot: '11:00 AM' }] }) });
    await current;
    pending[0]({ ok: true, json: async () => ({ success: true, slots: [{ slot: '10:00 AM' }] }) });
    await old;
    assert.equal(context.cachedSlotAvailability[0].slot, '11:00 AM');
});
