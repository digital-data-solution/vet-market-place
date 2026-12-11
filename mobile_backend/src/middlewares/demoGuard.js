// Blocks, in the shared DEMO clinic only, the few actions that would let one
// visitor leave something for the next (staff logins, PINs, clinic name/logo,
// file uploads) or reach an outside system (ZATCA). Everything else works.
export default function noDemo(req, res, next) {
  if (req.isDemo) return res.status(403).json({ success: false, code: 'DEMO_LOCKED', message: 'This is switched off in the demo clinic. It works in your own free trial.' });
  return next();
}
