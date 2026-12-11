// Proves one clinic can never read or change another clinic's records.
// Usage: node scripts/check-clinic-isolation.mjs <baseUrl>
// Logs in to the Saudi demo as owner, picks a patient/client/sale, then tries
// every role of the Nigerian demo against them. Every attempt must be refused.
const B = (process.argv[2] || 'http://localhost:5055').replace(/\/$/, '');
const call = async (t, m, p, b) => { const r = await fetch(B + p, { method: m, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t }, body: b ? JSON.stringify(b) : undefined }); return r.status; };
const login = async (country, role) => { const r = await fetch(B + '/api/v1/business/demo/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ country, role }) }); return (await r.json()).data.token; };
const sa = await login('SA', 'owner');
const get = async (p) => (await (await fetch(B + p, { headers: { Authorization: 'Bearer ' + sa } })).json()).data;
const pats = await get('/api/v1/practice/patients'); const pat = (Array.isArray(pats) ? pats : pats.items || pats.patients)[0];
const prods = await get('/api/v1/business/products'); const prod = (Array.isArray(prods) ? prods : prods.items || prods.products)[0];
const id = pat._id, pid = prod._id;
const ou = (await get('/api/v1/practice/owner-updates?status=all'))[0];
const tries = [
  ['Read pet record', 'GET', `/api/v1/practice/patients/${id}`],
  ['Edit pet record', 'PUT', `/api/v1/practice/patients/${id}`, { name: 'HACKED' }],
  ['Delete pet', 'DELETE', `/api/v1/practice/patients/${id}`],
  ['Make owner link', 'POST', `/api/v1/practice/patients/${id}/share`],
  ['Read documents', 'GET', `/api/v1/practice/patients/${id}/documents`],
  ['Read vitals', 'GET', `/api/v1/practice/patients/${id}/triage`],
  ['Add treatment', 'POST', `/api/v1/practice/patients/${id}/treatments`, { diagnosis: 'x' }],
  ['Add vaccine', 'POST', `/api/v1/practice/patients/${id}/vaccinations`, { vaccine: 'x' }],
  ['Add lab result', 'POST', `/api/v1/practice/patients/${id}/lab`, { testName: 'x' }],
  ['Read product', 'GET', `/api/v1/business/products/${pid}`],
  ...(ou ? [['Answer owner update', 'POST', `/api/v1/practice/owner-updates/${ou._id}`, { reply: 'x', addToRecord: true }]] : []),
  ['Restock product', 'POST', `/api/v1/business/products/${pid}/restock`, { quantity: 1 }],
];
let bad = 0, n = 0;
for (const role of ['owner', 'reception', 'nurse', 'vet', 'lab', 'cashier']) {
  const t = await login('NG', role);
  for (const [label, m, p, b] of tries) { const s = await call(t, m, p, b); n++; if (s < 400) { bad++; console.log(`LEAK NG ${role} · ${label}: got ${s}`); } }
}
const after = await get(`/api/v1/practice/patients/${id}`);
if ((after.patient || after).name === 'HACKED') { bad++; console.log('LEAK: Saudi pet was renamed'); }
console.log(`${n} cross-clinic attempts, ${bad} got through`);
process.exit(bad ? 1 : 0);
