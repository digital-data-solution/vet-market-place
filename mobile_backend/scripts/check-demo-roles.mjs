// Usage: node scripts/check-demo-roles.mjs [https://vet-market-place-jsj5.onrender.com] [NG|SA]
// Signs in to the demo clinic as all 5 roles and checks who may do what.
// It adds a few test records, so refill afterwards: node scripts/create-demo.mjs --country NG
// Role check for the demo clinic: who may do what. Prints a grid and every mismatch.
const B = process.argv[2] || 'http://localhost:5055'; const CC = process.argv[3] || 'NG';
const ROLES = ['owner', 'reception', 'nurse', 'vet', 'lab', 'cashier'];
const call = async (tok, m, p, body) => {
  const r = await fetch(B + p, { method: m, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch {}
  return { s: r.status, j };
};
const tok = {};
for (const r of ROLES) { const x = await call(null, 'POST', '/api/v1/business/demo/start', { country: CC, role: r }); tok[r] = x.j?.data?.token; if (!tok[r]) { console.log('LOGIN FAILED', r, x.s, x.j?.message); process.exit(1); } }
console.log(`All ${ROLES.length} role logins OK`);
const O = tok.owner;
const pats = (await call(O, 'GET', '/api/v1/practice/patients')).j?.data;
const P = (pats.patients || pats.items || pats)[0]; const pid = P._id;
const prods = (await call(O, 'GET', '/api/v1/business/products')).j?.data; const prod = (prods.products || prods.items || prods).find((x) => x.sellPrice > 0 && x.quantity > 20);
const q = (await call(O, 'GET', '/api/v1/practice/lab-queue')).j?.data; const lab = (q.items || q.queue || q)[0];
const h = (await call(O, 'GET', '/api/v1/practice/hospitalizations?status=admitted')).j?.data; const hosp = (h.items || h.hospitalizations || h)[0];
const prnOrder = (hosp?.orders || []).find((o) => o.prn);
const sl = (await call(O, 'GET', '/api/v1/business/sales')).j?.data; const sale = (sl.sales || sl.items || sl)[0];
const br = (await call(O, 'GET', '/api/v1/practice/booking-requests')).j?.data; const breq = (br.items || br.requests || br)[0];
const ap = (await call(O, 'GET', '/api/v1/practice/appointments')).j?.data;
const fb = (await call(O, 'GET', '/api/v1/practice/flow')).j?.data; const card = (fb?.active || [])[0];
console.log('ids', !!pid, !!prod, !!lab, !!hosp, !!sale, !!breq);
const today = new Date(Date.now() + 2 * 86400000).toISOString();
// [label, method, path, body, roles that SHOULD be allowed]
const CHECKS = [
  ['See patient list', 'GET', '/api/v1/practice/patients', null, 'O R N V L'],
  ['Open a patient record', 'GET', `/api/v1/practice/patients/${pid}/clinical`, null, 'O R N V L'],
  ['Register a client', 'POST', '/api/v1/practice/clients', { name: 'Role test client' }, 'O R'],
  ['Register a patient', 'POST', '/api/v1/practice/patients', { client: P.client?._id || P.client, name: 'Role test pet', species: 'Dog' }, 'O R'],
  ['Check a patient in (flow board)', 'POST', '/api/v1/practice/flow/check-in', { patientId: pid }, 'O R V'],
  ['Book an appointment', 'POST', '/api/v1/practice/appointments', { patient: pid, start: today, type: 'consultation', reason: 'role test' }, 'O R'],
  ['Answer an owner booking request', 'POST', `/api/v1/practice/booking-requests/${breq?._id}`, { action: 'decline', reply: 'role test' }, 'O R V'],
  ['Record a visit / diagnosis', 'POST', `/api/v1/practice/patients/${pid}/treatments`, { reason: 'role test', diagnosis: 'test' }, 'O V'],
  ['Record a vaccine', 'POST', `/api/v1/practice/patients/${pid}/vaccinations`, { vaccineName: 'Role test vaccine' }, 'O V'],
  ['Order lab tests', 'POST', `/api/v1/practice/patients/${pid}/lab-requests`, { tests: ['Urinalysis'] }, 'O V'],
  ['Add to problem list', 'POST', `/api/v1/practice/patients/${pid}/problems`, { title: 'Role test problem' }, 'O V'],
  ['Issue a health certificate', 'POST', `/api/v1/practice/patients/${pid}/certificates`, { kind: 'health', findings: 'role test' }, 'O V'],
  ['Make an estimate', 'POST', `/api/v1/practice/patients/${pid}/estimates`, { title: 'Role test', lines: [{ name: 'X', unitPrice: 10, quantity: 1 }] }, 'O R V'],
  ['Admit to ward', 'POST', `/api/v1/practice/patients/${pid}/hospitalizations`, { reason: 'role test', ward: 'K9' }, 'O V'],
  ['Write on ward chart', 'POST', `/api/v1/practice/hospitalizations/${hosp?._id}/logs`, { note: 'role test' }, 'O N V'],
  ['See lab queue', 'GET', '/api/v1/practice/lab-queue', null, 'O V L'],
  ['Add a treatment-sheet order', 'POST', `/api/v1/practice/hospitalizations/${hosp?._id}/orders`, { name: 'Role test drug', dose: '1 ml', route: 'SC', everyHours: 12 }, 'O V'],
  ['Tick a dose as given', 'POST', `/api/v1/practice/hospitalizations/${hosp?._id}/doses`, { orderId: prnOrder?._id, status: 'given', note: 'role test' }, 'O N V'],
  ['Stop an order', 'POST', `/api/v1/practice/hospitalizations/${hosp?._id}/orders/000000000000000000000000/stop`, null, 'O V'],
  ['See ward doses due', 'GET', '/api/v1/practice/ward/due', null, 'O R N V L'],
  ['Enter a lab result', 'PUT', `/api/v1/practice/lab/${lab?._id}`, { results: 'role test', status: 'normal' }, 'O L'],
  ['Change fee list prices', 'POST', '/api/v1/practice/fees', { name: 'Role test fee', price: 1 }, 'O'],
  ['Make a sale', 'POST', '/api/v1/business/sales', { items: [{ productId: prod._id, quantity: 1 }], paymentMethod: 'cash' }, 'O C'],
  ['Take a payment on a bill', 'POST', `/api/v1/business/sales/${sale?._id}/payments`, { amount: 0.01, method: 'cash' }, 'O C'],
  ['Reverse a sale (credit note)', 'POST', `/api/v1/business/sales/${sale?._id}/credit-note`, { reason: 'role test' }, 'O'],
  ['Add a stock item', 'POST', '/api/v1/business/products', { name: 'Role test item', sellPrice: 1 }, 'O'],
  ['Restock an item', 'POST', `/api/v1/business/products/${prod._id}/restock`, { quantity: 1 }, 'O'],
  ['Adjust stock (damaged/missing)', 'POST', `/api/v1/business/products/${prod._id}/adjust`, { delta: -1, reason: 'damaged' }, 'O'],
  ['See owner updates (inbox)', 'GET', '/api/v1/practice/owner-updates', null, 'O N V'],
  ['Answer an owner update', 'POST', '/api/v1/practice/owner-updates/000000000000000000000000', { reply: 'role test' }, 'O N V'],
  ['See reorder list', 'GET', '/api/v1/business/reorder', null, 'O'],
  ['Create supplier order', 'POST', '/api/v1/business/purchase-orders', { supplier: 'Role test', lines: [{ productId: prod._id, quantity: 1 }] }, 'O'],
  ['Receive supplier order', 'POST', '/api/v1/business/purchase-orders/000000000000000000000000/receive', {}, 'O'],
  ['Controlled-drug register', 'GET', '/api/v1/business/controlled-register', null, 'O'],
  ['Sales summary / profit', 'GET', '/api/v1/business/sales/summary', null, 'O'],
  ['Month report', 'GET', '/api/v1/business/reports/month', null, 'O'],
  ['Close the day', 'POST', '/api/v1/business/reports/close-day', { countedCash: 0 }, 'O'],
  ['See staff names', 'GET', '/api/v1/business/staff', null, 'O R N V L C'],
  ['Take vitals (triage)', 'POST', `/api/v1/practice/flow/${card?._id}/triage`, { weightKg: 20, temperatureC: 38.6 }, 'O N V'],
  ['Doctor reads today\'s vitals', 'GET', `/api/v1/practice/patients/${card?.patient?._id}/triage`, null, 'O R N V L'],
  ['DEMO LOCK: add staff login', 'POST', '/api/v1/business/staff', { name: 'x', username: 'demotest' + Date.now(), password: 'abcdef12' }, ''],
  ['DEMO LOCK: change clinic name', 'PUT', '/api/v1/business/reports/business-profile', { headerName: 'hacked' }, ''],
  ['DEMO LOCK: set owner PIN', 'POST', '/api/v1/business/reports/owner-pin', { pin: '1234' }, ''],
  ['DEMO LOCK: upload a file', 'POST', '/api/upload/clinical-file', {}, ''],
];
const ab = { owner: 'O', reception: 'R', nurse: 'N', vet: 'V', lab: 'L', cashier: 'C' };
let bad = 0; const grid = [];
for (const [label, m, p, body, want] of CHECKS) {
  const row = [label.padEnd(36)];
  for (const r of ROLES) {
    const x = await call(tok[r], m, p, body);
    const allowed = !(x.s === 401 || x.s === 403);
    const should = want.split(' ').includes(ab[r]);
    const mark = allowed ? (x.s >= 400 ? `ok${x.s}` : 'ok') : 'NO';
    if (allowed !== should) { bad++; console.log(`MISMATCH ${r} · ${label}: got ${x.s} ${x.j?.message || ''} (should ${should ? 'be allowed' : 'be refused'})`); }
    row.push((allowed !== should ? '!' : ' ') + mark.padEnd(6));
  }
  grid.push(row.join(''));
}
console.log('\n' + ''.padEnd(36) + ROLES.map((r) => ' ' + r.slice(0, 6).padEnd(6)).join(''));
console.log(grid.join('\n'));
for (const r of ROLES.slice(1)) { const x = await call(tok[r], 'GET', '/api/v1/business/staff'); const leak = (x.j?.data || []).some((s) => 'username' in s || 'permissions' in s || 'trialLabel' in s); if (leak) { bad++; console.log('LEAK: ' + r + ' sees usernames/permissions'); } }
const ow = await call(O, 'GET', '/api/v1/business/staff'); if (!(ow.j?.data || []).some((s) => 'permissions' in s)) { bad++; console.log('Owner lost permissions view'); }
console.log(`\n${CHECKS.length * ROLES.length} checks, ${bad} mismatches`);
