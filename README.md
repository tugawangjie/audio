# Personal music player

Play a private catalog from a phone browser, organize songs into playlists, and save tracks for offline listening.
The [design and implementation status](docs/plan.html) includes the playback rules and acceptance criteria.

## Run locally

Use Node.js 24 from the repository root.

```sh
AUDIO_ORIGIN=http://localhost:3000 node server/index.mjs
```

Open <http://localhost:3000>.
The server binds to loopback, with a default port of 3000 and data directory of `./data`.
Set `AUDIO_PORT` and `AUDIO_DATA_DIR` to override those defaults.
Keep the data directory private and include it in backups.

Import a track with the same `AUDIO_DATA_DIR` the server uses.

```sh
node server/import.mjs /path/to/song.m4a --title "Song title" --artist "Artist" --album "Album"
```

Omit `--album` if it is unknown.
Add `--replace SONG_ID` to publish updated audio for an existing song while preserving its ID and playlist memberships.
Use audio encoded in a format supported by the target phone.

## Private phone access

Serve the loopback app over HTTPS within your private Tailscale network.
Use the exact HTTPS URL as `AUDIO_ORIGIN`, without a trailing slash.
Apply an access policy that permits the listener's authorized identity or device to reach the HTTPS service before enabling it.
Verify that the authorized phone can open the app over cellular and that an unauthorized device cannot reach the origin or its media routes.

Once the policy is in place, run the backend on the host and configure Tailscale Serve to forward to it.
This example uses a dedicated HTTPS port.
Include `:8443` in `AUDIO_ORIGIN` and grant the listener access to that port.

```sh
tailscale serve --bg --https=8443 http://127.0.0.1:3000
```

## Verification

Run the local HTTP contract suite with `node --test`.
Run the offline browser suite with `node scripts/check-offline.mjs` using Chrome and FFmpeg.
Set `CHROME_BIN` if Chrome is installed in a nonstandard location.

### Phone verification

Run the acceptance checks in the plan on the intended phone and browser.
Record the device, OS, browser, network conditions, and whether the app and media were already loaded.
Measure Wi-Fi and cellular separately.
Use a 500-song catalog for the timing targets and compare playback with next-track warming enabled and disabled.
Generate a synthetic catalog with FFmpeg and `node scripts/seed-acceptance.mjs /path/to/empty-directory`.
Start the acceptance server with `AUDIO_DATA_DIR` pointing to that directory.
Open the app with `?warm=0` to disable warming for the baseline.
Check background advancement after both switching apps and locking the screen, including the boundary from a playlist back to Songs.
For offline verification, close the app before enabling airplane mode with Wi-Fi off, then reopen it and test playback, seeking, and queue transitions.
