# The nightly 6x6 miner (dry run)

Every night: the PlayTak games dump if it changed, the new 6x6 games in it (both players 1500+, rated, swap opening, default
pieces, no guests, id above `cursorBase`), and for each at most one turning point, proven and checked twice. The result is a
batch directory for a person to read. **Nothing is imported:** there is no code here that opens the site's database, restarts a
service or publishes. Importing a batch's rows (`turn: 1`) would serve them at once. Importing is not part of this version.

| | |
|---|---|
| `install.sh`, `uninstall.sh` | one command each, as root; the deployed copy is not enough (below); `--dry-run` changes nothing |
| `miner.json` | the configuration as installed in `/etc/tinue-miner/` (an existing one is kept); every key and range: `scripts/miner/config.mjs` |
| `systemd/` | the timer (03:40 UTC), the run (no network), the fetch (network, writes only `raw/`), the known list (user `tinue`, reads the newest backup alone) |

    # in a checkout: what install.sh needs, with the commit's name (a deploy has neither LICENSE nor deep/)
    git archive --prefix=miner-src/ --add-virtual-file=miner-src/REVISION:$(git rev-parse --short=12 HEAD) HEAD \
      package.json LICENSE shared scripts/miner deep ops/miner | ssh HOST tar -x

    sudo sh miner-src/ops/miner/install.sh   # needs provision.sh and build-syntaks.sh first; again for new code, not during a run
    sudo touch /etc/tinue-miner/OFF       # off, also for a run under way (within 5 s); rm to turn on
    sudo sh miner-src/ops/miner/uninstall.sh # keeps what it made and its configuration; --purge removes those too

    M='sudo runuser -u tinue-miner -- node --no-warnings /opt/tinue-miner/current/scripts/miner'
    C='--config /etc/tinue-miner/miner.json'
    $M/mine.mjs $C --status               # exit 1: no success or no good fetch for 50 h, or games quarantined in the last 50 h
    $M/mine.mjs $C --retry 881234         # give a quarantined game another chance
    $M/verify.mjs --batch /var/lib/tinue-miner/batches/NAME --dump /var/lib/tinue-miner/raw/games.db

## What a game goes through

Syntaks (200k nodes) at every position; candidates where the side to move gained 0.30, or the side that just moved gave 0.30
away, and the attacker stood at 0.70 or less before. Then, cheapest first, the first failure being the reason in `games.jsonl`:
already known (also rotated or mirrored); df-pn finds a tinuë; not already lost before; `pre0` at most 0.50 (1M nodes); the solution is built (exact to 5 plies,
`shared/deep.js` beyond); no slower win (df-pn, full defence); `alt` below 0.65, or 0.70 for one ply (2M, winning moves excluded; a
mate there is a slower win); nothing shorter (4M); then by a solver that did not prove it: no other winning first move and nothing
shorter (Syntaks, 8M; a missing key also at each main-line node with 7 or more plies left), and the keys confirmed (Syntaks, else
`deep` with its proof re-walked by `deep/check-proof.mjs`); then a replay of the row by the rules. An unknown value is a failure.
Komi 0 is evaluated at komi 2, and near a flat ending at 0 as well; proofs always use the real komi. No Tiltak anywhere.

## Failures

One game is one process, bounded in CPU, wall time and memory. A game that fails three times is quarantined; a game the host gave no
CPU to is not counted (three times at most). `state.db` holds what is done, under an exclusive lock: a crash redoes the game that
was running and no other. Five failures in a row make it try the engine again before blaming the games; a run that
mines nothing and fails five or more, new ones among them, is an error of its own and counts against no game. A Syntaks build without
`excludemoves` or `searchmoves`, a known list that is old or cut short, or a dump that shrank stop the run, and `status.json`
says why. A batch holds games mined by one engine, dump, code and configuration, which its manifest names. Nothing alerts on
`--status` yet.

The known unit runs as `tinue`, the server's uid: `PrivateUsers` and `PrivatePIDs` (systemd 257; older ones ignore it) are there
so that the server's `/proc` entry and signals are out of its reach. `known.mjs` itself opens `latest.db` only. `install.sh` runs the
known unit and the preflight in their real sandboxes before it enables the timer; the fetch is first tried by the first night.

## Not tested

Written and tested on macOS (node 22) with a fake engine, and end to end with an arm64 Syntaks of another commit. Not tried: node 24
on the host, the units and their sandbox, the fetch from the real address (ETag, size: the caps are guesses), the engine commit
`build-syntaks.sh` pins (does it know `excludemoves`? preflight says), the `deep` build, power loss. So, after the first install:

    systemd-analyze security tinue-miner.service
    sudo systemctl start tinue-miner-known tinue-miner-fetch && sudo systemctl status tinue-miner-known tinue-miner-fetch
    # set "runSecs": 600 in miner.json, start tinue-miner, read status.json and the report, then set it back

Only the first key's branch is walked by the 8M gate; a quiet slower win or quiet key at 7 plies or more has nothing but that gate.
Quiet wins of 5 plies or fewer that no threat search finds are not looked for. The selection is wider than the shipped set's, which
also needed a Tiltak verdict: read the first batches before trusting them.
