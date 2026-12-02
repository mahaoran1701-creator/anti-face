# Antigravity 2.32.1.0 compatibility repair — Anti Face 0.7.2

The actual document application path previously sampled host transitions before colors and radii settled. A minimized native window also caused style verification to stall. A missing verification observation could incorrectly leave the service in the applied state.

Changes:

- Disable host transitions only on surfaces styled by the temporary document theme. Removing the owned stylesheet restores host transition rules.
- Return synchronous computed-style observations when no image decode is needed, avoiding unnecessary background Promise scheduling.
- Include document visibility in the runtime probe. An explicit apply restores a minimized native Antigravity window through the installed host's process identity, using a hidden PowerShell helper. No conversation is submitted and the host is not reloaded.
- Bound CDP response waits at 15 seconds, below the 35-second theme lease.
- Roll back unknown verification as well as failed verification; never report it as applied.
- Extend `scripts/verify-host.cjs` to require 15 verified document themes and document wallpaper checks in addition to the legacy apply/restore checks before registering the exact host identity.

Validation:

- 319 automated tests passed.
- Actual Antigravity 2.32.1.0: 15 legacy themes, 15 document themes, wallpaper decode/pointer safety/blur, heartbeat, original style restoration, and restoration of host transition rules passed.
- A deliberately minimized actual host was restored by the new apply path, passed document verification, and restored its original appearance.
- The packaged 0.7.2 executable passed the isolated desktop analytics smoke check.
- The actual packaged app applied the saved graphite document to the real host, with every verification check passed and revision history saved.

The manifest registers only version 2.32.1.0 with fingerprint `5b493943e67e500638555315594d5b1acbc7a02e6dac3c786651921c1ee8519f`. Future unmatched host versions remain protected.
