// Where the API lives. Empty = same origin (local dev). The static build for tinue.me overwrites this.
window.TINUE_API = '';
// The analysis view after a puzzle (app.js ANALYSIS): on in local development; the static build writes it, on unless
// it is told ANALYSIS=0 (scripts/build-static.sh).
window.TINUE_ANALYSIS = true;
// Rush duels (rush.js DUEL): on in local development; the static build writes it, off unless it is told DUEL=1.
window.TINUE_DUEL = true;
